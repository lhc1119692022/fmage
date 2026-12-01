#!/usr/bin/env python3
"""Seedream image generation through the Volcengine Ark image API contract.

Two transports cover one protocol. Both send the same official request body to
POST {base}{api_root}/images/generations and read image rows from the response's
data list; they differ only in the API root the service serves it under:
seedream-ark uses Ark's /api/v3, seedream-compat uses /v1 for third-party
services implementing the same contract.

The configured model ID is sent verbatim. Its Seedream identity comes from the ID
itself or, for opaque Ark endpoint IDs and aliases, from the model the platform
reports; never from a separate user setting. Generation is synchronous: there is
no task polling, so an asynchronous acceptance is reported, never resubmitted.
"""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PIL import Image, UnidentifiedImageError
from seedream_models import (
    DEFAULT_TRANSPORT, SPEC, TRANSPORTS, api_root, model_capability, recognized_family,
    resolve_canvas,
)
from transport_common import (
    build_prompt_provenance, collect_image_metadata, download_image, read_response_bytes,
    request_timeout, sanitize_provider_response_metadata, sniff_extension, timeout_seconds,
    with_request_budget,
)

LAYER_KEYS = {"z_index", "name", "description", "bounding_box", "bbox", "background", "size", "output_format", "text_recognition"}
# Transports that only ever existed as names in older checkpoints stay recoverable.
LEGACY_TRANSPORT_ROOTS = {"seedream-apimart": "/v1", "seedream-seedrouter": "/v1", "seedream": None}
UNSUPPORTED_ASYNC_STAGE = "async_task_unsupported"


class TransportFailure(RuntimeError):
    def __init__(self, detail, path, state):
        super().__init__(detail)
        self.context = {"stage": state["stage"], "checkpoint": str(path.resolve()),
                        "remote_task_id": state.get("remote_task_id"), "remote_status": state.get("remote_status"),
                        "recovery_id": state["recovery_id"], "generation_resubmitted": False}


def endpoint(base, transport=DEFAULT_TRANSPORT, suffix=""):
    """Resolve the URL a transport posts to.

    The API root is fixed per transport exactly as the OpenAI and Gemini transports
    fix /v1 and /v1beta: a base URL naming that root is kept, a bare origin gets it
    appended. Naming a different root is a different protocol, so it is rejected
    instead of being silently corrected.
    """
    root = api_root(transport)
    parsed = urllib.parse.urlsplit(base.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.query or parsed.fragment:
        raise ValueError("Seedream base_url must be HTTP(S) without query or fragment.")
    path = parsed.path.rstrip("/")
    if path.endswith("/images/generations"):
        raise ValueError("Seedream base_url must be an API root, not a full /images/generations endpoint.")
    if not path.endswith(root):
        if re.search(r"/v[0-9]+(?:beta)?$", path, re.IGNORECASE) or re.search(r"/api/v[0-9]+$", path, re.IGNORECASE) or path.endswith("/api"):
            raise ValueError(f"{transport} requires a {root} base URL; the configured base_url names a "
                             "different API root. Use the transport that serves that root.")
        path += root
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, path + suffix, "", ""))


def public_url(value):
    parsed = urllib.parse.urlsplit(value)
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc) and not parsed.username and not parsed.password


def reference_bytes(value, timeout):
    if value.lower().startswith("data:"):
        match = re.fullmatch(r"data:image/([a-z0-9.+-]+);base64,(.+)", value, re.IGNORECASE | re.DOTALL)
        if not match:
            raise ValueError("Seedream reference must be an image Base64 Data URI.")
        return base64.b64decode(match.group(2), validate=True)
    if public_url(value):
        return download_image(value, timeout, user_agent="fmage-seedream/1.0")
    return Path(value).read_bytes()


