"""Shared Seedream identities and size policy; wire model IDs are never rewritten."""
from __future__ import annotations

from decimal import Decimal
from fractions import Fraction
import json
import math
from pathlib import Path
import re

SPEC_PATH = Path(__file__).resolve().parents[1] / "config" / "seedream-model-capabilities.json"
SPEC = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
PATTERNS = {key: re.compile(value, re.IGNORECASE | re.ASCII) for key, value in SPEC["patterns"].items()}
# Both transports send the same body to the same contract; they differ only in the
# API root each service serves it under (Ark /api/v3, third-party compatible /v1).
TRANSPORTS = tuple(SPEC["transports"])
DEFAULT_TRANSPORT = "seedream-ark"


def api_root(transport: str) -> str:
    """API root a transport serves, such as /api/v3 or /v1."""
    if transport not in SPEC["transports"]:
        raise ValueError(f"Unsupported Seedream transport: {transport}. Use one of: {', '.join(TRANSPORTS)}.")
    return SPEC["transports"][transport]["api_root"]


def model_family(model: str) -> str | None:
    """Return the Seedream family named by a wire model ID, or None if the ID does not name one.

    IDs with the doubao/seedream token are classified strictly and unsupported ones are
    rejected. Opaque IDs (Ark ep- endpoints, private aliases) return None: they are sent
    unchanged and never receive a guessed version.
    """
    if not isinstance(model, str) or not model.strip():
        raise ValueError("A non-empty Seedream model ID is required.")
    if not PATTERNS["identity"].search(model):
        return None
    if PATTERNS["version_extension"].search(model):
        raise ValueError("Unconfirmed Seedream patch version.")
    versions = {tuple(match.groups()) for match in PATTERNS["version"].finditer(model)}
    tiers = {match.group(1).lower() for match in PATTERNS["tier"].finditer(model)}
    if len(versions) > 1 or len(tiers) > 1 or tiers - {"pro"}:
        raise ValueError("Conflicting or unsupported Seedream version/tier (Lite, Flash and Preview are not supported).")
    if any(identifier in model.lower() for identifier in SPEC["classification"]["known_lite_ids"]):
        raise ValueError("This official model ID denotes Seedream Lite, not Pro.")
    expected = {tuple(value): key for key, value in SPEC["classification"]["canonical_versions"].items()}
    detected = expected.get(next(iter(versions))) if versions else None
    if versions and detected is None:
        raise ValueError("Only exact Seedream 5.0 Pro and 5.5 versions are supported.")
    if detected == "seedream-5.5" and tiers:
        raise ValueError("Seedream 5.5 has no confirmed Pro/Flash/Lite tier.")
    if detected == "seedream-5.0-pro" and tiers != {"pro"}:
        raise ValueError("Seedream 5.0 without an explicit Pro tier is not Seedream 5.0 Pro.")
    return detected


def recognized_family(model) -> str | None:
    """Classify a model the platform reported; an unsupported or opaque report yields None."""
    try:
        return model_family(model)
    except ValueError:
        return None


def model_capability(model: str) -> dict:
    family = model_family(model)
    return {"canonical_model": family, **(SPEC["models"][family] if family else SPEC["unknown_model"])}


def resolution_tier(value: str | None) -> tuple[str, list[str]]:
    text = (value or SPEC["defaults"]["resolution"]).strip()
    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*(k|px)", text, re.IGNORECASE)
    if not match:
        raise ValueError("Seedream resolution must be a K tier (1K, 1.5K, 2K) or pixels with px suffix.")
    number = Decimal(match.group(1)) / (1024 if match.group(2).lower() == "px" else 1)
    legal = [(Decimal("1"), "1K"), (Decimal("1.5"), "1.5K"), (Decimal("2"), "2K")]
    if number <= 0:
        raise ValueError("Seedream resolution must be a positive K tier (1K, 1.5K, 2K) or pixels with px suffix.")
    candidates = [label for numeric, label in legal if numeric <= number]
    if not candidates:
        # Below the smallest official tier: reverse-map up to 1K instead of failing.
        return "1K", [f"Mapped unsupported Seedream resolution {text} up to 1K, the smallest official tier."]
    tier = candidates[-1]
    warning = [] if number == next(n for n, label in legal if label == tier) else [f"Mapped unsupported Seedream resolution {text} down to {tier}."]
    return tier, warning


