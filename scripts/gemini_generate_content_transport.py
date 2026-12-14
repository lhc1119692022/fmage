#!/usr/bin/env python3
"""Generate and edit images through the Gemini generateContent API."""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import hashlib
from io import BytesIO
import json
import math
import mimetypes
import os
from pathlib import Path
import re
import sys
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

import banana_models
from transport_common import (
    timeout_seconds,
    request_timeout,
    read_response_bytes,
    read_gemini_response,
    SSE_ACCEPT_HEADER,
    with_request_budget,
    primary_reference,
    build_prompt_provenance,
    collect_image_metadata,
    download_image,
    image_dimensions,
    output_size_warnings,
    parse_size,
    request_metadata_without_prompts,
    request_prompt,
    sanitize_provider_response_metadata,
    save_response_images_from_data,
    sniff_extension,
    sniffed_image_type,
    write_latest_state,
)


TRANSPORT_NAME = "gemini-generate-content"
CLIENT_USER_AGENT = "Fmage/0.1.0 (Gemini generateContent transport)"
SUPPORTED_MODELS = frozenset(banana_models.wire_models_for(TRANSPORT_NAME))
DEFAULT_RESOLUTION = "2K"
DEFAULT_ASPECT = "1:1"
HARD_MASK_PATCH_SIZE = 32
HARD_MASK_MAX_PATCHES = 4096
HARD_MASK_MAX_ASPECT_RATIO = 8.0
HARD_MASK_MAX_BYTES = 50 * 1024 * 1024
OUTPUT_FORMAT_MIME_ENUMS = {
    "png": "IMAGE_PNG",
    "jpeg": "IMAGE_JPEG",
}


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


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
                "Configure the selected provider in providers.json (see the fmage-config skill).\n"
                f"Provider response: {body[:1000]}"
            )
        super().__init__(message)
        self.status = status
        self.body = body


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


def normalized_model(model: str) -> str:
    value = model.strip()
    if value.startswith("models/"):
        value = value.removeprefix("models/")
    if not value or "/" in value:
        raise ValueError(
            "Gemini generateContent model must be a native model ID such as "
            "gemini-3.1-flash-image."
        )
    return value


VERTEX_DEFAULT_VERSION = "v1beta1"


def is_vertex_base_url(base_url: str) -> bool:
    host = (urllib.parse.urlsplit(base_url.strip()).hostname or "").lower()
    return host == "aiplatform.googleapis.com" or host.endswith("-aiplatform.googleapis.com")


def _vertex_base_path(path: str) -> str:
    """Vertex AI paths: /{version}[/projects/{p}/locations/{l}]/publishers/google/models/{model}.
    A bare host is express mode (API key, global); the default version is v1beta1."""
    segments = [segment for segment in path.split("/") if segment]
    if segments and segments[-1] in {"publishers", "google", "models"}:
        while segments and segments[-1] in {"publishers", "google", "models"}:
            segments.pop()
    if not segments or not segments[0].startswith("v1"):
        segments.insert(0, VERTEX_DEFAULT_VERSION)
    return "/" + "/".join([*segments, "publishers", "google", "models"])


def generate_content_endpoint(base_url: str, model: str, *, stream: bool = False) -> str:
    parsed = urllib.parse.urlsplit(base_url.strip())
    model_id = urllib.parse.quote(normalized_model(model), safe="")
    method = "streamGenerateContent" if stream else "generateContent"
    if is_vertex_base_url(base_url):
        path = f"{_vertex_base_path(parsed.path)}/{model_id}:{method}"
    else:
        base_path = parsed.path.rstrip("/")
        if not base_path.endswith(("/v1", "/v1beta")):
            base_path += "/v1beta"
        path = f"{base_path}/models/{model_id}:{method}"
    query = parsed.query
    if stream:
        pairs = [
            (key, value)
            for key, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            if key != "alt"
        ]
        pairs.append(("alt", "sse"))
        query = urllib.parse.urlencode(pairs)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, path, query, parsed.fragment))


def is_url(value: str) -> bool:
    parsed = urllib.parse.urlparse(value)
    return parsed.scheme.lower() in {"http", "https"} and bool(parsed.netloc)


def parse_aspect(value: str) -> str:
    return banana_models.normalize_aspect(value)


