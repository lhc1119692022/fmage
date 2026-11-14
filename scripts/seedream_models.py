"""Shared Seedream identities and size policy; wire model IDs are never rewritten."""
from __future__ import annotations

from decimal import Decimal
from fractions import Fraction
import json
from pathlib import Path
import re

SPEC_PATH = Path(__file__).resolve().parents[1] / "config" / "seedream-model-capabilities.json"
SPEC = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
PATTERNS = {key: re.compile(value, re.IGNORECASE | re.ASCII) for key, value in SPEC["patterns"].items()}
TRANSPORTS = ("seedream-ark", "seedream-apimart", "seedream-seedrouter")


def model_family(model: str, explicit_family: str | None = None) -> str:
    if not isinstance(model, str) or not model.strip():
        raise ValueError("A non-empty Seedream model ID is required.")
    if explicit_family is not None and explicit_family not in SPEC["models"]:
        raise ValueError("model_family must be seedream-5.0-pro or seedream-5.5.")
    if PATTERNS["version_extension"].search(model):
        raise ValueError("Unconfirmed Seedream patch version; model_family cannot override it.")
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
    if explicit_family:
        if detected and detected != explicit_family:
            raise ValueError("model_family contradicts the model ID version.")
        if tiers and explicit_family != "seedream-5.0-pro":
            raise ValueError("model_family contradicts the model ID tier.")
        return explicit_family
    if not PATTERNS["identity"].search(model) or not detected:
        raise ValueError("Unknown Seedream alias/Endpoint ID requires an explicit model_family.")
    if detected == "seedream-5.0-pro" and tiers != {"pro"}:
        raise ValueError("Seedream 5.0 without an explicit Pro tier is not Seedream 5.0 Pro.")
    return detected


def model_capability(model: str, explicit_family: str | None = None, transport: str | None = None) -> dict:
    family = model_family(model, explicit_family)
    capability = {"canonical_model": family, **SPEC["models"][family]}
    if transport is not None and transport not in capability["transports"]:
        raise ValueError(f"{family} is not confirmed on transport {transport}.")
    return capability


def resolution_tier(value: str | None) -> tuple[str, list[str]]:
    text = (value or SPEC["defaults"]["resolution"]).strip()
    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*(k|px)", text, re.IGNORECASE)
    if not match:
        raise ValueError("Seedream resolution must be a K tier (1K, 1.5K, 2K) or pixels with px suffix.")
    number = Decimal(match.group(1)) / (1024 if match.group(2).lower() == "px" else 1)
    legal = [(Decimal("1"), "1K"), (Decimal("1.5"), "1.5K"), (Decimal("2"), "2K")]
    candidates = [label for numeric, label in legal if numeric <= number]
    if not candidates:
        raise ValueError("Seedream resolution is below 1K; refusing to increase the requested tier.")
    tier = candidates[-1]
    warning = [] if number == next(n for n, label in legal if label == tier) else [f"Mapped unsupported Seedream resolution {text} down to {tier}."]
    return tier, warning


def validate_pixels(width: int, height: int) -> str:
    limits = SPEC["pixel_constraints"]
    if width <= 0 or height <= 0 or not limits["min_pixels"] <= width * height <= limits["max_pixels"]:
        raise ValueError("Seedream exact size must have 921600..4624220 total pixels.")
    if not limits["min_aspect"] <= width / height <= limits["max_aspect"]:
        raise ValueError("Seedream exact size aspect ratio must be within 1:16..16:1.")
    return f"{width}x{height}"


def aspect_ratio(value: str) -> tuple[str, float]:
    match = re.fullmatch(r"\s*([0-9]+)\s*[:xX/]\s*([0-9]+)\s*", value)
    if not match or min(int(part) for part in match.groups()) <= 0:
        raise ValueError("Seedream aspect must be a positive WIDTH:HEIGHT ratio.")
    width, height = map(int, match.groups())
    ratio = width / height
    if not 1 / 16 <= ratio <= 16:
        raise ValueError("Seedream aspect ratio must be within 1:16..16:1.")
    for candidate in SPEC["apimart_aspect_ratios"]:
        cw, ch = map(int, candidate.split(":"))
        if width * ch == height * cw:
            return candidate, ratio
    fraction = Fraction(width, height)
    return f"{fraction.numerator}:{fraction.denominator}", ratio


def prompt_has_aspect(prompt: str, aspect: str) -> bool:
    expected = aspect_ratio(aspect)[1]
    for match in re.finditer(r"(?<![0-9])([0-9]+)\s*(?::|x|X|\uff1a|\u6bd4)\s*([0-9]+)(?![0-9])", prompt):
        width, height = map(int, match.groups())
        if height and abs(width / height - expected) < 1e-9:
            return True
    return False


def resolve_canvas(size=None, aspect=None, resolution=None, transport="seedream-ark", decompose=False, prompt="") -> dict:
    if transport not in TRANSPORTS:
        raise ValueError("Unsupported Seedream transport.")
    size = size.strip() if isinstance(size, str) else size
    exact = re.fullmatch(r"([0-9]+)\s*[xX]\s*([0-9]+)", size or "")
    if exact and (max(map(int, exact.groups())) >= 100 or min(map(int, exact.groups())) == 0):
        if decompose:
            raise ValueError("Seedream decomposition accepts tiers only, not exact sizes.")
        pixels = validate_pixels(*map(int, exact.groups()))
        return {"payload": {"size": pixels}, "requested_size": pixels, "requested_resolution": None, "requested_aspect": None, "reference_size": None,
                "warnings": ["Exact pixel size takes precedence; resolution/aspect were not sent."] if resolution or aspect else []}
    if exact or (size and ":" in size):
        if aspect and aspect_ratio(size)[0] != aspect_ratio(aspect)[0]:
            raise ValueError("Conflicting Seedream size and aspect ratios.")
        aspect, size = size, None
    if decompose and aspect:
        raise ValueError("Seedream decomposition preserves each layer's own aspect; no aspect override is supported.")
    tier, warnings = resolution_tier(size if size and size.lower() != "auto" else resolution)
    if decompose and size and size.lower() == "auto":
        tier = "auto"
    fields = {"size": tier}
    label, reference = None, None
    if aspect:
        label, _ = aspect_ratio(aspect)
        reference = SPEC["size_table"][tier].get(label)
        if transport == "seedream-apimart":
            if label not in SPEC["apimart_aspect_ratios"]:
                raise ValueError("APIMart does not document this aspect ratio; use an explicit legal pixel size instead.")
            fields = {"size": label, "resolution": tier}
        elif not prompt_has_aspect(prompt, label):
            raise ValueError(f"Seedream {transport} conveys aspect through the prompt: include {label} in the prompt or supply an explicit pixel size. Prompt was not changed.")
    return {"payload": fields, "requested_size": fields["size"], "requested_resolution": tier, "requested_aspect": label,
            "reference_size": reference, "warnings": warnings}