def pixel_limits(model: str | None = None) -> dict:
    """Exact-size limits for one wire model; unrecognized IDs keep the conservative 5.0 Pro range."""
    limits = dict(SPEC["pixel_constraints"])
    family = recognized_family(model) if isinstance(model, str) and model.strip() else None
    override = SPEC["models"].get(family, {}).get("max_pixels") if family else None
    if override:
        limits["max_pixels"] = override
    return limits


def validate_pixels(width: int, height: int, model: str | None = None) -> str:
    limits = pixel_limits(model)
    if width <= 0 or height <= 0 or not limits["min_pixels"] <= width * height <= limits["max_pixels"]:
        raise ValueError(f"Seedream exact size must have {limits['min_pixels']}..{limits['max_pixels']} total pixels.")
    if not limits["min_aspect"] <= width / height <= limits["max_aspect"]:
        raise ValueError("Seedream exact size aspect ratio must be within 1:16..16:1.")
    return f"{width}x{height}"


TABLE_RATIO_TOLERANCE = 0.005
TIER_TARGET_AREAS = {
    "1K": 1024 * 1024,
    "1.5K": 1536 * 1536,
    "2K": 2048 * 2048,
}


def _table_label(ratio: float) -> str | None:
    """Official size-table aspect label matching a ratio within a small tolerance."""
    best = None
    for tier_sizes in SPEC["size_table"].values():
        for label in tier_sizes:
            cw, ch = map(int, label.split(":"))
            error = abs(ratio / (cw / ch) - 1)
            if error <= TABLE_RATIO_TOLERANCE and (best is None or error < best[0]):
                best = (error, label)
    return best[1] if best else None


def _scaled_pixels(ratio: float, area: int, model: str | None) -> str | None:
    """Closest legal WxH (multiples of 8 first) for a ratio and a target area inside the limits."""
    width, height = math.sqrt(area * ratio), math.sqrt(area / ratio)
    for step in (8, 1):
        candidates = []
        for w in {math.floor(width / step) * step, math.ceil(width / step) * step}:
            for h in {math.floor(height / step) * step, math.ceil(height / step) * step}:
                if w <= 0 or h <= 0:
                    continue
                try:
                    validate_pixels(w, h, model)
                except ValueError:
                    continue
                candidates.append((abs(w / h / ratio - 1), abs(w * h - area), w, h))
        if candidates:
            _, _, w, h = min(candidates)
            return f"{w}x{h}"
    return None


def size_for_tier_and_aspect(tier: str, ratio: float, label: str | None = None, model: str | None = None) -> str:
    """Map an official tier (1K/1.5K/2K) and legal aspect ratio to exact WIDTHxHEIGHT pixels."""
    tier_sizes = SPEC["size_table"][tier]
    table_label = label if label in tier_sizes else _table_label(ratio)
    if table_label and table_label in tier_sizes:
        return tier_sizes[table_label]
    area = TIER_TARGET_AREAS[tier]
    pixels = _scaled_pixels(ratio, area, model)
    if pixels is None:
        raise ValueError(f"Could not map Seedream tier {tier} and aspect ratio {ratio:.4g} into legal pixels.")
    return pixels


def reverse_map_pixels(width: int, height: int, model: str | None = None) -> tuple[str, list[str]]:
    """Validate an exact size; an out-of-range value is mapped back to a legal one with a note.

    Legal values pass unchanged. Otherwise the ratio is clamped to 1:16..16:1 and the area
    to the model's pixel range. A ratio from the official size table maps to that table's
    nearest entry while the area stays within the table's 2K reach; anything else is scaled
    proportionally into range. Zero or negative dimensions are never guessed.
    """
    if width <= 0 or height <= 0:
        raise ValueError("Seedream exact size needs positive width and height.")
    try:
        return validate_pixels(width, height, model), []
    except ValueError as error:
        reason = str(error).rstrip(".")
    limits = pixel_limits(model)
    ratio = min(max(width / height, limits["min_aspect"]), limits["max_aspect"])
    area = min(max(width * height, limits["min_pixels"]), limits["max_pixels"])
    label = _table_label(ratio)
    mapped, note = None, ""
    if label and area <= SPEC["pixel_constraints"]["max_pixels"]:
        entries = []
        for tier, tier_sizes in SPEC["size_table"].items():
            if label in tier_sizes:
                w, h = map(int, tier_sizes[label].split("x"))
                entries.append((abs(w * h - area), tier, f"{w}x{h}"))
        _, tier, mapped = min(entries)
        note = f"the official {tier} {label} entry of the Seedream size table"
    if mapped is None:
        mapped = _scaled_pixels(ratio, area, model)
        note = "the nearest legal size with the same aspect ratio"
    if mapped is None:
        raise ValueError(f"{reason}.")
    return mapped, [f"Seedream exact size {width}x{height} is invalid ({reason}); reverse-mapped to {mapped}, {note}."]