def inspect_reference(data, decompose, family):
    limits = SPEC["reference_constraints"]
    if len(data) > limits["max_bytes"]:
        raise ValueError("Seedream reference exceeds 30 MiB.")
    dimensions = None
    try:
        with Image.open(io.BytesIO(data)) as image:
            fmt, dimensions = (image.format or "").lower(), image.size
            image.verify()
    except UnidentifiedImageError:
        # HEIF decoders are optional in Pillow; do not relabel their original bytes.
        if len(data) > 16 and data[4:8] == b"ftyp" and data[8:12] in {b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1"}:
            fmt = "heic" if data[8:12].startswith(b"hei") else "heif"
        else:
            raise ValueError("Unsupported or invalid Seedream reference image.") from None
    if fmt == "jpg":
        fmt = "jpeg"
    if fmt not in limits["formats"]:
        raise ValueError(f"Unsupported Seedream reference format: {fmt}.")
    if decompose and fmt not in {"png", "jpeg"}:
        raise ValueError("Seedream decomposition requires one PNG or JPEG reference.")
    if dimensions:
        width, height = dimensions
        if width * height > limits["max_pixels"]:
            raise ValueError("Seedream reference exceeds 36 million pixels.")
        if decompose and width * height < limits["decomposition_min_pixels"]:
            raise ValueError("Seedream decomposition reference requires at least 262144 pixels.")
        # The edge and aspect rule is the documented 5.0 Pro reference constraint; an
        # unrecognized endpoint must not inherit a rule from a version we only guessed.
        if family == "seedream-5.0-pro" and (min(width, height) < limits["min_edge"] or not 1 / 16 <= width / height <= 16):
            raise ValueError("Seedream Pro reference must have edges >14 and an aspect within 1:16..16:1.")
    return fmt


def reference_values(args, family):
    references = args.image or []
    decompose = args.command == "decompose"
    if (args.command == "edit" and not references) or (decompose and len(references) != 1):
        raise ValueError("Editing requires references; decomposition requires exactly one image.")
    if len(references) > SPEC["unknown_model"]["max_reference_images"]:
        raise ValueError("Seedream accepts at most 10 reference images.")
    if args.primary_image_index < 0 or (args.primary_image_index and args.primary_image_index >= len(references)):
        raise ValueError("primary_image_index is outside the reference image list.")
    values = []
    for index, value in enumerate(references):
        data = reference_bytes(value, args.timeout)
        fmt = inspect_reference(data, decompose, family)
        if index == 0 and args.flatten_markup:
            with Image.open(io.BytesIO(data)) as source, Image.open(args.flatten_markup) as layer:
                if layer.size != source.size:
                    raise ValueError("Flatten annotation must match the original image dimensions.")
                output = io.BytesIO()
                Image.alpha_composite(source.convert("RGBA"), layer.convert("RGBA")).save(output, "PNG")
                data, fmt = output.getvalue(), "png"
                inspect_reference(data, decompose, family)
        values.append(f"data:image/{fmt};base64," + base64.b64encode(data).decode("ascii"))
    # Input order is semantic: a primary index must never reorder numbered references.
    return values


def safe_request(payload):
    return {key: ([f"[reference {index + 1}]" for index in range(len(value))] if isinstance(value, list) else "[reference 1]")
            if key == "image" else value for key, value in payload.items()}


def build_payload(args):
    capability = model_capability(args.model)
    family = capability["canonical_model"]
    decompose = args.command == "decompose"
    prompt = Path(args.prompt_file).read_text(encoding="utf-8") if args.prompt_file else args.prompt
    if not decompose and (not isinstance(prompt, str) or not prompt.strip()):
        raise ValueError("A non-empty complete prompt is required.")
    if args.output_format not in {"png", "jpeg"}:
        raise ValueError("Seedream output_format must be png or jpeg.")
    if decompose and args.output_format != "png":
        raise ValueError("Decomposition uses PNG to preserve layer alpha.")
    layer_options = args.max_images is not None or bool(args.text_recognition)
    if not decompose and layer_options:
        raise ValueError("Layer controls require decomposition.")
    if layer_options and capability["text_recognition"] is False:
        raise ValueError(f"max_images and text_recognition are Seedream 5.5 controls; {capability['display_name']} does not accept them.")
    canvas = resolve_canvas(
        args.size,
        args.aspect,
        args.resolution,
        decompose,
        prompt or "",
        aspect_user_requested=bool(getattr(args, "aspect_user_requested", False)),
        model=args.model,
    )
    payload = {"model": args.model, **canvas["payload"], "output_format": args.output_format,
               "response_format": args.response_format, "watermark": False,
               "optimize_prompt_options": {"mode": "standard"}}
    if prompt:
        payload["prompt"] = prompt
    if decompose:
        payload["layer_decomposition"] = True
        # 5.5 always states its limit; an unrecognized endpoint forwards the controls
        # only when requested, so a 5.0 Pro endpoint behind an opaque ID still works.
        if family == "seedream-5.5" or (family is None and layer_options):
            maximum = args.max_images if args.max_images is not None else capability["default_decomposition_images"]
            if not 2 <= maximum <= 100:
                raise ValueError("max_images must be between 2 and 100, including the base.")
            payload["layer_decomposition_options"] = {"max_images": maximum, "text_recognition": bool(args.text_recognition)}
    else:
        payload["background"] = args.background
        if args.background == "transparent" and payload["output_format"] == "jpeg":
            payload["output_format"] = "png"
            canvas.setdefault("warnings", []).append('Mapped output_format="jpeg" to "png" because Seedream transparency requires PNG.')
    values = reference_values(args, family)
    if values:
        payload["image"] = values if len(values) > 1 else values[0]
    return payload, canvas, capability


def decomposition_limit(payload, capability):
    options = payload.get("layer_decomposition_options")
    return options["max_images"] if options else capability["max_decomposition_images"]


def http_json(url, key, payload):
    headers = {"Authorization": f"Bearer {key}", "Accept": "application/json", "Content-Type": "application/json",
               "User-Agent": "fmage-seedream/1.0"}
    request = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                                     headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=request_timeout(None)) as response:
            result = json.loads(read_response_bytes(response))
    except urllib.error.HTTPError as error:
        # Provider errors can echo submitted image bytes and signed URLs; keep status only.
        hint = (f" No Seedream images API answered at {url}; base_url must be the official Ark address "
                "or a service implementing the same /images/generations contract.") if error.code in {404, 405} else ""
        failure = RuntimeError(f"Seedream HTTP {error.code}; inspect the provider log for details.{hint}")
        failure.submission_rejected = 400 <= error.code < 500
        raise failure from error
    if not isinstance(result, dict):
        raise ValueError("Seedream response must be a JSON object.")
    return result