def infer_aspect_from_prompt(prompt: str) -> tuple[str | None, str | None]:
    text = prompt.lower()
    rules = [
        ("9:16", "semantic_mobile_story", ("story", "reel", "tiktok", "shorts", "phone wallpaper")),
        ("3:4", "semantic_portrait", ("portrait", "headshot", "full body", "fashion")),
        ("16:9", "semantic_widescreen", ("cinematic", "widescreen", "film still", "landscape")),
        ("4:3", "semantic_standard_landscape", ("interior", "room", "documentary", "catalog")),
        ("1:1", "semantic_square", ("square", "icon", "avatar", "logo mark", "sticker")),
        ("21:9", "semantic_ultrawide", ("ultra-wide", "ultrawide", "banner", "header image")),
    ]
    for aspect, note, keywords in rules:
        if any(keyword in text for keyword in keywords):
            return aspect, note
    return None, None


def normalized_resolution(value: str) -> str:
    return banana_models.normalize_resolution(value)


def is_explicit_v1_base_url(base_url: str) -> bool:
    parsed = urllib.parse.urlsplit(base_url.strip())
    return parsed.path.rstrip("/").endswith("/v1")


def require_v1beta_image_config(args: argparse.Namespace, feature: str) -> None:
    if is_explicit_v1_base_url(args.base_url):
        raise ValueError(
            f"{feature} on Nano Banana 3 requires the /v1beta endpoint; "
            "update base_url from /v1 to /v1beta (or omit the version suffix)."
        )
    if getattr(args, "generation_config_format", "image-config") == "response-format":
        raise ValueError(
            f"{feature} on Nano Banana 3 requires generation_config_format='image-config' "
            "(not 'response-format')."
        )


def resolution_from_quality(quality: str | None) -> tuple[str, str]:
    if quality == "low":
        return "1K", "resolution_inferred_from_low_quality"
    if quality == "high":
        return "4K", "resolution_inferred_from_high_quality"
    return DEFAULT_RESOLUTION, "resolution_inferred_from_default_quality"


def oriented_image_dimensions(path: Path) -> tuple[int, int] | None:
    try:
        from PIL import Image, ImageOps

        with Image.open(path) as image:
            orientation = image.getexif().get(274) if hasattr(image, "getexif") else None
            if orientation in {5, 6, 7, 8}:
                return image.height, image.width
            return image.width, image.height
    except Exception:
        return image_dimensions(path)


def resolve_shape(
    args: argparse.Namespace,
    references: list[str],
) -> tuple[str, str, str, list[str]]:
    primary = primary_reference(references, getattr(args, "primary_image_index", 0)) if args.command == "edit" else None
    notes: list[str] = []
    dimensions = parse_size(args.size)
    if dimensions:
        aspect = banana_models.fit_canvas_aspect(TRANSPORT_NAME, args.model, f"{dimensions[0]}:{dimensions[1]}", notes)
        resolution = banana_models.resolution_from_dimensions(TRANSPORT_NAME, args.model, dimensions[0], dimensions[1])
        requested_size = (f"{resolution}@{aspect}" if "canvas_fit_outpaint_preserve_content" in notes
                          else f"{dimensions[0]}x{dimensions[1]}")
        notes.append(f"original_requested_size_{dimensions[0]}x{dimensions[1]}")
        notes.extend(["aspect_from_explicit_size", f"explicit_size_mapped_to_{resolution.lower()}_tier"])
        return aspect, banana_models.validate_resolution(TRANSPORT_NAME, args.model, resolution), requested_size, notes

    if args.aspect:
        aspect = banana_models.fit_canvas_aspect(TRANSPORT_NAME, args.model, args.aspect, notes)
        notes.append("aspect_explicit")
    else:
        aspect = ""
        if args.command == "edit" and references:
            first = primary
            if not is_url(first):
                first_dimensions = (
                    oriented_image_dimensions(Path(first))
                    if getattr(args, "mask", None)
                    else image_dimensions(Path(first))
                )
                if first_dimensions:
                    aspect = banana_models.fit_canvas_aspect(
                        TRANSPORT_NAME,
                        args.model,
                        f"{first_dimensions[0]}:{first_dimensions[1]}",
                        notes,
                    )
                    notes.append("aspect_from_primary_reference_image" if getattr(args, "primary_image_index", 0) else "aspect_from_first_reference_image")
        if not aspect:
            inferred, note = infer_aspect_from_prompt(read_prompt(args))
            if inferred:
                aspect = banana_models.fit_canvas_aspect(TRANSPORT_NAME, args.model, inferred, notes)
                if note:
                    notes.append(note)
        if not aspect:
            aspect = DEFAULT_ASPECT
            notes.append("fallback_square_aspect")

    if args.resolution and args.resolution.lower() != "auto":
        resolution = normalized_resolution(args.resolution)
        notes.append(f"resolution_explicit_{resolution.lower()}")
    else:
        resolution, note = resolution_from_quality(args.quality)
        notes.append(note)
    resolution = banana_models.validate_resolution(TRANSPORT_NAME, args.model, resolution)
    return aspect, resolution, f"{resolution}@{aspect}", notes