def _format_aspect_label(width: int, height: int) -> str:
    for candidate in SPEC["aspect_ratio_labels"]:
        cw, ch = map(int, candidate.split(":"))
        if width * ch == height * cw:
            return candidate
    fraction = Fraction(width, height)
    return f"{fraction.numerator}:{fraction.denominator}"


def aspect_ratio(value: str) -> tuple[str, float]:
    match = re.fullmatch(r"\s*([0-9]+)\s*[:xX/]\s*([0-9]+)\s*", value)
    if not match or min(int(part) for part in match.groups()) <= 0:
        raise ValueError("Seedream aspect must be a positive WIDTH:HEIGHT ratio.")
    width, height = map(int, match.groups())
    ratio = width / height
    if not 1 / 16 <= ratio <= 16:
        raise ValueError("Seedream aspect ratio must be within 1:16..16:1.")
    return _format_aspect_label(width, height), ratio


def resolve_aspect_ratio(value: str) -> tuple[str, float, list[str]]:
    """Parse an aspect ratio, clamping out-of-range ratios to 1:16..16:1 with a note."""
    match = re.fullmatch(r"\s*([0-9]+)\s*[:xX/]\s*([0-9]+)\s*", value)
    if not match or min(int(part) for part in match.groups()) <= 0:
        raise ValueError("Seedream aspect must be a positive WIDTH:HEIGHT ratio.")
    width, height = map(int, match.groups())
    limits = SPEC["pixel_constraints"]
    ratio = width / height
    if ratio < limits["min_aspect"]:
        return "1:16", limits["min_aspect"], [f"Seedream aspect {width}:{height} is below 1:16; mapped to 1:16."]
    if ratio > limits["max_aspect"]:
        return "16:1", limits["max_aspect"], [f"Seedream aspect {width}:{height} exceeds 16:1; mapped to 16:1."]
    return _format_aspect_label(width, height), ratio, []


KNOWN_ASPECT_PAIRS = {
    (1, 1), (2, 1), (1, 2), (3, 1), (1, 3), (4, 1), (1, 4),
    (3, 2), (2, 3), (4, 3), (3, 4), (5, 3), (3, 5), (5, 4), (4, 5),
    (6, 5), (5, 6), (7, 5), (5, 7), (8, 5), (5, 8), (9, 5), (5, 9),
    (16, 9), (9, 16), (16, 10), (10, 16), (21, 9), (9, 21),
    (32, 9), (9, 32), (32, 18), (18, 32),
}
EXPLICIT_RATIO_CONTEXT = (
    "ratio", "aspect", "画幅", "比例", "构图", "尺寸", "size",
    "改成", "改为", "转为", "换成", "变成", "裁成", "裁剪", "裁切", "扩展", "扩图", "crop", "reframe",
)
RATIO_NEGATION = ("不要", "不用", "别用", "别要", "避免", "而非", "不是", "not ", "avoid", "instead of", "no ")
RATIO_CONTRAST = ("but", "而是", "要", "use", "用", "改")
PROMPT_RATIO_PATTERN = re.compile(r"(?<![0-9])([0-9]+)\s*([:xX\u00d7\uff1a\u6bd4])\s*([0-9]+)(?![0-9])")
SQUARE_PROMPT_PATTERNS = (
    re.compile(r"(?:正方形|正方构图|正方画幅|正方比例|方图|方形构图|方形画幅)"),
    re.compile(
        r"\bsquare[\s-]+(?:aspect(?:\s+ratio)?|ratio|frame|framing|format|composition|canvas|crop|image|photo|photograph|portrait|shot|layout|thumbnail|avatar|icon)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:^|[,，;；(\uff08])\s*square(?=\s*(?:$|[.,，。;；!！?？)\uff09]))",
        re.IGNORECASE,
    ),
)