def response_rows(response):
    rows = response.get("data", [])
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError("Invalid Seedream image data list.")
    return rows


def async_task_id(response):
    """Task ID of an asynchronous task envelope; None when the response carries images."""
    data = response.get("data")
    bodies = [response, *(data if isinstance(data, list) else [data])]
    bodies = [body for body in bodies if isinstance(body, dict)]
    if any(body.get("url") or body.get("b64_json") for body in bodies):
        return None
    for body in bodies:
        task = body.get("task_id") or (body.get("id") if body.get("status") is not None else None)
        if isinstance(task, (str, int)) and str(task):
            return str(task)
    return None


def write_checkpoint(path, state, stage, **changes):
    state.update(changes, stage=stage, updated_at=datetime.now(timezone.utc).isoformat())
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def check_response(response, checkpoint, state):
    if response.get("error"):
        raise RuntimeError("Seedream rejected the generation; inspect the provider log.")
    task = async_task_id(response)
    if task:
        # Accepted but asynchronous: polling is outside the official contract, and
        # submitting again would pay twice, so record the task and stop.
        write_checkpoint(checkpoint, state, UNSUPPORTED_ASYNC_STAGE, remote_task_id=task)
        raise RuntimeError(
            f"The service accepted the request as asynchronous task {task} instead of returning official "
            "synchronous Seedream image data. Fmage follows the official Volcengine Ark image API only; use "
            "the official Ark address or a service implementing the same synchronous contract. Not resubmitted.")
    return response


