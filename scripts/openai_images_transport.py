#!/usr/bin/env python3
"""Generate and edit images through provider's OpenAI-compatible Image API."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request
import uuid

import banana_models
from transport_common import (
    timeout_seconds,
    STATUS_QUERY_TIMEOUT_SECONDS,
    request_budget,
    request_timeout,
    bounded_deadline,
    read_response_bytes,
    read_openai_image_response,
    SSE_ACCEPT_HEADER,
    with_request_budget,
    build_prompt_provenance,
    collect_image_metadata,
    image_dimensions,
    output_size_warnings,
    parse_size,
    request_metadata_without_prompts,
    request_prompt,
    sanitize_provider_response_metadata,
    save_response_images_from_data,
    upload_name_and_type,
    write_latest_state,
)


DEFAULT_BASE_URL = ""
DEFAULT_MODEL = ""

# Credentials are injected by the Fmage MCP server from the external
# provider configuration. Never store a real key in this shareable plugin file.
PROVIDER_API_KEY = ""
PROVIDER_BASE_URL = ""
PROVIDER_IMAGE_MODEL = ""
DEFAULT_RESOLUTION = "2k"
CLIENT_USER_AGENT = "Fmage/0.1.0 (OpenAI-compatible image transport)"

MULTIPLE = 16
MAX_EDGE = 3840
MIN_PIXELS = 655_360
MAX_PIXELS = 8_294_400
MAX_RATIO = 3.0
MAX_RATIO_SEARCH_MARGIN = 2.98

OPTIONAL_FIELDS = {
    "quality",
    "moderation",
    "background",
    "output_format",
    "output_compression",
}

IMAGE_FIELD_AUTO = "auto"
IMAGE_FIELD_NAMES = {"image", "image[]"}
IMAGE_FIELD_RETRY_STATUSES = {400, 415, 422}

# Shared with MCP so namespaced/decorated IDs receive the same capability checks.
# These patterns classify IDs only; the configured wire model is sent unchanged.
GPT_IMAGE_MODEL_PATTERNS = {
    family: re.compile(pattern, re.IGNORECASE | re.ASCII)
    for family, pattern in json.loads(
        (Path(__file__).resolve().parents[1] / "config" / "gpt-image-model-families.json")
        .read_text(encoding="utf-8")
    ).items()
}


def is_image_2_5_model(model: str | None) -> bool:
    return bool(GPT_IMAGE_MODEL_PATTERNS["gpt-image-2.5"].search(model or ""))


def is_image_2_6_model(model: str | None) -> bool:
    return bool(GPT_IMAGE_MODEL_PATTERNS["gpt-image-2.6"].search(model or ""))


# Families documented to accept quality xhigh and max, in addition to the
# low/medium/high/auto tiers every GPT Image model accepts.
EXTENDED_QUALITY_FAMILIES = ("gpt-image-2.5", "gpt-image-2.6")


def supports_extended_quality(model: str | None) -> bool:
    return any(GPT_IMAGE_MODEL_PATTERNS[family].search(model or "") for family in EXTENDED_QUALITY_FAMILIES)


def is_gpt_image_model(model: str | None) -> bool:
    return bool(GPT_IMAGE_MODEL_PATTERNS["gpt-image"].search(model or ""))


def banana_capability(model: str | None) -> dict[str, Any] | None:
    return banana_models.resolve_model("openai-images", model or "", required=False)


def is_banana_3_model(model: str | None) -> bool:
    capability = banana_capability(model)
    return bool(capability and capability.get("canonical_model") == "nano-banana-3")


def supports_transparent_background(model: str | None) -> bool:
    if is_gpt_image_model(model):
        return True
    capability = banana_capability(model)
    return bool(capability and capability.get("supports_background"))


BANANA_3_MIN_EDGE = 16
BANANA_3_MAX_EDGE = 22528
BANANA_3_MAX_PIXELS = 8192 * 8192
BANANA_3_MAX_RATIO = 8.0


# Families whose edits accept a separate transparent `markup` layer. The API
# guide covers "GPT Image 2.5 and 2.6 models", which is wider than the
# generations-only complexity/format gate above, so this is deliberately its
# own list instead of reusing is_image_2_6_model.
MARKUP_FAMILIES = ("gpt-image-2.5", "gpt-image-2.6")


def supports_markup(model: str | None) -> bool:
    return any(GPT_IMAGE_MODEL_PATTERNS[family].search(model or "") for family in MARKUP_FAMILIES)


# The annotation layer and the first input image are each capped at this pixel
# count, and the overlay file is capped at 50 MB.
MARKUP_MAX_PIXELS = 16_777_216
MARKUP_MAX_BYTES = 50 * 1024 * 1024
MARKUP_FIELD_NAME = "markup"


# GPT Image 2.6 generations-only formats. SVG is static vector XML and GIF is an
# animation, so neither has raster canvas sizing or dimension checks locally.
SPECIAL_OUTPUT_FORMATS = {"svg", "gif"}
COMPLEXITY_LEVELS = ("low", "medium", "high")
GIF_MIN_FRAMES = 2
GIF_MAX_FRAMES = 16
GIF_MIN_FRAME_DURATION_MS = 20
GIF_MAX_FRAME_DURATION_MS = 2000


def default_resolution_for_model(model: str | None) -> str:
    return "2k"


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def credential_help() -> str:
    return "Configure the selected provider in providers.json (see the fmage-config skill)."


def configured_value(file_value: str, env_name: str, default: str = "") -> str:
    value = (file_value or "").strip()
    if value:
        return value
    return (os.environ.get(env_name, "") or default).strip()


class ApiError(RuntimeError):
    def __init__(self, status: int, body: str):
        message = f"HTTP {status}: {body[:1000]}"
        if status in {401, 403}:
            message = (
                "provider rejected the API key or access is forbidden. "
                f"{credential_help()}\nProvider response: {body[:1000]}"
            )
        super().__init__(message)
        self.status = status
        self.body = body


def resolve_image_field(requested: str, image_count: int) -> str:
    if requested in IMAGE_FIELD_NAMES:
        return requested
    if requested != IMAGE_FIELD_AUTO:
        raise ValueError(f"Unsupported multipart image field '{requested}'.")
    return "image" if image_count == 1 else "image[]"


def alternate_image_field(field_name: str) -> str:
    return "image[]" if field_name == "image" else "image"


def should_retry_image_field(error: ApiError) -> bool:
    if error.status not in IMAGE_FIELD_RETRY_STATUSES:
        return False

    body = error.body.lower()
    image_name = r"(?<![a-z])image(?:\[\]|s)?(?![a-z])"
    explicit_parameter = re.search(
        rf'["\'](?:param|parameter|field)["\']\s*:\s*["\']{image_name}["\']',
        body,
    )
    if explicit_parameter:
        return True

    patterns = (
        rf"(?:missing|required|unknown|unrecognized|unexpected|unsupported|invalid)\s+"
        rf"(?:multipart\s+)?(?:field|parameter)\s+[\"']?{image_name}",
        rf"(?:field|parameter)\s+[\"']?{image_name}[\"']?.{{0,50}}"
        r"(?:missing|required|unknown|unrecognized|unexpected|unsupported|invalid)",
        rf"(?:missing|required|not\s+provided).{{0,40}}{image_name}",
        rf"{image_name}.{{0,40}}(?:is\s+required|was\s+not\s+provided|must\s+be\s+(?:a|an)\s+(?:file|array))",
        rf"expected.{{0,40}}{image_name}.{{0,30}}(?:field|parameter|file|array)",
    )
    return any(re.search(pattern, body, re.DOTALL) for pattern in patterns)


def ceil_multiple(value: float, multiple: int = MULTIPLE) -> int:
    return max(multiple, int(math.ceil(value / multiple) * multiple))


def floor_multiple(value: float, multiple: int = MULTIPLE) -> int:
    return max(multiple, int(math.floor(value / multiple) * multiple))


def is_valid_size(width: int, height: int) -> bool:
    if width % MULTIPLE or height % MULTIPLE:
        return False
    if max(width, height) > MAX_EDGE:
        return False
    if max(width, height) / min(width, height) > MAX_RATIO:
        return False
    pixels = width * height
    return MIN_PIXELS <= pixels <= MAX_PIXELS


def parse_aspect(value: str | None) -> float | None:
    if not value:
        return None
    value = value.strip().lower()
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)", value)
    if match:
        left = float(match.group(1))
        right = float(match.group(2))
        if right <= 0:
            raise ValueError(f"Invalid aspect ratio '{value}'.")
        return left / right
    numeric = float(value)
    if numeric <= 0:
        raise ValueError(f"Invalid aspect ratio '{value}'.")
    return numeric


def resolution_target_area(value: str | None) -> int:
    if not value or value.lower() == "auto":
        raise ValueError("Resolution tier is auto; no target area should be computed.")
    text = value.strip().lower()
    if text.endswith("k"):
        number = float(text[:-1])
        if number <= 0:
            raise ValueError(f"Invalid resolution '{value}'.")
        if math.isclose(number, 1.0):
            return 1024 * 1024
        if math.isclose(number, 2.0):
            return 2048 * 2048
        if math.isclose(number, 3.0):
            return min(MAX_PIXELS, 3072 * 3072)
        if math.isclose(number, 4.0):
            return MAX_PIXELS
        edge = int(number * 1024)
        return min(MAX_PIXELS, edge * edge)
    if text.endswith("px"):
        text = text[:-2]
    edge = int(text)
    return min(MAX_PIXELS, edge * edge)


def normalize_padding(width: int | float, height: int | float) -> tuple[int, int, list[str]]:
    notes: list[str] = []
    width = ceil_multiple(width)
    height = ceil_multiple(height)

    for _ in range(30):
        before = (width, height)

        if max(width, height) > MAX_EDGE:
            scale = MAX_EDGE / max(width, height)
            width = floor_multiple(width * scale)
            height = floor_multiple(height * scale)
            if "scaled_down_to_max_edge" not in notes:
                notes.append("scaled_down_to_max_edge")

        if width * height > MAX_PIXELS:
            scale = math.sqrt(MAX_PIXELS / (width * height))
            width = floor_multiple(width * scale)
            height = floor_multiple(height * scale)
            if "scaled_down_to_max_pixels" not in notes:
                notes.append("scaled_down_to_max_pixels")

        if max(width, height) / min(width, height) > MAX_RATIO:
            if width >= height:
                height = ceil_multiple(width / MAX_RATIO)
            else:
                width = ceil_multiple(height / MAX_RATIO)
            if "padded_short_edge_to_ratio" not in notes:
                notes.append("padded_short_edge_to_ratio")

        if width * height < MIN_PIXELS:
            scale = math.sqrt(MIN_PIXELS / (width * height))
            width = ceil_multiple(width * scale)
            height = ceil_multiple(height * scale)
            if "scaled_up_to_min_pixels" not in notes:
                notes.append("scaled_up_to_min_pixels")

        if before == (width, height):
            break

    if not is_valid_size(width, height):
        aspect = max(width / height, 1 / MAX_RATIO)
        aspect = min(aspect, MAX_RATIO)
        width, height = best_size_for_aspect(aspect)
        notes.append("searched_nearest_valid_size")

    return width, height, notes


def best_size_for_aspect(aspect: float, long_edge_limit: int = MAX_EDGE) -> tuple[int, int]:
    aspect = min(max(aspect, 1 / MAX_RATIO), MAX_RATIO)
    long_edge_limit = min(MAX_EDGE, floor_multiple(long_edge_limit))

    best: tuple[float, int, int, int] | None = None
    for width in range(MULTIPLE, long_edge_limit + MULTIPLE, MULTIPLE):
        for height in range(MULTIPLE, long_edge_limit + MULTIPLE, MULTIPLE):
            if not is_valid_size(width, height):
                continue
            if max(width, height) > long_edge_limit:
                continue
            ratio_error = abs(math.log((width / height) / aspect))
            area = width * height
            score = (ratio_error, -area, width, height)
            if best is None or score < best:
                best = score

    if best is None:
        return 1024, 1024
    return best[2], best[3]


def scoring_aspect(aspect: float) -> float:
    if aspect >= MAX_RATIO:
        return MAX_RATIO_SEARCH_MARGIN
    if aspect <= 1 / MAX_RATIO:
        return 1 / MAX_RATIO_SEARCH_MARGIN
    return aspect


def best_size_for_target_area(aspect: float, target_area: int) -> tuple[int, int]:
    aspect = min(max(aspect, 1 / MAX_RATIO), MAX_RATIO)
    target_area = min(max(target_area, MIN_PIXELS), MAX_PIXELS)
    target_ratio = scoring_aspect(aspect)

    best: tuple[float, float, float, int, int, int] | None = None
    for width in range(MULTIPLE, MAX_EDGE + MULTIPLE, MULTIPLE):
        for height in range(MULTIPLE, MAX_EDGE + MULTIPLE, MULTIPLE):
            if not is_valid_size(width, height):
                continue

            ratio = width / height
            if aspect > 1 and ratio < 1:
                continue
            if aspect < 1 and ratio > 1:
                continue
            if aspect >= MAX_RATIO and ratio > MAX_RATIO_SEARCH_MARGIN:
                continue
            if aspect <= 1 / MAX_RATIO and ratio < 1 / MAX_RATIO_SEARCH_MARGIN:
                continue

            area = width * height
            area_error = abs(math.log(area / target_area))
            ratio_error = abs(math.log(ratio / target_ratio))
            score = (area_error + 2 * ratio_error, ratio_error, area_error, -area, width, height)
            if best is None or score < best:
                best = score

    if best is None:
        return best_size_for_aspect(aspect)
    return best[4], best[5]


def size_from_aspect(aspect: float, resolution: str | None) -> tuple[str, list[str]]:
    notes: list[str] = []
    if not resolution or resolution.lower() == "auto":
        return "auto", ["auto_size_without_resolution_tier"]

    if aspect > MAX_RATIO:
        aspect = MAX_RATIO
        notes.append("aspect_clamped_to_3_to_1")
    elif aspect < 1 / MAX_RATIO:
        aspect = 1 / MAX_RATIO
        notes.append("aspect_clamped_to_1_to_3")

    effective_resolution = resolution
    target_area = resolution_target_area(effective_resolution)
    width, height = best_size_for_target_area(aspect, target_area)
    notes.append(f"resolution_{effective_resolution.lower()}_as_target_area")
    if width * height >= 3_686_400:
        notes.append("experimental_2k_plus_area")
    return f"{width}x{height}", notes


CROP_INTENT_PATTERN = re.compile(r"裁成|裁切|裁剪|裁掉|(?<![a-z])crop", re.IGNORECASE)
CROP_NEGATION = ("不要", "不用", "别裁", "不裁", "avoid", "do not", "don't", "no ")


def has_crop_intent(prompt: str) -> bool:
    # "裁成 16:9" asks for a crop of the existing frame; "改成 16:9" asks for a
    # wider canvas. The requested canvas is the same, but the reference image
    # must be fitted differently so the two intents do not collapse into one.
    text = prompt.lower()
    for match in CROP_INTENT_PATTERN.finditer(text):
        context = re.split(r"[，。;；、,.!?！？\n]", text[max(0, match.start() - 24):match.start()])[-1]
        if any(word in context for word in CROP_NEGATION):
            continue
        return True
    return False


def crop_geometry(
    dimensions: tuple[int, int],
    target: tuple[int, int],
) -> tuple[int, int, int, int]:
    """Centered crop box that brings one ratio onto another."""
    width, height = dimensions
    target_width, target_height = target
    target_ratio = target_width / target_height
    if width / height > target_ratio:
        crop_width = max(1, min(width, round(height * target_ratio)))
        crop_height = height
    else:
        crop_width = width
        crop_height = max(1, min(height, round(width / target_ratio)))
    return (width - crop_width) // 2, (height - crop_height) // 2, crop_width, crop_height


def extend_geometry(
    dimensions: tuple[int, int],
    target: tuple[int, int],
) -> tuple[int, int, int, int, int, int]:
    """Fit-inside scale plus the four bars that fill the rest of the canvas."""
    width, height = dimensions
    target_width, target_height = target
    scale = min(target_width / width, target_height / height)
    scaled_width = max(1, min(target_width, round(width * scale)))
    scaled_height = max(1, min(target_height, round(height * scale)))
    left = (target_width - scaled_width) // 2
    top = (target_height - scaled_height) // 2
    right = target_width - left - scaled_width
    bottom = target_height - top - scaled_height
    return scaled_width, scaled_height, left, top, right, bottom


def crop_reference_to_canvas(
    path: Path,
    dimensions: tuple[int, int],
    target: tuple[int, int],
    output_dir: Path,
) -> tuple[Path, list[str]]:
    from PIL import Image
    left, top, crop_width, crop_height = crop_geometry(dimensions, target)
    with Image.open(path) as source:
        cropped = source.convert("RGBA").crop((left, top, left + crop_width, top + crop_height))
        cropped = cropped.resize(target, Image.Resampling.LANCZOS)
        output = output_dir / f"{path.stem}-cropped.png"
        cropped.save(output, format="PNG")
    return output, ["reference_center_cropped_to_requested_ratio"]


def extend_reference_to_canvas(
    path: Path,
    dimensions: tuple[int, int],
    target: tuple[int, int],
    output_dir: Path,
) -> tuple[Path, list[str]]:
    from PIL import Image
    width, height = dimensions
    scaled_width, scaled_height, left, top, right, bottom = extend_geometry(dimensions, target)
    with Image.open(path) as source:
        image = source.convert("RGBA").resize((scaled_width, scaled_height), Image.Resampling.LANCZOS)
        # Opaque bars used to arrive back from the provider as black letterbox
        # rows, because transparent padding reads as empty canvas. The stretched
        # base guarantees no transparent gap, and every edge region is then
        # overwritten with replicated border pixels so the canvas looks like a
        # plausible continuation the model can repaint.
        canvas = image.resize(target, Image.Resampling.BILINEAR)
        canvas.paste(image, (left, top))
        if left:
            canvas.paste(image.crop((0, 0, 1, scaled_height)).resize((left, scaled_height)), (0, top))
        if right:
            canvas.paste(image.crop((scaled_width - 1, 0, scaled_width, scaled_height)).resize((right, scaled_height)), (left + scaled_width, top))
        if top:
            canvas.paste(image.crop((0, 0, scaled_width, 1)).resize((scaled_width, top)), (left, 0))
        if bottom:
            canvas.paste(image.crop((0, scaled_height - 1, scaled_width, scaled_height)).resize((scaled_width, bottom)), (left, top + scaled_height))
        for box, position, size in (
            ((0, 0, 1, 1), (0, 0), (left, top)),
            ((scaled_width - 1, 0, scaled_width, 1), (left + scaled_width, 0), (right, top)),
            ((0, scaled_height - 1, 1, scaled_height), (0, top + scaled_height), (left, bottom)),
            ((scaled_width - 1, scaled_height - 1, scaled_width, scaled_height), (left + scaled_width, top + scaled_height), (right, bottom)),
        ):
            if size[0] > 0 and size[1] > 0:
                canvas.paste(image.crop(box).resize(size), position)
        output = output_dir / f"{path.stem}-extended.png"
        canvas.save(output, format="PNG")
    notes: list[str] = []
    if (scaled_width, scaled_height) != (width, height):
        notes.append("reference_image_scaled_without_cropping")
    if left or right or top or bottom:
        notes.append("reference_image_edges_extended_without_cropping")
    return output, notes


def harden_alpha(image):
    """Snap a resampled annotation layer back to hard edges.

    LANCZOS leaves partial alpha along every stroke, which reads as a grey halo
    once the provider composites the layer. Thresholding at half coverage keeps
    the strokes where the user drew them and leaves everything else fully
    transparent, which is also what the API requires the layer to contain.
    """
    from PIL import Image

    red, green, blue, alpha = image.convert("RGBA").split()
    alpha = alpha.point(lambda value: 255 if value >= 128 else 0)
    layer = Image.merge("RGB", (red, green, blue)).convert("RGBA")
    layer.putalpha(alpha)
    return layer


def crop_overlay_to_canvas(
    path: Path,
    dimensions: tuple[int, int],
    target: tuple[int, int],
    output_dir: Path,
) -> Path:
    from PIL import Image
    left, top, crop_width, crop_height = crop_geometry(dimensions, target)
    with Image.open(path) as source:
        layer = source.convert("RGBA").crop((left, top, left + crop_width, top + crop_height))
        layer = layer.resize(target, Image.Resampling.LANCZOS)
        output = output_dir / f"{path.stem}-cropped.png"
        harden_alpha(layer).save(output, format="PNG")
    return output


def extend_overlay_to_canvas(
    path: Path,
    dimensions: tuple[int, int],
    target: tuple[int, int],
    output_dir: Path,
) -> Path:
    """Scale the layer exactly like the image; the added bars stay unpainted.

    The reference fills its extension bars with replicated border pixels so the
    provider has content to repaint. An annotation layer must not do that: the
    bars mean "no marks here", which is transparent, not replicated strokes.
    """
    from PIL import Image
    scaled_width, scaled_height, left, top, _, _ = extend_geometry(dimensions, target)
    with Image.open(path) as source:
        layer = source.convert("RGBA").resize((scaled_width, scaled_height), Image.Resampling.LANCZOS)
        canvas = Image.new("RGBA", target, (0, 0, 0, 0))
        canvas.paste(layer, (left, top))
        output = output_dir / f"{path.stem}-extended.png"
        harden_alpha(canvas).save(output, format="PNG")
    return output


# A canvas that only rounds the reference up to the transport's multiple, or
# that matches its framing at another resolution, asks the model to redraw the
# same composition. Rewriting the file for that resamples the source and can
# leave invented edge pixels the model mistakes for content, so the reference
# is sent unchanged and only `size` moves. 2% absorbs 16-pixel rounding on
# ordinary edges; anything larger is a real reframe.
REFERENCE_ASPECT_TOLERANCE = 0.02


def reference_aspect_delta(dimensions: tuple[int, int], target: tuple[int, int]) -> float:
    return abs(math.log((target[0] / target[1]) / (dimensions[0] / dimensions[1])))


def prepare_edit_reference(
    path: Path,
    target_size: str,
    output_dir: Path,
    crop: bool = False,
) -> tuple[Path, list[str]]:
    dimensions = image_dimensions(path)
    target = parse_size(target_size)
    action, notes = plan_reference_fit(dimensions, target, crop)
    if action == "keep":
        return path, notes
    if action == "crop":
        return crop_reference_to_canvas(path, dimensions, target, output_dir)
    return extend_reference_to_canvas(path, dimensions, target, output_dir)


def plan_reference_fit(
    dimensions: tuple[int, int] | None,
    target: tuple[int, int] | None,
    crop: bool,
) -> tuple[str, list[str]]:
    """Choose keep / crop / extend for a reference so markup can follow the same one."""
    if not dimensions or not target or dimensions == target:
        return "keep", []
    if reference_aspect_delta(dimensions, target) <= REFERENCE_ASPECT_TOLERANCE:
        note = (
            "reference_crop_skipped_within_canvas_tolerance"
            if crop
            else "reference_image_kept_within_canvas_tolerance"
        )
        return "keep", [note]
    return ("crop" if crop else "extend"), []


def prepare_edit_pair(
    path: Path,
    overlay: Path,
    target_size: str,
    output_dir: Path,
    crop: bool = False,
) -> tuple[Path, Path, list[str]]:
    """Prepare an edit target and its markup layer with one shared geometry.

    The provider requires the markup layer and the first input image to have
    identical pixel dimensions, so every local crop, scale, or edge extension
    has to reach both files. Extended regions carry no annotation, which is
    what the layer's transparent padding says.
    """
    dimensions = image_dimensions(path)
    target = parse_size(target_size)
    action, notes = plan_reference_fit(dimensions, target, crop)
    if action == "keep":
        return path, overlay, notes
    if action == "crop":
        image_output, image_notes = crop_reference_to_canvas(path, dimensions, target, output_dir)
        overlay_output = crop_overlay_to_canvas(overlay, dimensions, target, output_dir)
        return image_output, overlay_output, notes + image_notes + ["markup_overlay_cropped_with_reference"]
    image_output, image_notes = extend_reference_to_canvas(path, dimensions, target, output_dir)
    overlay_output = extend_overlay_to_canvas(overlay, dimensions, target, output_dir)
    return image_output, overlay_output, notes + image_notes + ["markup_overlay_extended_with_reference"]


def aspect_keyword_pattern(keyword: str) -> re.Pattern[str]:
    # Word-boundary matching keeps "icon" out of "iconic", "story" out of
    # "storyboard", and "car" out of "cargo"; spaces and hyphens interchange.
    escaped = r"[\s\-]+".join(re.escape(part) for part in keyword.split())
    return re.compile(rf"(?<![0-9a-z]){escaped}(?![0-9a-z])")


# Framing cues only. Subject nouns such as "car", "suv", "landscape",
# "character" or "fashion" describe what is in frame, not how wide it is, so
# they must never select an aspect ratio. Narrower framing cues come first so
# "ultra wide" resolves to 3:1 instead of losing to the 16:9 rule.
ASPECT_KEYWORD_RULES: tuple[tuple[float, str, tuple[re.Pattern[str], ...]], ...] = tuple(
    (aspect, note, tuple(aspect_keyword_pattern(keyword) for keyword in keywords))
    for aspect, note, keywords in (
        (9 / 16, "semantic_mobile_story", ("9:16", "reel", "reels", "tiktok", "shorts", "mobile wallpaper", "phone wallpaper", "vertical poster", "phone screen")),
        (3.0, "semantic_ultrawide", ("3:1", "ultra wide", "ultrawide", "banner", "header image", "wide panorama")),
        (3 / 4, "semantic_portrait", ("3:4", "portrait", "headshot", "full body", "vertical product")),
        (16 / 9, "semantic_widescreen", ("16:9", "cinematic", "widescreen", "film still", "panorama", "panoramic", "storyboard")),
        (4 / 3, "semantic_standard_landscape", ("4:3", "standard horizontal")),
        (1.0, "semantic_square", ("1:1", "square format", "square canvas", "square crop", "square composition", "icon design", "app icon", "avatar", "sticker")),
    )
)


def infer_aspect_from_prompt(prompt: str) -> tuple[float | None, str | None]:
    text = prompt.lower()
    for aspect, note, patterns in ASPECT_KEYWORD_RULES:
        if any(pattern.search(text) for pattern in patterns):
            return aspect, note
    return None, None


# A literal ratio in the prompt is an instruction, not a hint: "改成 16:9" or a
# bare trailing "16:9" must win over both the reference image and the semantic
# keywords. Only recognizable ratios qualify, so a timestamp such as "19:24"
# is not mistaken for 19:24.
KNOWN_ASPECT_PAIRS = {
    (1, 1), (2, 1), (1, 2), (3, 1), (1, 3), (4, 1), (1, 4),
    (3, 2), (2, 3), (4, 3), (3, 4), (5, 3), (3, 5), (5, 4), (4, 5),
    (6, 5), (5, 6), (7, 5), (5, 7), (8, 5), (5, 8), (9, 5), (5, 9),
    (16, 9), (9, 16), (16, 10), (10, 16), (21, 9), (9, 21),
    (32, 9), (9, 32), (32, 18), (18, 32),
}
KNOWN_DECIMAL_ASPECTS = (
    0.5, 0.5625, 0.625, 0.6667, 0.75, 0.8, 1.0, 1.25, 1.3333, 1.4, 1.5,
    1.6, 1.6667, 1.7778, 1.85, 1.9, 2.0, 2.2, 2.35, 2.39, 2.4, 2.5, 2.76, 3.0,
)
EXPLICIT_RATIO_CONTEXT = (
    "ratio", "aspect", "画幅", "比例", "改成", "改为", "转为", "换成", "变成",
    "裁成", "裁剪", "裁切", "扩展", "扩图", "铺满", "outpaint", "reframe", "crop",
)
RATIO_TOKEN_PATTERN = re.compile(
    r"(?<![\d.:/])(\d{1,5}(?:\.\d+)?)\s*[:：/×x比]\s*(\d{1,5}(?:\.\d+)?)(?![\d:])",
    re.IGNORECASE,
)
RATIO_NEGATION = ("不要", "不用", "别用", "别要", "避免", "not ", "avoid", "instead of")


def is_known_aspect(left: float, right: float) -> bool:
    if left.is_integer() and right.is_integer():
        divisor = math.gcd(int(left), int(right))
        return (int(left) // divisor, int(right) // divisor) in KNOWN_ASPECT_PAIRS
    ratio = left / right
    return any(math.isclose(ratio, value, rel_tol=0.01) for value in KNOWN_DECIMAL_ASPECTS)


PIXEL_SIZE_PATTERN = re.compile(
    r"(?<![\d.])(\d{2,5})\s*[x×*]\s*(\d{2,5})(?![\d.])",
    re.IGNORECASE,
)


def parse_prompt_size(prompt: str) -> tuple[int, int] | None:
    # GPT Image takes pixels, not ratios; a ratio is only how we map a request
    # onto a canvas. A pixel pair in the prompt is therefore a size instruction
    # and outranks any ratio wording, while small pairs such as 16x9 stay ratios.
    for match in PIXEL_SIZE_PATTERN.finditer(prompt):
        width, height = int(match.group(1)), int(match.group(2))
        if min(width, height) < 100:
            continue
        if max(width, height) > 8192:
            continue
        return width, height
    return None


def parse_prompt_aspect(prompt: str) -> tuple[float | None, str | None]:
    text = prompt.lower()
    for match in RATIO_TOKEN_PATTERN.finditer(text):
        left_text, right_text = match.group(1), match.group(2)
        left, right = float(left_text), float(right_text)
        if left <= 0 or right <= 0:
            continue
        ratio = left / right
        if not 0.2 <= ratio <= 5.0:
            continue
        context = text[max(0, match.start() - 24):match.start()]
        context = re.split(r"[，。;；、,.!?！？\n]", context)[-1]
        without_negation = context
        for word in RATIO_NEGATION:
            without_negation = without_negation.replace(word, " ")
        contrast = ("but", "而是", "要", "use", "用", "改")
        if any(word in context for word in RATIO_NEGATION) and not any(
            word in without_negation for word in contrast
        ):
            continue
        if is_known_aspect(left, right):
            return ratio, f"{left_text}:{right_text}"
        if any(word in context for word in EXPLICIT_RATIO_CONTEXT):
            return ratio, f"{left_text}:{right_text}"
    return None, None


def selected_resolution(args: argparse.Namespace) -> tuple[str, list[str]]:
    resolution = (args.resolution or "").strip()
    if resolution and resolution.lower() != "auto":
        return resolution, []
    # Quality is fidelity, not canvas: `low` still renders at the default tier
    # and only an explicit `resolution` moves it.
    default = default_resolution_for_model(args.model)
    return default, [f"default_resolution_{default}"]


def banana_3_size_from_aspect(model: str, aspect: float, resolution: str | None) -> tuple[str, list[str]]:
    notes: list[str] = []
    if not resolution or resolution.lower() == "auto":
        return "auto", ["auto_size_without_resolution_tier"]
    canonical_resolution = banana_models.validate_resolution("openai-images", model, resolution)
    if aspect > BANANA_3_MAX_RATIO:
        aspect = BANANA_3_MAX_RATIO
        notes.append("aspect_clamped_to_8_to_1")
    elif aspect < 1 / BANANA_3_MAX_RATIO:
        aspect = 1 / BANANA_3_MAX_RATIO
        notes.append("aspect_clamped_to_1_to_8")
    matched_aspect = banana_models.nearest_aspect_ratio("openai-images", model, aspect)
    official = banana_models.official_size_for("openai-images", model, canonical_resolution, matched_aspect)
    if not official:
        raise ValueError(f"No official Nano Banana 3 size for {canonical_resolution}@{matched_aspect}.")
    notes.append(f"nano_banana_3_official_size_{canonical_resolution.lower()}_{matched_aspect.replace(':', 'x')}")
    return official, notes


def normalize_banana_3_explicit_size(model: str, width: int, height: int) -> tuple[str, list[str]]:
    if width <= 0 or height <= 0:
        raise ValueError(f"Invalid size '{width}x{height}'.")
    ratio = max(width, height) / min(width, height)
    if (
        min(width, height) >= BANANA_3_MIN_EDGE
        and max(width, height) <= BANANA_3_MAX_EDGE
        and width * height <= BANANA_3_MAX_PIXELS
        and ratio <= BANANA_3_MAX_RATIO
    ):
        return f"{width}x{height}", ["nano_banana_3_explicit_pixels_preserved"]
    tier = banana_models.resolution_from_dimensions("openai-images", model, width, height)
    size, notes = banana_3_size_from_aspect(model, width / height, tier)
    return size, ["nano_banana_3_explicit_size_mapped_to_official_table", *notes]


def resolve_banana_3_size(
    args: argparse.Namespace, image_paths: list[Path], primary_index: int = 0
) -> tuple[str, list[str]]:
    if args.size:
        if args.size.lower() == "auto":
            return "auto", ["explicit_auto_size"]
        width, height = parse_size(args.size) or (0, 0)
        return normalize_banana_3_explicit_size(args.model, width, height)

    notes: list[str] = []
    prompt_size = parse_prompt_size(read_prompt(args))
    if prompt_size:
        size, size_notes = normalize_banana_3_explicit_size(args.model, *prompt_size)
        notes.append(f"explicit_prompt_size_{prompt_size[0]}x{prompt_size[1]}")
        return size, notes + size_notes

    aspect = parse_aspect(args.aspect) if args.aspect else None
    if aspect is None:
        prompt_aspect, prompt_token = parse_prompt_aspect(read_prompt(args))
        if prompt_aspect is not None:
            aspect = prompt_aspect
            notes.append(f"explicit_prompt_aspect_{prompt_token}")

    if aspect is None and args.command == "edit" and image_paths:
        dimensions = image_dimensions(image_paths[primary_index])
        if dimensions:
            aspect = dimensions[0] / dimensions[1]
            reference_note = "from_first_reference_image" if primary_index == 0 else "from_primary_reference_image"
            if not args.resolution or args.resolution.lower() == "auto":
                size, size_notes = normalize_banana_3_explicit_size(args.model, dimensions[0], dimensions[1])
                return size, [reference_note, *size_notes]
            notes.append(reference_note)

    if aspect is None:
        inferred_aspect, aspect_note = infer_aspect_from_prompt(read_prompt(args))
        if inferred_aspect is not None:
            aspect = inferred_aspect
            if aspect_note:
                notes.append(aspect_note)

    if aspect is not None:
        resolution, resolution_notes = selected_resolution(args)
        notes.extend(resolution_notes)
        size, size_notes = banana_3_size_from_aspect(args.model, aspect, resolution)
        return size, notes + size_notes

    if args.resolution and args.resolution.lower() != "auto":
        size, size_notes = banana_3_size_from_aspect(args.model, 1.0, args.resolution)
        return size, ["square_size_from_resolution_without_aspect"] + size_notes

    return "auto", ["auto_size_without_framing_signal"]


def resolve_size(args: argparse.Namespace, image_paths: list[Path], primary_index: int = 0) -> tuple[str, list[str]]:
    output_format = getattr(args, "output_format", None)
    if output_format == "gif":
        # GIF size is per frame and is always delegated to the API.
        return "auto", ["gif_frame_size_auto"]
    if output_format == "svg":
        # SVG size describes only the internal reference image; pass it unchanged.
        return (args.size or "auto"), ["svg_size_unchecked"]
    if is_banana_3_model(args.model):
        return resolve_banana_3_size(args, image_paths, primary_index)
    if args.size:
        if args.size.lower() == "auto":
            return "auto", ["explicit_auto_size"]
        width, height = parse_size(args.size) or (0, 0)
        width, height, notes = normalize_padding(width, height)
        return f"{width}x{height}", notes

    notes: list[str] = []
    # A pixel pair in the prompt is a size instruction, not a ratio hint, so it
    # outranks every later reading of the same numbers.
    prompt_size = parse_prompt_size(read_prompt(args))
    if prompt_size:
        width, height, padding_notes = normalize_padding(*prompt_size)
        notes.append(f"explicit_prompt_size_{prompt_size[0]}x{prompt_size[1]}")
        return f"{width}x{height}", notes + padding_notes

    aspect = parse_aspect(args.aspect) if args.aspect else None

    # A literal ratio written in the prompt is an explicit instruction, so it
    # outranks the reference image and the semantic keyword guess.
    if aspect is None:
        prompt_aspect, prompt_token = parse_prompt_aspect(read_prompt(args))
        if prompt_aspect is not None:
            aspect = prompt_aspect
            notes.append(f"explicit_prompt_aspect_{prompt_token}")

    # An edit is anchored to the supplied image: with no explicit size, aspect,
    # or tier, its own pixels normalized to legal dimensions ARE the canvas.
    # Only a stated ratio or tier makes the transport compute a new size.
    if aspect is None and args.command == "edit" and image_paths:
        dimensions = image_dimensions(image_paths[primary_index])
        if dimensions:
            aspect = dimensions[0] / dimensions[1]
            reference_note = "from_first_reference_image" if primary_index == 0 else "from_primary_reference_image"
            if not args.resolution or args.resolution.lower() == "auto":
                width, height, padding_notes = normalize_padding(dimensions[0], dimensions[1])
                return f"{width}x{height}", [reference_note] + padding_notes
            notes.append(reference_note)

    if aspect is None:
        inferred_aspect, aspect_note = infer_aspect_from_prompt(read_prompt(args))
        if inferred_aspect is not None:
            aspect = inferred_aspect
            if aspect_note:
                notes.append(aspect_note)

    if aspect is not None:
        resolution, resolution_notes = selected_resolution(args)
        notes.extend(resolution_notes)
        size, size_notes = size_from_aspect(aspect, resolution)
        return size, notes + size_notes

    if args.resolution and args.resolution.lower() != "auto":
        size, size_notes = size_from_aspect(1.0, args.resolution)
        return size, ["square_size_from_resolution_without_aspect"] + size_notes

    # Nothing names a canvas at all. A square is an invented shape, so defer to
    # the provider and report what comes back. The agent is expected to choose
    # the framing, which keeps this path rare.
    return "auto", ["auto_size_without_framing_signal"]


def read_prompt(args: argparse.Namespace) -> str:
    if args.prompt_file:
        return Path(args.prompt_file).read_text(encoding="utf-8").strip()
    if args.prompt:
        return args.prompt.strip()
    raise ValueError("Provide --prompt or --prompt-file.")


def output_root(args: argparse.Namespace) -> Path:
    if args.output_dir:
        return Path(args.output_dir)
    return Path.cwd() / "outputs" / "provider-imagegen"


def load_latest_images(root: Path) -> list[Path]:
    latest_path = root / "latest.json"
    if not latest_path.exists():
        raise FileNotFoundError(f"No latest provider image state found at {latest_path}")
    latest = json.loads(latest_path.read_text(encoding="utf-8"))
    images = [Path(item) for item in latest.get("images", [])]
    images = [path for path in images if path.exists()]
    if not images:
        raise FileNotFoundError(f"latest.json exists but contains no existing image files: {latest_path}")
    return images


def clean_base_url(base_url: str) -> str:
    return base_url.rstrip("/")


def endpoint(base_url: str, path: str) -> str:
    base = clean_base_url(base_url)
    # OpenAI-compatible providers may configure either the host root or a
    # versioned `/v1` base URL. Image endpoints always live under `/v1`.
    if path.startswith("/images/") and not re.search(r"/v1$", base, re.IGNORECASE):
        base += "/v1"
    return base + path


def pending_status(response: dict[str, Any]) -> tuple[str, str] | None:
    task_id = str(response.get("task_id") or response.get("id") or "").strip()
    status = str(response.get("status") or "").strip().lower()
    if task_id and status in {"processing", "pending", "queued", "running"}:
        return task_id, status
    return None


def task_status_endpoints(base_url: str, task_id: str, command: str) -> list[str]:
    quoted = urllib.parse.quote(task_id, safe="")
    image_path = "edits" if command == "edit" else "generations"
    paths = [
        f"/tasks/{quoted}",
        f"/task/{quoted}",
        f"/images/{image_path}/{quoted}",
    ]
    candidates = [endpoint(base_url, path) for path in paths]
    seen: set[str] = set()
    return [item for item in candidates if not (item in seen or seen.add(item))]


def json_request(
    url: str,
    body: dict[str, Any],
    api_key: str,
    timeout: int,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": SSE_ACCEPT_HEADER if body.get("stream") is True else "application/json",
        "User-Agent": CLIENT_USER_AGENT,
    }
    if extra_headers:
        headers.update(extra_headers)
    request = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers=headers,
    )
    return perform_request(request, timeout)


def json_get(url: str, api_key: str, timeout: int) -> dict[str, Any]:
    request = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            "User-Agent": CLIENT_USER_AGENT,
        },
    )
    return perform_request(request, timeout)


def multipart_request(
    url: str,
    fields: dict[str, Any],
    files: list[tuple[str, Path]],
    api_key: str,
    timeout: int,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    boundary = f"----provider-{uuid.uuid4().hex}"
    chunks: list[bytes] = []

    for name, value in fields.items():
        if value is None:
            continue
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        encoded_value = ("true" if value else "false") if isinstance(value, bool) else str(value)
        chunks.append(encoded_value.encode("utf-8"))
        chunks.append(b"\r\n")

    for field_name, path in files:
        content = path.read_bytes()
        filename, mime_type = upload_name_and_type(path, content)
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(
            (
                f'Content-Disposition: form-data; name="{field_name}"; '
                f'filename="{filename}"\r\n'
                f"Content-Type: {mime_type}\r\n\r\n"
            ).encode("utf-8")
        )
        chunks.append(content)
        chunks.append(b"\r\n")

    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    data = b"".join(chunks)

    stream_requested = fields.get("stream") is True or str(fields.get("stream", "")).lower() == "true"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Accept": SSE_ACCEPT_HEADER if stream_requested else "application/json",
        "User-Agent": CLIENT_USER_AGENT,
    }
    if extra_headers:
        headers.update(extra_headers)
    request = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers=headers,
    )
    return perform_request(request, timeout)


def perform_request(request: urllib.request.Request, timeout: int) -> dict[str, Any]:
    try:
        with urllib.request.urlopen(request, timeout=request_timeout(timeout)) as response:
            return read_openai_image_response(response)
    except urllib.error.HTTPError as error:
        with error:
            body = read_response_bytes(error).decode("utf-8", errors="replace")
        raise ApiError(error.code, body) from error
    except urllib.error.URLError as error:
        raise RuntimeError(f"Network error: {error}") from error


def submit_once(call, payload: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    return call(payload), []


def request_with_compat_retry(
    call,
    payload: dict[str, Any],
    retry_label: str,
    abort_retry: Callable[[ApiError], bool] | None = None,
    protected_fields: set[str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    # Preserve the helper signature for callers, but never change settings and
    # submit another paid request after a provider error.
    return submit_once(call, payload)


class PendingResponse(RuntimeError):
    def __init__(
        self,
        task_id: str,
        status: str,
        expired: bool,
        requested_size: str | None,
        notes: list[str],
        timing: dict[str, Any],
    ):
        super().__init__(f"remote task pending: {task_id}")
        self.result = {
            "pending": True,
            "pending_expired": expired,
            "remote_task_id": task_id,
            "remote_status": status,
            "requested_size": requested_size,
            "notes": notes,
            "warnings": [],
            "timing": timing,
        }


def poll_pending_response(
    args: argparse.Namespace,
    task_id: str,
    first_status: str,
    api_key_value: str,
    request_started: float,
    command: str,
) -> tuple[dict[str, Any] | None, list[str], str, bool]:
    total_timeout = max(0, int(getattr(args, "pending_total_timeout", 0) or 0))
    total_timeout = args.timeout or total_timeout or None

    endpoints = task_status_endpoints(args.base_url, task_id, command)
    deadline = bounded_deadline(request_started + total_timeout if total_timeout is not None else float("inf"))
    fast_until = time.monotonic() + max(0, int(args.pending_fast_window or 0))
    fast_interval = max(1, int(args.pending_fast_interval or 5))
    slow_interval = max(1, int(args.pending_slow_interval or 10))
    selected_endpoint: str | None = None
    last_status = first_status
    notes = ["remote_task_pending"]
    first_query = True

    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None, notes + ["remote_task_pending_timeout"], last_status, True

        if not first_query:
            interval = fast_interval if time.monotonic() < fast_until else slow_interval
            time.sleep(min(interval, remaining))
        first_query = False

        candidates = [selected_endpoint] if selected_endpoint else endpoints
        endpoint_errors: list[int] = []
        for candidate in [item for item in candidates if item]:
            try:
                if time.monotonic() >= deadline:
                    return None, notes + ["remote_task_pending_timeout"], last_status, True
                with request_budget(min(STATUS_QUERY_TIMEOUT_SECONDS, deadline - time.monotonic())):
                    response = json_get(candidate, api_key_value, request_timeout(args.timeout))
            except ApiError as error:
                endpoint_errors.append(error.status)
                if error.status in {404, 405, 410}:
                    continue
                if error.status in {429, 500, 502, 503, 504}:
                    selected_endpoint = candidate
                    break
                raise
            except TimeoutError:
                return None, notes + ["remote_task_status_timeout"], last_status, time.monotonic() >= deadline
            if time.monotonic() >= deadline:
                return None, notes + ["remote_task_pending_timeout"], last_status, True
            selected_endpoint = candidate
            pending = pending_status(response)
            if pending:
                last_status = pending[1]
                break
            if isinstance(response.get("data"), list):
                return response, notes + ["remote_task_completed"], last_status, False
            status = str(response.get("status") or "").strip().lower()
            if status:
                last_status = status
            if status in {"failed", "error", "cancelled", "canceled"}:
                return None, notes + [f"remote_task_{status}"], last_status, True

        if not selected_endpoint and endpoint_errors and all(status in {404, 405, 410} for status in endpoint_errors):
            return None, notes + ["remote_task_status_endpoint_unavailable"], last_status, False


def resolve_pending_response(
    args: argparse.Namespace,
    response: dict[str, Any],
    api_key_value: str,
    request_started: float,
    timing: dict[str, Any],
    command: str,
    notes: list[str],
    requested_size: str | None,
) -> dict[str, Any]:
    pending = pending_status(response)
    if not pending:
        return response

    task_id, status = pending
    timing["pending_poll_started_at"] = iso_now()
    completed_response, pending_notes, final_status, expired = poll_pending_response(
        args,
        task_id,
        status,
        api_key_value,
        request_started,
        command,
    )
    timing["pending_poll_finished_at"] = iso_now()
    if completed_response is not None:
        notes.extend(pending_notes)
        return completed_response
    raise PendingResponse(task_id, final_status, expired, requested_size, notes + pending_notes, timing)


def save_response_images(
    response: dict[str, Any],
    run_dir: Path,
    output_format: str,
    timeout: int,
) -> list[Path]:
    return save_response_images_from_data(
        response,
        run_dir,
        timeout,
        preferred_format=output_format,
        base64_keys=("b64_json",),
        user_agent=CLIENT_USER_AGENT,
    )


def write_manifest(
    root: Path,
    run_dir: Path,
    command: str,
    request_payload: dict[str, Any],
    images: list[Path],
    image_metadata: list[dict[str, Any]],
    response: dict[str, Any],
    notes: list[str],
    warnings: list[str],
    timing: dict[str, Any] | None = None,
    markup: str | None = None,
) -> Path:
    if timing is None:
        timing = {}
    timing["manifest_written_at"] = iso_now()
    manifest = {
        "command": command,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "request": request_metadata_without_prompts(request_payload),
        "requested_size": request_payload.get("size"),
        "images": [str(path.resolve()) for path in images],
        "image_metadata": image_metadata,
        "prompt_provenance": build_prompt_provenance(request_prompt(request_payload), response),
        "provider_response_metadata": sanitize_provider_response_metadata(response),
        "timing": timing,
        "notes": notes,
        "warnings": warnings,
    }
    if markup is not None:
        manifest["markup"] = markup
    manifest_path = run_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    if writes_latest_state(request_payload, images):
        write_latest_state(root, manifest_path, images, manifest["created_at"])
    return manifest_path


def writes_latest_state(request_payload: dict[str, Any], images: list[Path]) -> bool:
    # SVG and GIF results are not edit inputs, so they never replace latest.json.
    if request_payload.get("output_format") in SPECIAL_OUTPUT_FORMATS:
        return False
    return not any(path.suffix.lower().lstrip(".") in SPECIAL_OUTPUT_FORMATS for path in images)


def common_payload(args: argparse.Namespace, prompt: str, size: str) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "model": args.model,
        "prompt": prompt,
        "size": size,
        "quality": args.quality,
        "moderation": args.moderation,
        "background": args.background,
        "output_format": args.output_format,
    }
    if args.output_compression is not None:
        payload["output_compression"] = args.output_compression
    if getattr(args, "complexity", None):
        payload["complexity"] = args.complexity
    if args.output_format == "gif":
        if getattr(args, "frame_count", None) is not None:
            payload["frame_count"] = args.frame_count
        if getattr(args, "frame_duration_ms", None) is not None:
            payload["frame_duration_ms"] = args.frame_duration_ms
    if getattr(args, "stream", False):
        payload["stream"] = True
    return payload


def protected_output_fields(args: argparse.Namespace) -> set[str]:
    if args.background == "transparent":
        return {"background", "output_format"}
    return set()


def validate_common(args: argparse.Namespace) -> None:
    if args.quality in {"xhigh", "max"} and not supports_extended_quality(args.model):
        raise ValueError(
            "--quality xhigh and --quality max are supported only for gpt-image-2.5 and gpt-image-2.6 series models."
        )
    if args.background == "transparent" and not supports_transparent_background(args.model):
        raise ValueError("Transparent backgrounds are supported only for GPT Image and Nano Banana 3 models.")
    if args.background == "transparent" and args.output_format == "jpeg":
        raise ValueError("--background transparent requires --output-format png or webp.")
    if args.output_compression is not None:
        if args.output_format not in {"jpeg", "webp"}:
            raise ValueError("--output-compression can only be used with --output-format jpeg or webp.")
        if not 0 <= args.output_compression <= 100:
            raise ValueError("--output-compression must be between 0 and 100.")
    complexity = getattr(args, "complexity", None)
    if complexity and not is_image_2_6_model(args.model):
        raise ValueError("--complexity is supported only for gpt-image-2.6 series models.")
    if args.output_format in SPECIAL_OUTPUT_FORMATS:
        if not is_image_2_6_model(args.model):
            raise ValueError(
                f"--output-format {args.output_format} is supported only for gpt-image-2.6 series models."
            )
        # GIF output is accepted on the edits endpoint (reference-image GIFs); SVG edits are not.
        if args.output_format == "svg" and getattr(args, "command", None) == "edit":
            raise ValueError("--output-format svg is supported only for image generation, not edits.")
    frame_count = getattr(args, "frame_count", None)
    frame_duration = getattr(args, "frame_duration_ms", None)
    if (frame_count is not None or frame_duration is not None) and args.output_format != "gif":
        raise ValueError("--frame-count and --frame-duration-ms can only be used with --output-format gif.")
    if frame_count is not None and not GIF_MIN_FRAMES <= frame_count <= GIF_MAX_FRAMES:
        raise ValueError(f"--frame-count must be between {GIF_MIN_FRAMES} and {GIF_MAX_FRAMES}.")
    if frame_duration is not None and not GIF_MIN_FRAME_DURATION_MS <= frame_duration <= GIF_MAX_FRAME_DURATION_MS:
        raise ValueError(
            f"--frame-duration-ms must be between {GIF_MIN_FRAME_DURATION_MS} and {GIF_MAX_FRAME_DURATION_MS}."
        )


def markup_argument(args: argparse.Namespace) -> Path | None:
    """The `--markup` path when one was supplied, otherwise None.

    Absence, never an empty string, is how the whole chain says "no layer": the
    MCP server omits the flag and no multipart part is written.
    """
    value = getattr(args, "markup", None)
    if value is None:
        return None
    path = Path(value)
    if not str(value).strip():
        raise ValueError("--markup requires a file path.")
    return path


def flatten_markup_argument(args: argparse.Namespace) -> Path | None:
    """The `--flatten-markup` layer, painted onto the target before submission.

    Models without a markup channel still get the annotations; they simply
    arrive as part of the picture instead of beside it.
    """
    value = getattr(args, "flatten_markup", None)
    if value is None:
        return None
    if not str(value).strip():
        raise ValueError("--flatten-markup requires a file path.")
    return Path(value)


def layer_fits_image(layer_size: tuple[int, int], image_size: tuple[int, int]) -> bool:
    """True when the image is the layer's own canvas, possibly rescaled.

    Chat hosts hand the model a normalized copy of an attachment, for example
    2364x1773 for a 2368x1776 original, while the sidebar draws on the
    original. A copy is accepted when each side matches the other side's
    scaled length to within one pixel of rounding; any other shape is a
    different picture and stays an error.
    """
    (lw, lh), (iw, ih) = layer_size, image_size
    if (lw, lh) == (iw, ih):
        return True
    if min(lw, lh, iw, ih) <= 0:
        return False
    return abs(round(lh * iw / lw) - ih) <= 1 and abs(round(lw * ih / lh) - iw) <= 1


def scaled_layer(layer: Any, size: tuple[int, int]) -> Any:
    """The layer as RGBA at `size`, resampled with premultiplied alpha."""
    from PIL import Image

    rgba = layer.convert("RGBA")
    if rgba.size == size:
        return rgba
    # Premultiplying keeps transparent pixels' hidden colour out of stroke edges.
    return rgba.convert("RGBa").resize(size, Image.Resampling.LANCZOS).convert("RGBA")


def conform_markup_layer(layer_path: Path, image_path: Path, output_dir: Path) -> tuple[Path, list[str]]:
    """Return a layer whose pixels match the first input image exactly."""
    from PIL import Image

    image_size = image_dimensions(image_path)
    with Image.open(layer_path) as layer:
        if image_size is None or layer.size == image_size:
            return layer_path, []
        output = output_dir / f"{layer_path.stem}-{image_size[0]}x{image_size[1]}.png"
        scaled_layer(layer, image_size).save(output, format="PNG")
    return output, ["markup_layer_scaled_to_input_image"]


def flatten_markup_onto_image(image_path: Path, layer_path: Path, output_dir: Path) -> Path:
    """Composite one annotation layer onto one image and return the new file."""
    from PIL import Image

    with Image.open(image_path) as base, Image.open(layer_path) as layer:
        canvas = base.convert("RGBA")
        if not layer_fits_image(layer.size, canvas.size):
            raise ValueError(
                f"--flatten-markup layer is {layer.size[0]}x{layer.size[1]} but the edited image is "
                f"{canvas.size[0]}x{canvas.size[1]}; the layer must match the image or be the same "
                "canvas at another scale."
            )
        canvas.alpha_composite(scaled_layer(layer, canvas.size))
        output = output_dir / f"{image_path.stem}-annotated.png"
        canvas.save(output, format="PNG")
    return output


def markup_image_issues(path: Path) -> list[str]:
    """Structural problems that would make the provider reject the layer."""
    from PIL import Image

    issues: list[str] = []
    if path.suffix.lower() != ".png":
        issues.append("the annotation layer must be a PNG")
    if not path.exists():
        return issues + [f"the annotation layer does not exist: {path}"]
    if path.stat().st_size > MARKUP_MAX_BYTES:
        issues.append(f"the annotation layer exceeds {MARKUP_MAX_BYTES} bytes")
    try:
        with Image.open(path) as layer:
            if layer.format != "PNG":
                issues.append("the annotation layer must be a PNG")
            has_alpha = layer.mode in {"RGBA", "LA"} or "transparency" in layer.info
            if not has_alpha:
                issues.append("the annotation layer needs an alpha channel")
            elif layer.convert("RGBA").getchannel("A").getextrema()[0] >= 255:
                issues.append("the annotation layer has no transparent pixels")
            if layer.width * layer.height > MARKUP_MAX_PIXELS:
                issues.append(f"the annotation layer exceeds {MARKUP_MAX_PIXELS} pixels")
    except OSError as error:
        issues.append(f"the annotation layer could not be read: {error}")
    return issues


def validate_markup(
    args: argparse.Namespace,
    image_paths: list[Path],
    primary_index: int,
) -> None:
    """Reject every combination the edits endpoint cannot express.

    Everything here runs before a provider request, so an unusable annotation
    costs nothing and the message can name the fix.
    """
    markup_path = markup_argument(args)
    if markup_path is None:
        return

    if not supports_markup(args.model):
        raise ValueError(
            f"--markup is supported only for {' and '.join(MARKUP_FAMILIES)} series models; "
            f"the configured model is {args.model or 'unset'}."
        )
    if args.output_format in SPECIAL_OUTPUT_FORMATS:
        raise ValueError(f"--markup cannot be combined with --output-format {args.output_format}.")
    if primary_index != 0:
        raise ValueError(
            f"--markup applies only to the first input image, but --primary-image-index is {primary_index}. "
            "Move the annotated image to the first position, or fold the marks into the image instead."
        )

    issues = markup_image_issues(markup_path)
    if issues:
        raise ValueError("--markup was rejected: " + "; ".join(issues) + ".")

    image_size = image_dimensions(image_paths[0])
    if image_size is None:
        raise ValueError(
            "--markup needs a readable first input image so the layer can be matched to its canvas."
        )
    from PIL import Image

    with Image.open(markup_path) as layer:
        layer_size = layer.size
    if not layer_fits_image(layer_size, image_size):
        raise ValueError(
            f"--markup layer is {layer_size[0]}x{layer_size[1]} but the first input image is "
            f"{image_size[0]}x{image_size[1]}; the layer must match the image or be the same canvas "
            "at another scale."
        )
    if image_size[0] * image_size[1] > MARKUP_MAX_PIXELS:
        raise ValueError(
            f"the first input image exceeds {MARKUP_MAX_PIXELS} pixels while --markup is set."
        )

def api_key(args: argparse.Namespace) -> str:
    value = configured_value(PROVIDER_API_KEY, args.api_key_env)
    if not value:
        raise RuntimeError(
            "Missing provider API key. "
            f"{credential_help()} Environment variable {args.api_key_env} is still supported as a fallback."
        )
    return value


@with_request_budget
def run_generate(args: argparse.Namespace) -> dict[str, Any]:
    timing: dict[str, Any] = {"transport_started_at": iso_now()}
    validate_common(args)
    prompt = read_prompt(args)
    size, size_notes = resolve_size(args, [])
    payload = common_payload(args, prompt, size)

    if args.dry_run:
        return {
            "dry_run": True,
            "timeout_seconds": args.timeout,
            "endpoint": endpoint(args.base_url, "/images/generations"),
            "request": payload,
            "notes": size_notes,
        }

    root = output_root(args)
    run_dir = root / time.strftime("%Y%m%d-%H%M%S")
    run_dir.mkdir(parents=True, exist_ok=True)
    timing["output_dir_created_at"] = iso_now()
    key = api_key(args)
    url = endpoint(args.base_url, "/images/generations")
    timing["provider_request_started_at"] = iso_now()
    request_started = time.monotonic()
    response, retry_notes = submit_once(
        lambda body: json_request(url, body, key, args.timeout),
        payload,
    )
    timing["provider_response_completed_at"] = iso_now()
    try:
        response = resolve_pending_response(
            args,
            response,
            key,
            request_started,
            timing,
            "generate",
            size_notes + retry_notes,
            payload.get("size"),
        )
    except PendingResponse as pending:
        return pending.result
    timing["download_started_at"] = iso_now()
    images = save_response_images(response, run_dir, args.output_format, args.timeout)
    timing["download_completed_at"] = iso_now()
    image_metadata = collect_image_metadata(images)
    warnings = output_size_warnings(payload.get("size"), image_metadata)
    timing["manifest_write_started_at"] = iso_now()
    manifest_path = write_manifest(
        root,
        run_dir,
        "generate",
        payload,
        images,
        image_metadata,
        response,
        size_notes + retry_notes,
        warnings,
        timing,
    )
    return {
        "images": [str(path.resolve()) for path in images],
        "image_metadata": image_metadata,
        "requested_size": payload.get("size"),
        "manifest": str(manifest_path.resolve()),
        "notes": size_notes + retry_notes,
        "warnings": warnings,
        "timing": timing,
    }


@with_request_budget
def run_edit(args: argparse.Namespace) -> dict[str, Any]:
    timing: dict[str, Any] = {"transport_started_at": iso_now()}
    validate_common(args)
    prompt = read_prompt(args)
    root = output_root(args)

    image_paths: list[Path] = []
    if args.image:
        image_paths.extend(Path(item) for item in args.image)
    if args.use_latest:
        image_paths.extend(load_latest_images(root))
    if not image_paths:
        raise ValueError("Provide at least one --image path or use --use-latest.")
    missing = [str(path) for path in image_paths if not path.exists()]
    if missing:
        raise FileNotFoundError(f"Reference image not found: {missing}")

    primary_index = getattr(args, "primary_image_index", 0)
    if primary_index < 0 or primary_index >= len(image_paths):
        raise ValueError("primary_image_index is outside the supplied image list.")
    markup_path = markup_argument(args)
    flatten_layer = flatten_markup_argument(args)
    if markup_path is not None and flatten_layer is not None:
        raise ValueError("--markup and --flatten-markup are mutually exclusive.")
    validate_markup(args, image_paths, primary_index)
    size, size_notes = resolve_size(args, image_paths, primary_index)
    payload = common_payload(args, prompt, size)
    image_field = resolve_image_field(args.image_field, len(image_paths))

    if args.dry_run:
        return {
            "dry_run": True,
            "timeout_seconds": args.timeout,
            "endpoint": endpoint(args.base_url, "/images/edits"),
            "request": payload,
            "images": [str(path.resolve()) for path in image_paths],
            "image_field": image_field,
            "markup": str(markup_path.resolve()) if markup_path else None,
            "flatten_markup": str(flatten_layer.resolve()) if flatten_layer else None,
            "notes": size_notes,
        }

    run_dir = root / time.strftime("%Y%m%d-%H%M%S")
    run_dir.mkdir(parents=True, exist_ok=True)
    timing["output_dir_created_at"] = iso_now()
    if flatten_layer is not None:
        # Painted first, so the reference fit below sees the annotated pixels and
        # the request still carries exactly one image.
        image_paths[primary_index] = flatten_markup_onto_image(
            image_paths[primary_index], flatten_layer, run_dir
        )
        size_notes.append("markup_flattened_into_target")
    if markup_path is not None:
        markup_path, layer_notes = conform_markup_layer(markup_path, image_paths[primary_index], run_dir)
        size_notes.extend(layer_notes)
    if not args.size and not args.aspect:
        if markup_path:
            # The layer and the target must share one canvas, so the same fit
            # has to reach both files; the reference-only path below cannot.
            output, markup_output, notes = prepare_edit_pair(
                image_paths[primary_index],
                markup_path,
                size,
                run_dir,
                crop=has_crop_intent(prompt),
            )
            image_paths[primary_index] = output
            markup_path = markup_output
        else:
            output, notes = prepare_edit_reference(
                image_paths[primary_index],
                size,
                run_dir,
                crop=has_crop_intent(prompt),
            )
            image_paths[primary_index] = output
        size_notes.extend(notes)

    key = api_key(args)
    url = endpoint(args.base_url, "/images/edits")
    if markup_path is not None:
        size_notes.append("markup_layer_sent_with_edit_target")

    def call_with_field(field_name: str):
        files = [(field_name, path) for path in image_paths]
        if markup_path is not None:
            files.append((MARKUP_FIELD_NAME, markup_path))
        return lambda body: multipart_request(
            url,
            {key_: value for key_, value in body.items() if value is not None},
            files,
            key,
            args.timeout,
        )

    timing["provider_request_started_at"] = iso_now()
    request_started = time.monotonic()
    response, retry_notes = submit_once(call_with_field(image_field), payload)
    timing["provider_response_completed_at"] = iso_now()
    try:
        response = resolve_pending_response(
            args,
            response,
            key,
            request_started,
            timing,
            "edit",
            size_notes + retry_notes,
            payload.get("size"),
        )
    except PendingResponse as pending:
        return pending.result

    timing["download_started_at"] = iso_now()
    images = save_response_images(response, run_dir, args.output_format, args.timeout)
    timing["download_completed_at"] = iso_now()
    image_metadata = collect_image_metadata(images)
    warnings = output_size_warnings(payload.get("size"), image_metadata)
    timing["manifest_write_started_at"] = iso_now()
    manifest_path = write_manifest(
        root,
        run_dir,
        "edit",
        payload,
        images,
        image_metadata,
        response,
        size_notes + retry_notes,
        warnings,
        timing,
        markup=str(markup_path.resolve()) if markup_path else None,
    )
    return {
        "images": [str(path.resolve()) for path in images],
        "image_metadata": image_metadata,
        "requested_size": payload.get("size"),
        "manifest": str(manifest_path.resolve()),
        "markup": str(markup_path.resolve()) if markup_path else None,
        "notes": size_notes + retry_notes,
        "warnings": warnings,
        "timing": timing,
    }


def add_common_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--prompt", help="Optimized prompt text.")
    parser.add_argument("--prompt-file", help="Path to a UTF-8 prompt file.")
    parser.add_argument("--size", help="Explicit WIDTHxHEIGHT or auto.")
    parser.add_argument("--aspect", help="Aspect ratio such as 1:1, 16:9, 3:4.")
    parser.add_argument("--resolution", help="Resolution tier such as 1k, 2k, 3k, 4k, or a long edge in px.")
    parser.add_argument("--quality", choices=["low", "medium", "high", "xhigh", "max", "auto"], default="high")
    parser.add_argument("--moderation", choices=["low", "auto"], default="low")
    parser.add_argument("--background", choices=["auto", "opaque", "transparent"], default="auto")
    parser.add_argument("--output-format", choices=["png", "jpeg", "webp", "svg", "gif"], default="png")
    parser.add_argument("--output-compression", type=int)
    parser.add_argument("--complexity", choices=list(COMPLEXITY_LEVELS), help="gpt-image-2.6 planning complexity.")
    parser.add_argument("--frame-count", type=int, help="GIF frame count (2-16).")
    parser.add_argument("--frame-duration-ms", type=int, help="GIF frame duration in milliseconds (20-2000).")
    parser.add_argument("--base-url", default=configured_value(PROVIDER_BASE_URL, "PROVIDER_BASE_URL", DEFAULT_BASE_URL))
    parser.add_argument("--model", default=configured_value(PROVIDER_IMAGE_MODEL, "PROVIDER_IMAGE_MODEL", DEFAULT_MODEL))
    parser.add_argument("--api-key-env", default="PROVIDER_API_KEY")
    parser.add_argument("--output-dir")
    parser.add_argument("--timeout", type=timeout_seconds, default=None)
    parser.add_argument("--pending-total-timeout", type=int, default=0, help=argparse.SUPPRESS)
    parser.add_argument("--pending-fast-window", type=int, default=120, help=argparse.SUPPRESS)
    parser.add_argument("--pending-fast-interval", type=int, default=5, help=argparse.SUPPRESS)
    parser.add_argument("--pending-slow-interval", type=int, default=10, help=argparse.SUPPRESS)
    parser.add_argument("--stream", action="store_true", help="Request SSE streaming response.")
    parser.add_argument("--dry-run", action="store_true")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="provider GPT Image 2 generator/editor.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    generate = subparsers.add_parser("generate", help="Generate images from text.")
    add_common_arguments(generate)

    edit = subparsers.add_parser("edit", help="Edit images using one or more references.")
    add_common_arguments(edit)
    edit.add_argument("--image", action="append", help="Reference image path. Repeat for multiple images.")
    edit.add_argument("--primary-image-index", type=int, default=0, help="Zero-based index of the image being edited.")
    edit.add_argument("--use-latest", action="store_true", help="Use latest image saved by this skill.")
    edit.add_argument(
        "--markup",
        help="Transparent PNG annotation layer aligned with the first input image (GPT Image 2.5/2.6 edits).",
    )
    edit.add_argument(
        "--flatten-markup",
        help="Transparent PNG annotation layer to paint onto the edited image before submission.",
    )
    edit.add_argument(
        "--image-field",
        choices=[IMAGE_FIELD_AUTO, "image", "image[]"],
        default=IMAGE_FIELD_AUTO,
        help="Multipart field name for reference images; auto uses image for one file and image[] for multiple files.",
    )

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "generate":
            result = run_generate(args)
        elif args.command == "edit":
            result = run_edit(args)
        else:
            parser.error("Unknown command.")
            return 2
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