def _preceding_clause(prompt: str, start: int) -> str:
    context = prompt[max(0, start - 24):start].lower()
    return re.split(r"[，。;；、,.!?！？\n]", context)[-1]


def _is_negated(prompt: str, start: int) -> bool:
    clause = _preceding_clause(prompt, start)
    if not any(word in clause for word in RATIO_NEGATION):
        return False
    without_negation = clause
    for word in RATIO_NEGATION:
        without_negation = without_negation.replace(word, " ")
    return not any(word in without_negation for word in RATIO_CONTRAST)


def prompt_explicit_aspects(prompt: str) -> list[tuple[str, float]]:
    found: list[tuple[str, float]] = []
    for match in PROMPT_RATIO_PATTERN.finditer(prompt):
        width, sep, height = int(match.group(1)), match.group(2), int(match.group(3))
        if width <= 0 or height <= 0:
            continue
        ratio = width / height
        if not 1 / 16 <= ratio <= 16:
            continue
        if _is_negated(prompt, match.start()):
            continue
        if PHYSICAL_UNIT_AFTER_SIZE.match(prompt[match.end():]):
            continue
        clause = _preceding_clause(prompt, match.start())
        is_ratio_token = (
            (width, height) in KNOWN_ASPECT_PAIRS
            or sep == "\u6bd4"
            or (sep in "xX\u00d7" and min(width, height) >= 100)
            or any(word in clause for word in EXPLICIT_RATIO_CONTEXT)
        )
        if is_ratio_token:
            found.append(aspect_ratio(f"{width}:{height}"))
    return found


def prompt_has_aspect(prompt: str, aspect: str) -> bool:
    _, expected = aspect_ratio(aspect)
    for match in PROMPT_RATIO_PATTERN.finditer(prompt):
        width, height = int(match.group(1)), int(match.group(3))
        if height and abs(width / height - expected) < 1e-9 and not _is_negated(prompt, match.start()):
            return True
    if abs(expected - 1.0) < 1e-9:
        for pattern in SQUARE_PROMPT_PATTERNS:
            for match in pattern.finditer(prompt):
                if not _is_negated(prompt, match.start()):
                    return True
    return False


PHYSICAL_UNIT_AFTER_SIZE = re.compile(
    r"^\s*(?:mm|cm|dm|km|m|in|inch|inches|ft|feet|yd|kg|g|ml|l)\b",
    re.IGNORECASE,
)


def prompt_explicit_pixel_size(prompt: str) -> tuple[int, int] | None:
    """Return an explicit WIDTHxHEIGHT pixel pair written in prompt, ignoring negated or physical sizes."""
    for match in PROMPT_RATIO_PATTERN.finditer(prompt):
        width, sep, height = int(match.group(1)), match.group(2), int(match.group(3))
        if sep not in "xX\u00d7":
            continue
        if min(width, height) < 100 or max(width, height) > 16384:
            continue
        if _is_negated(prompt, match.start()):
            continue
        if PHYSICAL_UNIT_AFTER_SIZE.match(prompt[match.end():]):
            continue
        return width, height
    return None


