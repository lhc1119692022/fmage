#!/usr/bin/env python3
"""Provider-independent Nano Banana capabilities. Keep configured wire IDs unchanged."""

from __future__ import annotations

import json
import math
from pathlib import Path
import re
from typing import Any


CAPABILITY_SPEC_PATH = Path(__file__).resolve().parents[1] / "config" / "banana-model-capabilities.json"


def _load_capability_spec() -> dict[str, Any]:
    try:
        value = json.loads(CAPABILITY_SPEC_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError(f"Invalid Nano Banana capability spec at {CAPABILITY_SPEC_PATH}: {error}") from error
    if not isinstance(value, dict):
        raise RuntimeError(f"Nano Banana capability spec at {CAPABILITY_SPEC_PATH} must be an object.")
    return value


CAPABILITY_SPEC = _load_capability_spec()
BASE_ASPECT_RATIOS = tuple(CAPABILITY_SPEC["base_aspect_ratios"])
MODEL_CAPABILITIES: dict[str, dict[str, Any]] = {
    model: {
        "display_name": capability["display_name"],
        "resolutions": tuple(capability["resolutions"]),
        "aspect_ratios": (*BASE_ASPECT_RATIOS, *tuple(capability.get("extra_aspect_ratios", ()))),
        "thinking_levels": tuple(capability.get("thinking_levels", ())),
        "default_thinking_level": capability.get("default_thinking_level"),
        "resolution_sizing": capability.get("resolution_sizing", "edge"),
        "supports_background": bool(capability.get("supports_background", False)),
        "supports_hard_mask": bool(capability.get("supports_hard_mask", False)),
        "supports_output_mime_type": bool(capability.get("supports_output_mime_type", False)),
        "output_formats": tuple(capability.get("output_formats", ())),
        "google_search_types": tuple(capability.get("google_search_types", ())),
        "size_table": {
            tier: dict(ratios)
            for tier, ratios in capability.get("size_table", {}).items()
        },
    }
    for model, capability in CAPABILITY_SPEC["models"].items()
}
MODEL_ALIASES = dict(CAPABILITY_SPEC["aliases"])
SUPPORTED_TRANSPORTS = {"gemini-generate-content", "openai-images"}


def wire_models_for(contract: str) -> tuple[str, ...]:
    if contract not in SUPPORTED_TRANSPORTS:
        raise ValueError(f"Unknown image transport '{contract}'.")
    return tuple(MODEL_ALIASES)


def resolve_model(contract: str, model: str, *, required: bool = True) -> dict[str, Any] | None:
    wire_models_for(contract)
    configured = str(model or "").strip()
    canonical = MODEL_ALIASES.get(configured.lower())
    if canonical is None:
        if required:
            raise ValueError(f"Unsupported Nano Banana model '{configured}'. Use Nano Banana Pro, 2, 2.1, or 3.")
        return None
    return {"provider_contract": contract, "wire_model": configured,
            "canonical_model": canonical, **MODEL_CAPABILITIES[canonical]}


def normalize_resolution(value: str) -> str:
    text = str(value or "").strip().lower().replace(" ", "")
    aliases = {
        "512": "512px",
        "512px": "512px",
        "0.5k": "512px",
        ".5k": "512px",
        "1": "1K",
        "1k": "1K",
        "1024": "1K",
        "1024px": "1K",
        "2": "2K",
        "2k": "2K",
        "2048": "2K",
        "2048px": "2K",
        "4": "4K",
        "4k": "4K",
        "4096": "4K",
        "4096px": "4K",
        "8": "8K",
        "8k": "8K",
        "8192": "8K",
        "8192px": "8K",
    }
    return aliases.get(text, str(value or "").strip().upper())


def resolution_from_edge(edge: int) -> str:
    if edge <= 768:
        return "512px"
    if edge <= 1408:
        return "1K"
    if edge <= 2816:
        return "2K"
    return "4K"


def resolution_from_area(width: int, height: int) -> str:
    if width <= 0 or height <= 0:
        raise ValueError(f"Invalid dimensions '{width}x{height}'.")
    effective_edge = math.sqrt(width * height)
    if effective_edge <= 1408:
        return "1K"
    if effective_edge <= 2816:
        return "2K"
    if effective_edge <= 5632:
        return "4K"
    return "8K"


def resolution_from_dimensions(contract: str, model: str, width: int, height: int) -> str:
    if width <= 0 or height <= 0:
        raise ValueError(f"Invalid dimensions '{width}x{height}'.")
    capability = resolve_model(contract, model)
    if capability.get("resolution_sizing") == "area":
        return resolution_from_area(width, height)
    return resolution_from_edge(max(width, height))


def official_size_for(contract: str, model: str, resolution: str, aspect: str) -> str | None:
    capability = resolve_model(contract, model)
    table = capability.get("size_table") or {}
    canonical_resolution = validate_resolution(contract, model, resolution)
    canonical_aspect = validate_aspect(contract, model, aspect)
    return table.get(canonical_resolution, {}).get(canonical_aspect)


def validate_resolution(contract: str, model: str, resolution: str) -> str:
    capability = resolve_model(contract, model)
    canonical = normalize_resolution(resolution)
    supported = capability["resolutions"]
    if canonical not in supported:
        raise ValueError(
            f"Model '{model}' does not support resolution '{resolution}'. "
            f"Use one of: {', '.join(supported)}."
        )
    return canonical


def _format_number(value: float) -> str:
    return str(int(value)) if value.is_integer() else f"{value:g}"


def normalize_aspect(value: str) -> str:
    text = str(value or "").strip().lower()
    pair = re.fullmatch(r"(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)", text)
    if pair:
        left = float(pair.group(1))
        right = float(pair.group(2))
        if left <= 0 or right <= 0:
            raise ValueError(f"Invalid aspect ratio '{value}'.")
        return f"{_format_number(left)}:{_format_number(right)}"

    ratio = float(text)
    if ratio <= 0:
        raise ValueError(f"Invalid aspect ratio '{value}'.")

    labels = dict.fromkeys(
        ratio_label
        for capability in MODEL_CAPABILITIES.values()
        for ratio_label in capability["aspect_ratios"]
    )
    for label in labels:
        left, right = (float(item) for item in label.split(":"))
        if math.isclose(ratio, left / right, rel_tol=1e-6, abs_tol=1e-6):
            return label
    return f"{_format_number(ratio)}:1"


def match_aspect_ratio(contract: str, model: str, value: str | float) -> str:
    capability = resolve_model(contract, model)
    text = str(value).strip().lower()
    pair = re.fullmatch(r"(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)", text)
    if pair:
        left = float(pair.group(1))
        right = float(pair.group(2))
        if left <= 0 or right <= 0:
            raise ValueError(f"Invalid derived aspect ratio '{value}'.")
        ratio = left / right
    else:
        ratio = float(text)
        if ratio <= 0:
            raise ValueError(f"Invalid derived aspect ratio '{value}'.")

    for label in capability["aspect_ratios"]:
        left, right = (float(item) for item in label.split(":"))
        if math.isclose(ratio, left / right, rel_tol=1e-6, abs_tol=1e-6):
            return label
    raise ValueError(
        f"Model '{model}' has no supported aspect_ratio token for derived ratio '{value}'. "
        f"Use one of: {', '.join(capability['aspect_ratios'])}."
    )


def nearest_aspect_ratio(contract: str, model: str, value: str | float) -> str:
    capability = resolve_model(contract, model)
    text = str(value).strip().lower()
    pair = re.fullmatch(r"(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)", text)
    if pair:
        left = float(pair.group(1))
        right = float(pair.group(2))
        if left <= 0 or right <= 0:
            raise ValueError(f"Invalid derived aspect ratio '{value}'.")
        ratio = left / right
    else:
        ratio = float(text)
        if ratio <= 0:
            raise ValueError(f"Invalid derived aspect ratio '{value}'.")

    def distance(label: str) -> float:
        left, right = (float(item) for item in label.split(":"))
        return abs(math.log((left / right) / ratio))

    return min(capability["aspect_ratios"], key=distance)


def aspect_from_dimensions(contract: str, model: str, width: int, height: int) -> str:
    if width <= 0 or height <= 0:
        raise ValueError(f"Invalid dimensions '{width}x{height}'.")
    return match_aspect_ratio(contract, model, width / height)


def validate_aspect(contract: str, model: str, aspect: str) -> str:
    capability = resolve_model(contract, model)
    canonical = normalize_aspect(aspect)
    supported = capability["aspect_ratios"]
    if canonical not in supported:
        raise ValueError(
            f"Model '{model}' does not support aspect ratio '{aspect}'. "
            f"Use one of: {', '.join(supported)}."
        )
    return canonical


def fit_canvas_aspect(contract: str, model: str, value: str, notes: list[str]) -> str:
    """Resolve a supported canvas before submission, preserving content geometry."""
    canonical = normalize_aspect(value)
    left, right = (float(part) for part in canonical.split(":"))
    if not math.isfinite(left) or not math.isfinite(right):
        raise ValueError(f"Invalid aspect ratio '{value}'.")
    try:
        return match_aspect_ratio(contract, model, canonical)
    except ValueError:
        aspect = nearest_aspect_ratio(contract, model, canonical)
        notes.extend([
            "canvas_aspect_mapped_to_nearest_supported",
            f"canvas_content_aspect_{canonical}",
            f"canvas_aspect_target_{aspect}",
            "canvas_fit_outpaint_preserve_content",
        ])
        return aspect


def apply_canvas_fit(prompt: str, aspect: str, notes: list[str]) -> str:
    if "canvas_fit_outpaint_preserve_content" not in notes:
        return prompt
    content_aspect = next(note.removeprefix("canvas_content_aspect_") for note in notes
                          if note.startswith("canvas_content_aspect_"))
    return (
        f"{prompt}\n\nAutomatic canvas-fit requirement: the requested {content_aspect} "
        f"content area must fit inside the supported {aspect} output canvas by outpainting only. "
        "Preserve all existing visible content, subjects, objects, composition, framing, "
        "relative geometry, typography, and original image area. For generation, compose the "
        "requested content within its original aspect ratio and extend only the surrounding canvas. "
        "Do not crop, stretch, squeeze, remove, or cover any original content. Extend only the "
        "necessary canvas edges with visually coherent continuation that matches the source "
        "perspective, lighting, colors, texture, and depth. Follow any explicit border styling "
        "requested by the user. Deliver the supported canvas without cropping it back."
    )


def resolve_thinking_level(contract: str, model: str, value: str | None) -> str | None:
    capability = resolve_model(contract, model)
    configured = str(value or "").strip().lower()
    supported = capability["thinking_levels"]
    if configured:
        if configured not in supported:
            if supported:
                raise ValueError(
                    f"Model '{model}' does not support thinking_level '{value}'. "
                    f"Use one of: {', '.join(supported)}."
                )
            raise ValueError(f"Model '{model}' does not support thinking_level.")
        return configured
    return capability["default_thinking_level"]