def save_bytes(data, root, index):
    extension = sniff_extension(data)
    if extension not in {"png", "jpg", "jpeg", "webp"}:
        raise ValueError("Unexpected Seedream output image encoding.")
    directory = Path(os.environ.get("FMAGE_DIRECT_OUTPUT_DIR") or root)
    directory.mkdir(parents=True, exist_ok=True)
    stamp = os.environ.get("FMAGE_OUTPUT_TIMESTAMP") or time.strftime("%Y%m%d-%H%M%S")
    sequence = int(os.environ.get("FMAGE_OUTPUT_SEQUENCE", "1")) + index
    for suffix in range(10000):
        path = directory / f"{stamp}-{sequence:03d}{'-' + str(suffix) if suffix else ''}.{extension}"
        try:
            with path.open("xb") as handle:
                handle.write(data)
            return path.resolve()
        except FileExistsError:
            continue
    raise RuntimeError("Unable to allocate Seedream image output name.")


def finish(args, response, checkpoint, state):
    rows = response_rows(response) if response is not None else state.get("result_rows", [])
    if not rows:
        raise RuntimeError("Seedream completed without image data.")
    reported = response.get("model") if response is not None else None
    if isinstance(reported, str) and reported.strip():
        state["reported_model"] = reported
        # An opaque endpoint ID learns its identity from the model the platform ran.
        if not state.get("model_family"):
            state["model_family"] = recognized_family(reported)
            state["model_family_source"] = "response" if state["model_family"] else None
    decompose = state["command"] == "decompose"
    if not state.get("request") and not decompose and (len(rows) > 1 or any("z_index" in row for row in rows)):
        # A checkpoint written before the transports were unified may predate the
        # persisted request; several layered rows prove what the command was.
        state["command"] = "decompose"
        decompose = True
        state.setdefault("max_images", SPEC["models"].get(state.get("model_family") or "", SPEC["unknown_model"])["max_decomposition_images"])
    maximum = 1
    if decompose:
        family_limit = SPEC["models"].get(state.get("model_family") or "", SPEC["unknown_model"])["max_decomposition_images"]
        maximum = min(state.get("max_images") or family_limit, family_limit)
    if len(rows) > maximum:
        raise RuntimeError("Seedream returned more images than the requested contract permits.")
    # Persist received bytes and URLs before delivery, so saving or CDN failures
    # can resume locally without a second billable generation. Provider-supplied
    # rows must never be allowed to name a local file.
    if response is not None:
        durable_rows = []
        for index, row in enumerate(rows):
            durable = {key: value for key, value in row.items() if key not in {"b64_json", "local_image"}}
            if row.get("b64_json"):
                cached = checkpoint.parent / f"response-{index}.image"
                cached.write_bytes(base64.b64decode(row["b64_json"], validate=True))
                durable["local_image"] = cached.name
            durable_rows.append(durable)
        rows = durable_rows
    write_checkpoint(checkpoint, state, "downloading", result_rows=rows)
    saved = state.setdefault("saved_images", {})
    images, layers = [], []
    output_warnings = []
    for index, row in enumerate(rows):
        previous = Path(saved[str(index)]) if saved.get(str(index)) else None
        if previous and previous.is_file():
            data = previous.read_bytes()
        elif row.get("local_image"):
            cached = (checkpoint.parent / row["local_image"]).resolve()
            if cached.parent != checkpoint.parent.resolve():
                raise ValueError("Seedream cached image must stay within its checkpoint directory.")
            data = cached.read_bytes()
        elif public_url(str(row.get("url", ""))):
            data = download_image(row["url"], args.timeout, user_agent="fmage-seedream/1.0")
        else:
            raise ValueError("Seedream result has neither a valid image URL nor cached image bytes.")
        with Image.open(io.BytesIO(data)) as image:
            if image.format not in {"PNG", "JPEG"}:
                raise ValueError("Seedream returned an unexpected output format.")
            if decompose and index > 0 and image.format != "PNG":
                raise ValueError("Seedream layer is not a transparent PNG asset.")
            requested_encoding = state.get("request", {}).get("output_format")
            actual_encoding = "jpeg" if image.format == "JPEG" else "png"
            if requested_encoding and (not decompose or index == 0) and actual_encoding != requested_encoding:
                output_warnings.append(f"Provider returned {actual_encoding} instead of requested {requested_encoding}; original bytes were preserved.")
            requested_pixels = state.get("canvas", {}).get("requested_size") or ""
            if not decompose and re.fullmatch(r"[0-9]+x[0-9]+", requested_pixels):
                if image.size != tuple(map(int, requested_pixels.split("x"))):
                    output_warnings.append(f"Provider returned {image.width}x{image.height} instead of requested {requested_pixels}.")
            image.verify()
        path = previous if previous and previous.is_file() else save_bytes(data, checkpoint.parent, index)
        saved[str(index)] = str(path.resolve())
        write_checkpoint(checkpoint, state, "downloading")
        images.append(path)
        if decompose:
            layers.append({"path": str(path), "role": "base" if index == 0 else "layer",
                           **{key: value for key, value in row.items() if key in LAYER_KEYS}})
    result = {"transport": args.transport, "model": state["model"], "command": state["command"],
              "model_family": state.get("model_family"), "model_family_source": state.get("model_family_source"),
              "reported_model": state.get("reported_model"),
              "request": state.get("request", {}), "images": [str(path) for path in images],
              "image_metadata": collect_image_metadata(images), "image_count": len(images),
              "status": "completed", "async_mode": False,
              **state.get("canvas", {}), "remote_task_id": None, "remote_status": "completed",
              "checkpoint": str(checkpoint.resolve()), "recovery_id": state["recovery_id"],
              "generation_resubmitted": False, "prompt_provenance": build_prompt_provenance(state.get("request", {}).get("prompt")),
              "provider_response_metadata": sanitize_provider_response_metadata(response) if response else {}}
    result.pop("payload", None)
    result["warnings"] = [*result.get("warnings", []), *output_warnings]
    if decompose:
        result["layers"] = layers
        result["layer_count"] = len(layers) - 1
    manifest = checkpoint.parent / "manifest.json"
    result["manifest"] = str(manifest.resolve())
    manifest.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    write_checkpoint(checkpoint, state, "saved", remote_status="completed", images=result["images"])
    return result