def resolve_canvas(
    size=None,
    aspect=None,
    resolution=None,
    decompose=False,
    prompt="",
    aspect_user_requested=False,
    model=None,
    reference_dimensions: tuple[int, int] | None = None,
) -> dict:
    size = size.strip() if isinstance(size, str) else size
    resolution = resolution.strip() if isinstance(resolution, str) else resolution
    exact = re.fullmatch(r"([0-9]+)\s*[xX]\s*([0-9]+)", size or "")
    if exact and (max(map(int, exact.groups())) >= 100 or min(map(int, exact.groups())) == 0):
        if decompose:
            raise ValueError("Seedream decomposition accepts tiers only, not exact sizes.")
        pixels, mapped = reverse_map_pixels(*map(int, exact.groups()), model=model)
        warnings = list(mapped)
        if resolution or aspect:
            warnings.append("Exact pixel size takes precedence; resolution/aspect were not sent.")
        return {
            "payload": {"size": pixels},
            "requested_size": pixels,
            "requested_resolution": None,
            "requested_aspect": None,
            "reference_size": None,
            "warnings": warnings,
        }
    if exact or (size and ":" in size):
        size_label, _, _ = resolve_aspect_ratio(size)
        if aspect and size_label != resolve_aspect_ratio(aspect)[0]:
            raise ValueError("Conflicting Seedream size and aspect ratios.")
        aspect, size = size, None
    if decompose:
        if aspect:
            raise ValueError("Seedream decomposition preserves each layer's own aspect; no aspect override is supported.")
        tier, warnings = resolution_tier(size if size and size.lower() != "auto" else resolution)
        if size and size.lower() == "auto":
            tier = "auto"
        return {
            "payload": {"size": tier},
            "requested_size": tier,
            "requested_resolution": tier,
            "requested_aspect": None,
            "reference_size": None,
            "warnings": warnings,
        }

    # Ordinary generation and editing always send exact WIDTHxHEIGHT pixel dimensions
    # mapped from the official Ark Seedream size table (or scaled into legal bounds).
    prompt_text = prompt or ""
    if not size:
        prompt_pixels = prompt_explicit_pixel_size(prompt_text)
        if prompt_pixels is not None:
            pixels, mapped = reverse_map_pixels(*prompt_pixels, model=model)
            return {
                "payload": {"size": pixels},
                "requested_size": pixels,
                "requested_resolution": None,
                "requested_aspect": None,
                "reference_size": pixels,
                "warnings": list(mapped),
            }

    explicit_size_tier = size if size and size.lower() != "auto" else None
    explicit_res_tier = resolution if resolution and resolution.lower() != "auto" else None
    has_explicit_tier = bool(explicit_size_tier or explicit_res_tier)
    tier, warnings = resolution_tier(explicit_size_tier or explicit_res_tier)

    label: str | None = None
    ratio: float | None = None
    if aspect:
        label, ratio, aspect_notes = resolve_aspect_ratio(aspect)
        warnings.extend(aspect_notes)
        if not aspect_user_requested and not prompt_has_aspect(prompt_text, label):
            prompt_ratios = [
                (item_label, item_ratio)
                for item_label, item_ratio in prompt_explicit_aspects(prompt_text)
                if abs(item_ratio - ratio) >= 1e-9
            ]
            if prompt_ratios:
                chosen_label, chosen_ratio = prompt_ratios[-1]
                warnings.append(
                    f'Ignored fallback aspect="{aspect}" in favor of prompt ratio {chosen_label}.'
                )
                label, ratio = chosen_label, chosen_ratio
    else:
        prompt_ratios = prompt_explicit_aspects(prompt_text)
        if prompt_ratios:
            label, ratio = prompt_ratios[-1]
        elif prompt_has_aspect(prompt_text, "1:1"):
            label, ratio = "1:1", 1.0
        elif reference_dimensions and min(reference_dimensions) > 0:
            rw, rh = reference_dimensions
            if not has_explicit_tier:
                try:
                    pixels = validate_pixels(rw, rh, model)
                    ref_notes: list[str] = []
                except ValueError:
                    pixels, _ = reverse_map_pixels(rw, rh, model=model)
                    ref_notes = [
                        f"Reference image size {rw}x{rh} is outside Seedream pixel limits; mapped to {pixels}."
                    ]
                ref_label, _, _ = resolve_aspect_ratio(f"{rw}:{rh}")
                return {
                    "payload": {"size": pixels},
                    "requested_size": pixels,
                    "requested_resolution": None,
                    "requested_aspect": ref_label,
                    "reference_size": pixels,
                    "warnings": warnings + ref_notes,
                }
            label, ratio, ref_aspect_notes = resolve_aspect_ratio(f"{rw}:{rh}")
            warnings.extend(ref_aspect_notes)

    if label is None or ratio is None:
        label, ratio = "1:1", 1.0

    pixels = size_for_tier_and_aspect(tier, ratio, label=label, model=model)
    return {
        "payload": {"size": pixels},
        "requested_size": pixels,
        "requested_resolution": tier,
        "requested_aspect": label,
        "reference_size": pixels,
        "warnings": warnings,
    }