def normalized_output_format(args: argparse.Namespace) -> str:
    value = (getattr(args, "output_format", None) or "png").strip().lower()
    if value == "jpg":
        return "jpeg"
    return value


def validate_output_format(args: argparse.Namespace, capability: dict[str, Any]) -> str:
    output_format = normalized_output_format(args)
    if not capability.get("supports_output_mime_type"):
        return output_format
    supported = tuple(capability.get("output_formats") or ("png", "jpeg"))
    if output_format not in supported or output_format not in OUTPUT_FORMAT_MIME_ENUMS:
        raise ValueError(
            f"Model '{args.model}' on Gemini generateContent supports only PNG and JPEG output formats; "
            f"'--output-format {output_format}' is not supported."
        )
    if getattr(args, "background", None) == "transparent" and output_format == "jpeg":
        raise ValueError(
            "Nano Banana 3 transparent backgrounds require PNG output; "
            "--output-format jpeg cannot be combined with --background transparent."
        )
    return output_format


def validate_common(args: argparse.Namespace) -> None:
    if args.model not in SUPPORTED_MODELS:
        supported = ", ".join(sorted(SUPPORTED_MODELS))
        raise ValueError(f"Gemini generateContent accepts only these model IDs: {supported}.")
    capability = banana_models.resolve_model(TRANSPORT_NAME, args.model)
    validate_output_format(args, capability)
    mask_path = mask_argument(args)
    flatten_path = flatten_markup_argument(args)
    if mask_path is not None and flatten_path is not None:
        raise ValueError("--mask and --flatten-markup are mutually exclusive.")
    if mask_path is not None:
        if getattr(args, "command", None) != "edit":
            raise ValueError("--mask is supported only for image edits.")
        if not capability.get("supports_hard_mask"):
            raise ValueError(
                f"Hard mask editing (--mask) is supported only for Nano Banana 3; model '{args.model}' does not support it."
            )
        if getattr(args, "primary_image_index", 0) != 0:
            raise ValueError("--mask applies only to the first input image (primary_image_index must be 0).")
        require_v1beta_image_config(args, "Hard mask editing (Part.imageMetadata)")
    if getattr(args, "background", None) and capability.get("supports_background"):
        require_v1beta_image_config(args, "imageConfig.background")


def mask_argument(args: argparse.Namespace) -> Path | None:
    value = getattr(args, "mask", None)
    if value is None:
        return None
    if not str(value).strip():
        raise ValueError("--mask requires a file path.")
    return Path(value)


def flatten_markup_argument(args: argparse.Namespace) -> Path | None:
    value = getattr(args, "flatten_markup", None)
    if value is None:
        return None
    if not str(value).strip():
        raise ValueError("--flatten-markup requires a file path.")
    return Path(value)


def layer_fits_image(layer_size: tuple[int, int], image_size: tuple[int, int]) -> bool:
    (lw, lh), (iw, ih) = layer_size, image_size
    if (lw, lh) == (iw, ih):
        return True
    if min(lw, lh, iw, ih) <= 0:
        return False
    return abs(round(lh * iw / lw) - ih) <= 1 and abs(round(lw * ih / lh) - iw) <= 1


def load_reference_bytes(reference: str, timeout: int) -> tuple[bytes, str]:
    if is_url(reference):
        data = download_image(reference, timeout, user_agent="fmage-gemini/1.0")
        mime_type = mime_type_from_bytes(data)
        return data, mime_type
    path = Path(reference)
    if not path.is_file():
        raise FileNotFoundError(f"Reference image not found: {reference}")
    data = path.read_bytes()
    sniffed = sniffed_image_type(data)
    mime_type = sniffed[1] if sniffed else mimetypes.guess_type(path.name)[0] or mime_type_from_bytes(data)
    return data, mime_type


def mime_type_from_bytes(data: bytes, fallback: str = "image/png") -> str:
    extension = sniff_extension(data, "png")
    return {
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "webp": "image/webp",
        "png": "image/png",
    }.get(extension, fallback)


def inline_image_part(reference: str, timeout: int) -> dict[str, Any]:
    data, mime_type = load_reference_bytes(reference, timeout)
    return {
        "inlineData": {
            "mimeType": mime_type,
            "data": base64.b64encode(data).decode("ascii"),
        }
    }