def recovery_state(args, key):
    """Find the local checkpoint named by recovery_id; Ark has no remote task query."""
    root = Path(args.output_dir)
    matches = []
    for candidate in root.rglob("remote-task.json") if root.exists() else []:
        try:
            state = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if state.get("transport") in {*TRANSPORTS, *LEGACY_TRANSPORT_ROOTS} and args.remote_task_id in {state.get("recovery_id"), state.get("remote_task_id")}:
            matches.append((candidate.stat().st_mtime, candidate, state))
    if not matches:
        raise ValueError("Seedream has no remote task query; a matching local recovery_id checkpoint is required.")
    expected = endpoint(args.base_url, args.transport)
    fingerprint = hashlib.sha256(key.encode()).hexdigest()
    matches = [item for item in matches if item[2].get("base_url") == expected and
               item[2].get("credential_fingerprint") == fingerprint]
    if not matches:
        raise ValueError("Seedream recovery requires the original service URL and submission API key.")
    _, path, state = max(matches, key=lambda item: item[0])
    if not state.get("result_rows"):
        raise ValueError(f"Checkpoint {state['recovery_id']} (stage {state.get('stage')}) holds no returned image data to "
                         "download. Seedream results cannot be queried later; do not resubmit automatically.")
    return path, state


@with_request_budget
def run(args):
    recovering = args.command == "recover"
    payload, canvas, capability = (None, {}, None) if recovering else build_payload(args)
    generation_url = endpoint(args.base_url, args.transport, "/images/generations")
    if args.dry_run:
        if recovering:
            model_capability(args.model)
        return {"dry_run": True, "transport": args.transport, "model": args.model,
                "command": args.command, "method": "LOCAL" if recovering else "POST",
                "endpoint": None if recovering else generation_url,
                "model_family": None if recovering else capability["canonical_model"],
                "request": safe_request(payload) if payload else None, **{k: v for k, v in canvas.items() if k != "payload"},
                "generation_resubmitted": False, "async_mode": False}
    key = os.environ.get(args.api_key_env, "").strip()
    if not key:
        raise ValueError("Missing Seedream provider API key.")
    if recovering:
        checkpoint, state = recovery_state(args, key)
    else:
        root = Path(args.output_dir) / ("seedream-" + uuid.uuid4().hex)
        root.mkdir(parents=True, exist_ok=False)
        checkpoint = root / "remote-task.json"
        family = capability["canonical_model"]
        state = {"transport": args.transport, "model": args.model, "model_family": family,
                 "model_family_source": "model_id" if family else None, "command": args.command,
                 "request": safe_request(payload), "canvas": canvas,
                 "max_images": decomposition_limit(payload, capability) if args.command == "decompose" else 1,
                 "recovery_id": root.name, "base_url": endpoint(args.base_url, args.transport),
                 "credential_fingerprint": hashlib.sha256(key.encode()).hexdigest()}
    state.pop("error", None)
    write_checkpoint(checkpoint, state, "recovering" if recovering else "submitting")
    try:
        if recovering:
            return finish(args, None, checkpoint, state)
        response = check_response(http_json(generation_url, key, payload), checkpoint, state)
        return finish(args, response, checkpoint, state)
    except Exception as error:
        previous = state["stage"]
        stage = ("submission_failed" if previous == "submitting" and getattr(error, "submission_rejected", False) else
                 "submission_uncertain" if previous == "submitting" else
                 "download_failed" if previous == "downloading" else
                 previous if previous == UNSUPPORTED_ASYNC_STAGE else "recovery_failed")
        detail = str(error).replace(key, "[redacted]")
        detail = re.sub(r"data:image/[^\s\"']+", "[image data redacted]", detail)
        write_checkpoint(checkpoint, state, stage, error=detail)
        raise TransportFailure(detail, checkpoint, state) from error


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["generate", "edit", "decompose", "recover"])
    parser.add_argument("--transport", choices=TRANSPORTS, default=DEFAULT_TRANSPORT)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--api-key-env", default="FMAGE_ACTIVE_API_KEY")
    parser.add_argument("--prompt")
    parser.add_argument("--prompt-file")
    parser.add_argument("--image", action="append")
    parser.add_argument("--primary-image-index", type=int, default=0)
    parser.add_argument("--size")
    parser.add_argument("--aspect")
    parser.add_argument("--aspect-user-requested", action="store_true")
    parser.add_argument("--resolution")
    parser.add_argument("--output-format", default="png")
    parser.add_argument("--background", choices=["opaque", "transparent", "auto"], default="opaque")
    parser.add_argument("--response-format", choices=["url", "b64_json"], default="url")
    parser.add_argument("--max-images", type=int)
    parser.add_argument("--text-recognition", action="store_true")
    parser.add_argument("--flatten-markup")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--remote-task-id", help="Local recovery_id (or recorded task ID) of an earlier checkpoint.")
    parser.add_argument("--timeout", type=timeout_seconds)
    parser.add_argument("--dry-run", action="store_true")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "recover" and not args.remote_task_id:
            raise ValueError("Recovery requires the local recovery_id of an earlier Seedream request.")
        result = run(args)
    except Exception as error:
        if getattr(error, "context", None):
            print(json.dumps({"failure_type": "fmage_transport_failure", "error": str(error), **error.context}, ensure_ascii=False))
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