def _png_bytes(image: Any) -> bytes:
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _flatten_markup_part(reference: str, layer_path: Path, timeout: int, notes: list[str] | None) -> dict[str, Any]:
    if not layer_path.is_file():
        raise FileNotFoundError(f"Annotation layer not found: {layer_path}")
    layer_bytes = layer_path.read_bytes()
    if not layer_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("--flatten-markup layer must be a PNG image.")
    base_bytes, _ = load_reference_bytes(reference, timeout)
    from PIL import Image, ImageOps

    with Image.open(BytesIO(base_bytes)) as raw_base, Image.open(BytesIO(layer_bytes)) as raw_layer:
        base = ImageOps.exif_transpose(raw_base).convert("RGBA")
        layer = raw_layer.convert("RGBA")
        if not layer_fits_image(layer.size, base.size):
            raise ValueError(
                f"--flatten-markup layer is {layer.size[0]}x{layer.size[1]} but the edited image is "
                f"{base.size[0]}x{base.size[1]}."
            )
        if layer.size != base.size:
            layer = layer.convert("RGBa").resize(base.size, Image.Resampling.LANCZOS).convert("RGBA")
        combined = Image.alpha_composite(base, layer)
        encoded = _png_bytes(combined)
    if notes is not None:
        notes.append("markup_flattened_into_target")
    return {
        "inlineData": {
            "mimeType": "image/png",
            "data": base64.b64encode(encoded).decode("ascii"),
        }
    }


def _patch_count(width: int, height: int) -> int:
    return math.ceil(width / HARD_MASK_PATCH_SIZE) * math.ceil(height / HARD_MASK_PATCH_SIZE)


def _binarize_mask(image: Any) -> Any:
    from PIL import Image

    if image.mode in {"RGBA", "LA"} or ("transparency" in image.info):
        rgba = image.convert("RGBA")
        backing = Image.new("RGBA", rgba.size, (0, 0, 0, 255))
        gray = Image.alpha_composite(backing, rgba).convert("L")
    else:
        gray = image.convert("L")
    return gray.point(lambda pixel: 255 if pixel > 127 else 0, mode="L")


def _fit_hard_mask_budget(width: int, height: int) -> tuple[int, int]:
    patches = _patch_count(width, height)
    if patches <= HARD_MASK_MAX_PATCHES:
        return width, height
    scale = math.sqrt(HARD_MASK_MAX_PATCHES / patches)
    new_width = max(1, int(math.floor(width * scale)))
    new_height = max(1, int(math.floor(height * scale)))
    while _patch_count(new_width, new_height) > HARD_MASK_MAX_PATCHES and new_width > 1 and new_height > 1:
        scale *= 0.98
        new_width = max(1, int(math.floor(width * scale)))
        new_height = max(1, int(math.floor(height * scale)))
    return new_width, new_height


def _prepare_hard_mask_parts(
    base_reference: str,
    mask_path: Path,
    timeout: int,
    notes: list[str] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    if not mask_path.is_file():
        raise FileNotFoundError(f"Hard mask image not found: {mask_path}")
    mask_bytes = mask_path.read_bytes()
    if len(mask_bytes) > HARD_MASK_MAX_BYTES:
        raise ValueError(f"--mask exceeds the {HARD_MASK_MAX_BYTES}-byte limit.")
    if not mask_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Hard mask (--mask) must be a lossless PNG image (image/png).")
    # Verify the same input bytes we send, not a prior read during sidebar lookup.
    expected_mask = os.environ.get("FMAGE_MASK_SHA256")
    if expected_mask and expected_mask != hashlib.sha256(mask_bytes).hexdigest():
        raise ValueError("The saved hard mask has changed. Save the selection again.")

    base_bytes, base_mime = load_reference_bytes(base_reference, timeout)
    expected_base = os.environ.get("FMAGE_MASK_BASE_SHA256")
    if expected_base and expected_base != hashlib.sha256(base_bytes).hexdigest():
        raise ValueError("Hard mask no longer matches Image 1. Save the mask again on the current image.")
    from PIL import Image, ImageOps

    with Image.open(BytesIO(base_bytes)) as raw_base, Image.open(BytesIO(mask_bytes)) as raw_mask:
        orientation = raw_base.getexif().get(274) if hasattr(raw_base, "getexif") else None
        exif_transposed = orientation not in (None, 1)
        base_img = ImageOps.exif_transpose(raw_base) if exif_transposed else raw_base.copy()
        base_w, base_h = base_img.size
        if min(base_w, base_h) <= 0:
            raise ValueError("Base image has invalid dimensions.")
        if max(base_w, base_h) / min(base_w, base_h) > HARD_MASK_MAX_ASPECT_RATIO:
            raise ValueError("Hard mask editing supports base image aspect ratios up to 8:1.")
        mask_w, mask_h = raw_mask.size
        if not layer_fits_image((mask_w, mask_h), (base_w, base_h)) or (expected_base and raw_mask.size != base_img.size):
            raise ValueError(
                f"Hard mask is {mask_w}x{mask_h} but EXIF-oriented base image is {base_w}x{base_h}; "
                "mask must match base image dimensions."
            )

        binary_mask = _binarize_mask(raw_mask)
        if binary_mask.getextrema()[1] <= 127:
            raise ValueError("Hard mask must contain at least one white pixel (> 127) marking the editable region.")

        target_w, target_h = _fit_hard_mask_budget(base_w, base_h)
        resized_base = (target_w, target_h) != (base_w, base_h)
        if resized_base:
            base_img = base_img.resize((target_w, target_h), Image.Resampling.LANCZOS)
            binary_mask = binary_mask.resize((target_w, target_h), Image.Resampling.NEAREST)
            binary_mask = binary_mask.point(lambda pixel: 255 if pixel > 127 else 0, mode="L")
            if binary_mask.getextrema()[1] <= 127:
                raise ValueError("Hard mask lost all white editable pixels after scaling to the 2K patch budget.")
            if notes is not None:
                notes.append("hard_mask_base_downscaled_to_2k_budget")
        elif (mask_w, mask_h) != (base_w, base_h):
            binary_mask = binary_mask.resize((base_w, base_h), Image.Resampling.NEAREST)
            binary_mask = binary_mask.point(lambda pixel: 255 if pixel > 127 else 0, mode="L")
            if binary_mask.getextrema()[1] <= 127:
                raise ValueError("Hard mask lost all white editable pixels after aligning to base image dimensions.")
            if notes is not None:
                notes.append("hard_mask_resized_to_base")

        if exif_transposed or resized_base:
            encoded_base = _png_bytes(base_img)
            encoded_base_mime = "image/png"
            if exif_transposed and notes is not None:
                notes.append("hard_mask_base_exif_transposed")
        else:
            encoded_base = base_bytes
            encoded_base_mime = base_mime

        encoded_mask = _png_bytes(binary_mask)

    base_part = {
        "inlineData": {
            "mimeType": encoded_base_mime,
            "data": base64.b64encode(encoded_base).decode("ascii"),
        },
        "imageMetadata": {"referenceType": "BASE_IMAGE"},
    }
    mask_part = {
        "inlineData": {
            "mimeType": "image/png",
            "data": base64.b64encode(encoded_mask).decode("ascii"),
        },
        "imageMetadata": {"referenceType": "MASK"},
    }
    return base_part, mask_part


def build_google_search_tools(capability: dict[str, Any]) -> list[dict[str, Any]]:
    search_types = capability.get("google_search_types") or ()
    if "image" in search_types:
        return [{"googleSearch": {"searchTypes": {"webSearch": {}, "imageSearch": {}}}}]
    if "web" in search_types:
        return [{"googleSearch": {}}]
    return []


def build_payload(
    args: argparse.Namespace,
    prompt: str,
    references: list[str],
    aspect: str,
    resolution: str,
    notes: list[str] | None = None,
) -> dict[str, Any]:
    capability = banana_models.resolve_model(TRANSPORT_NAME, args.model)
    mask_path = mask_argument(args)
    flatten_path = flatten_markup_argument(args)
    primary_index = getattr(args, "primary_image_index", 0)

    if mask_path is not None and references:
        base_part, mask_part = _prepare_hard_mask_parts(references[0], mask_path, args.timeout, notes)
        other_parts = [inline_image_part(reference, args.timeout) for reference in references[1:]]
        parts: list[dict[str, Any]] = [base_part, mask_part, *other_parts, {"text": prompt}]
    else:
        parts = [{"text": prompt}]
        for index, reference in enumerate(references):
            if flatten_path is not None and index == primary_index:
                parts.append(_flatten_markup_part(reference, flatten_path, args.timeout, notes))
            else:
                parts.append(inline_image_part(reference, args.timeout))

    output_format = validate_output_format(args, capability)
    if resolution == "8K":
        require_v1beta_image_config(args, "8K resolution")

    image_config: dict[str, Any] = {
        "aspectRatio": aspect,
        "imageSize": "512" if resolution == "512px" else resolution,
    }
    background = getattr(args, "background", None)
    if background and capability.get("supports_background"):
        require_v1beta_image_config(args, "imageConfig.background")
        image_config["background"] = background.upper()

    generation_config: dict[str, Any] = {
        "responseModalities": ["TEXT", "IMAGE"],
        "imageConfig": image_config,
    }
    if getattr(args, "generation_config_format", "image-config") == "response-format":
        generation_config = {"responseFormat": {"image": generation_config["imageConfig"]}}
    if capability.get("supports_output_mime_type"):
        mime_enum = OUTPUT_FORMAT_MIME_ENUMS[output_format]
        if is_explicit_v1_base_url(args.base_url) and mime_enum == "IMAGE_PNG":
            if notes is not None:
                notes.append("output_format_png_requires_v1beta_omitted")
        else:
            response_format = generation_config.setdefault("responseFormat", {})
            image_response_format = response_format.setdefault("image", {})
            image_response_format["mimeType"] = mime_enum
            if notes is not None:
                notes.append(f"output_mime_type_{output_format}")
    if args.thinking_level:
        thinking_level = banana_models.resolve_thinking_level(
            TRANSPORT_NAME,
            args.model,
            args.thinking_level,
        )
        generation_config["thinkingConfig"] = {"thinkingLevel": thinking_level.upper()}
    payload: dict[str, Any] = {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": generation_config,
    }
    if getattr(args, "google_search", False):
        tools = build_google_search_tools(capability)
        if tools:
            payload["tools"] = tools
    return payload


def sanitize_payload(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: "[base64 image omitted]" if key == "data" and isinstance(item, str) else sanitize_payload(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [sanitize_payload(item) for item in value]
    return value


def api_key(args: argparse.Namespace) -> str:
    value = configured_value("", args.api_key_env)
    if not value:
        raise RuntimeError(
            "Missing provider API key. Configure the selected provider in providers.json "
            "(see the fmage-config skill)."
        )
    return value


def json_request(
    url: str,
    body: dict[str, Any],
    api_key_value: str,
    timeout: int,
    auth_scheme: str = "x-goog-api-key",
    *,
    stream: bool = False,
) -> dict[str, Any]:
    # Without an explicit User-Agent, urllib sends "Python-urllib/x.y", which
    # Cloudflare-fronted relays reject with error 1010 (browser_signature_banned).
    headers = {
        "Content-Type": "application/json",
        "Accept": SSE_ACCEPT_HEADER if stream else "application/json",
        "User-Agent": CLIENT_USER_AGENT,
    }
    if auth_scheme == "bearer":
        headers["Authorization"] = f"Bearer {api_key_value}"
    elif auth_scheme == "x-goog-api-key":
        headers["x-goog-api-key"] = api_key_value
    else:
        raise ValueError(f"Unsupported auth scheme: {auth_scheme}")
    request = urllib.request.Request(
        url,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(request, timeout=request_timeout(timeout)) as response:
            return read_gemini_response(response)
    except urllib.error.HTTPError as error:
        with error:
            body_text = read_response_bytes(error).decode("utf-8", errors="replace")
        raise ApiError(error.code, body_text) from error
    except urllib.error.URLError as error:
        raise RuntimeError(f"Network error: {error}") from error


def data_response_from_candidates(response: dict[str, Any]) -> dict[str, Any]:
    candidates = response.get("candidates")
    if not isinstance(candidates, list):
        raise RuntimeError(f"API response does not contain candidates: {json.dumps(response)[:1000]}")
    data: list[dict[str, Any]] = []
    for candidate in candidates:
        content = candidate.get("content") if isinstance(candidate, dict) else None
        parts = content.get("parts") if isinstance(content, dict) else None
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict):
                continue
            if part.get("thought") is True:
                continue
            inline = part.get("inlineData") or part.get("inline_data")
            if not isinstance(inline, dict) or not inline.get("data"):
                continue
            data.append(
                {
                    "b64_json": inline["data"],
                    "mimeType": inline.get("mimeType") or inline.get("mime_type"),
                }
            )
    if not data:
        data = _data_uri_images_from_text_parts(candidates)
    if not data:
        raise RuntimeError("Gemini response contained no inline image data.")
    return {"data": data}


_TEXT_DATA_URI = re.compile(r"data:(image/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)")


def _data_uri_images_from_text_parts(candidates: list[Any]) -> list[dict[str, Any]]:
    """Some relays emulate generateContent over chat completions and return the
    image as a Markdown data URI inside a text part instead of inlineData."""
    found: list[dict[str, Any]] = []
    for candidate in candidates:
        content = candidate.get("content") if isinstance(candidate, dict) else None
        parts = content.get("parts") if isinstance(content, dict) else None
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict) or part.get("thought") is True:
                continue
            text = part.get("text")
            if not isinstance(text, str) or "data:image/" not in text:
                continue
            for match in _TEXT_DATA_URI.finditer(text):
                payload = re.sub(r"\s+", "", match.group(2))
                if payload:
                    found.append({"b64_json": payload, "mimeType": match.group(1)})
    return found


def write_manifest(
    root: Path,
    run_dir: Path,
    command: str,
    payload: dict[str, Any],
    requested_size: str,
    images: list[Path],
    image_metadata: list[dict[str, Any]],
    response: dict[str, Any],
    notes: list[str],
    warnings: list[str],
    timing: dict[str, Any],
    *,
    mask: str | None = None,
) -> Path:
    timing["manifest_written_at"] = iso_now()
    manifest = {
        "command": command,
        "transport": TRANSPORT_NAME,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "request": request_metadata_without_prompts(sanitize_payload(payload)),
        "requested_size": requested_size,
        "images": [str(path.resolve()) for path in images],
        "image_metadata": image_metadata,
        "prompt_provenance": build_prompt_provenance(request_prompt(payload), response),
        "provider_response_metadata": sanitize_provider_response_metadata(response),
        "timing": timing,
        "notes": notes,
        "warnings": warnings,
    }
    if mask is not None:
        manifest["mask"] = mask
    path = run_dir / "manifest.json"
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    write_latest_state(root, path, images, manifest["created_at"])
    return path


def _canonical_image_format(path: Path) -> str | None:
    suffix = path.suffix.lower().lstrip(".")
    if suffix in {"jpg", "jpeg"}:
        return "jpeg"
    if suffix in {"png", "webp"}:
        return suffix
    return None


def output_format_warnings(
    args: argparse.Namespace,
    capability: dict[str, Any],
    payload: dict[str, Any],
    images: list[Path],
) -> list[str]:
    if not capability.get("supports_output_mime_type"):
        return []
    requested = (
        "png"
        if getattr(args, "background", None) == "transparent" and capability.get("supports_background")
        else normalized_output_format(args)
    )
    sent_mime = (
        payload.get("generationConfig", {})
        .get("responseFormat", {})
        .get("image", {})
        .get("mimeType")
    )
    warnings: list[str] = []
    for path in images:
        actual = _canonical_image_format(path)
        if not actual or actual == requested:
            continue
        if sent_mime:
            warnings.append(
                f"Requested {requested.upper()} output (responseFormat.image.mimeType={sent_mime}), "
                f"but provider returned {path.name} ({actual.upper()}); saved original bytes without "
                "local re-encoding. Note: Nano Banana 3 defaults opaque outputs to JPEG when a relay "
                "strips or ignores generationConfig.responseFormat on generateContent."
            )
        elif is_explicit_v1_base_url(args.base_url) and requested == "png":
            warnings.append(
                f"Requested PNG output, but base_url uses /v1 where IMAGE_PNG is unavailable; "
                f"provider returned {path.name} ({actual.upper()}) and original bytes were saved as-is. "
                "Switch base_url to /v1beta (or omit the version suffix) to request lossless PNG."
            )
    return warnings


@with_request_budget
def run_request(args: argparse.Namespace, references: list[str]) -> dict[str, Any]:
    timing: dict[str, Any] = {"transport_started_at": iso_now()}
    validate_common(args)
    capability = banana_models.resolve_model(TRANSPORT_NAME, args.model)
    prompt = read_prompt(args)
    aspect, resolution, requested_size, notes = resolve_shape(args, references)
    prompt = banana_models.apply_canvas_fit(prompt, aspect, notes)
    payload = build_payload(args, prompt, references, aspect, resolution, notes)
    mask_path = mask_argument(args)
    flatten_path = flatten_markup_argument(args)
    stream_enabled = bool(getattr(args, "stream", False))
    url = generate_content_endpoint(args.base_url, args.model, stream=stream_enabled)
    if args.dry_run:
        return {
            "dry_run": True,
            "timeout_seconds": args.timeout,
            "endpoint": url,
            "request": sanitize_payload(payload),
            "requested_size": requested_size,
            "requested_resolution": resolution,
            "requested_aspect_ratio": aspect,
            **({"mask": str(mask_path.resolve())} if mask_path else {}),
            **({"flatten_markup": str(flatten_path.resolve())} if flatten_path else {}),
            "notes": notes,
        }

    root = output_root(args)
    run_dir = root / time.strftime("%Y%m%d-%H%M%S")
    run_dir.mkdir(parents=True, exist_ok=True)
    timing["output_dir_created_at"] = iso_now()
    timing["provider_request_started_at"] = iso_now()
    response = json_request(
        url,
        payload,
        api_key(args),
        args.timeout,
        args.auth_scheme,
        stream=stream_enabled,
    )
    timing["provider_response_completed_at"] = iso_now()
    timing["download_started_at"] = iso_now()
    preferred_format = (
        "png"
        if getattr(args, "background", None) == "transparent" and capability.get("supports_background")
        else args.output_format
    )
    images = save_response_images_from_data(
        data_response_from_candidates(response),
        run_dir,
        args.timeout,
        preferred_format=preferred_format,
        base64_keys=("b64_json",),
    )
    timing["download_completed_at"] = iso_now()
    image_metadata = collect_image_metadata(images)
    warnings = [
        *output_size_warnings(args.size, image_metadata),
        *output_format_warnings(args, capability, payload, images),
    ]
    timing["manifest_write_started_at"] = iso_now()
    resolved_mask = str(mask_path.resolve()) if mask_path else None
    manifest = write_manifest(
        root,
        run_dir,
        args.command,
        payload,
        requested_size,
        images,
        image_metadata,
        response,
        notes,
        warnings,
        timing,
        mask=resolved_mask,
    )
    return {
        "images": [str(path.resolve()) for path in images],
        "image_metadata": image_metadata,
        "requested_size": requested_size,
        "requested_resolution": resolution,
        "requested_aspect_ratio": aspect,
        **({"mask": resolved_mask} if resolved_mask else {}),
        **({"flatten_markup": str(flatten_path.resolve())} if flatten_path else {}),
        "manifest": str(manifest.resolve()),
        "notes": notes,
        "warnings": warnings,
        "timing": timing,
    }


def add_common_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--prompt")
    parser.add_argument("--prompt-file")
    parser.add_argument("--size")
    parser.add_argument("--aspect")
    parser.add_argument("--resolution")
    parser.add_argument("--quality", choices=["low", "medium", "high", "auto"], default="high")
    parser.add_argument("--thinking-level", choices=["minimal", "medium", "high"])
    parser.add_argument("--background", choices=["auto", "opaque", "transparent"])
    parser.add_argument("--google-search", action="store_true", help="Enable Google Search grounding for Nano Banana models.")
    parser.add_argument("--output-format", choices=["png", "jpeg", "webp"], default="png")
    parser.add_argument("--generation-config-format", choices=["image-config", "response-format"], default="image-config")
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--api-key-env", default="PROVIDER_API_KEY")
    parser.add_argument("--auth-scheme", choices=["x-goog-api-key", "bearer"], default="x-goog-api-key")
    parser.add_argument("--output-dir")
    parser.add_argument("--timeout", type=timeout_seconds, default=None)
    parser.add_argument("--pending-total-timeout", type=int, default=0, help=argparse.SUPPRESS)
    parser.add_argument("--pending-fast-window", type=int, default=120, help=argparse.SUPPRESS)
    parser.add_argument("--pending-fast-interval", type=int, default=20, help=argparse.SUPPRESS)
    parser.add_argument("--pending-slow-interval", type=int, default=45, help=argparse.SUPPRESS)
    parser.add_argument("--stream", action="store_true", help="Use streamGenerateContent?alt=sse.")
    parser.add_argument("--dry-run", action="store_true")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Gemini generateContent image transport.")
    subparsers = parser.add_subparsers(dest="command", required=True)
    generate = subparsers.add_parser("generate")
    add_common_arguments(generate)
    edit = subparsers.add_parser("edit")
    add_common_arguments(edit)
    edit.add_argument("--image", action="append")
    edit.add_argument("--primary-image-index", type=int, default=0, help="Zero-based index of the image being edited.")
    edit.add_argument("--mask", help="Optional binary PNG hard mask (white=edit, black=preserve) for Nano Banana 3.")
    edit.add_argument("--flatten-markup", help=argparse.SUPPRESS)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        references = list(args.image or []) if args.command == "edit" else []
        if args.command == "edit" and not references:
            raise ValueError("Provide at least one --image path/URL.")
        result = run_request(args, references)
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
