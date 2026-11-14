#!/usr/bin/env python3
"""Seedream platform contracts: one submission, durable task identity and layer assets."""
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
from seedream_models import SPEC, TRANSPORTS, model_capability, resolve_canvas
from transport_common import (
    STATUS_QUERY_TIMEOUT_SECONDS, build_prompt_provenance, collect_image_metadata,
    download_image, read_response_bytes, request_timeout, sanitize_provider_response_metadata,
    sniff_extension, timeout_seconds, with_request_budget,
)

PENDING = {"submitted", "accepted", "queued", "pending", "processing", "running", "in_progress"}
SUCCESS = {"completed", "success", "succeeded"}
FAILURE = {"failed", "error", "cancelled", "canceled", "expired"}
LAYER_KEYS = {"z_index", "name", "description", "bounding_box", "bbox", "background", "size", "output_format", "text_recognition"}


class TransportFailure(RuntimeError):
    def __init__(self, detail, path, state):
        super().__init__(detail)
        self.context = {"stage": state["stage"], "checkpoint": str(path.resolve()),
                        "remote_task_id": state.get("remote_task_id"), "remote_status": state.get("remote_status"),
                        "recovery_id": state["recovery_id"], "generation_resubmitted": False}


def endpoint(base, transport, suffix):
    parsed = urllib.parse.urlsplit(base.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.query or parsed.fragment:
        raise ValueError("Seedream base_url must be HTTP(S) without query or fragment.")
    path = parsed.path.rstrip("/")
    version = "/api/v3" if transport == "seedream-ark" else "/v1"
    if not path.endswith(version):
        if re.search(r"/v[0-9]+(?:beta)?$", path):
            raise ValueError(f"Seedream transport requires a {version} base URL.")
        path += version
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
    if len(data) > SPEC["reference_constraints"]["max_bytes"]:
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
    if fmt not in SPEC["reference_constraints"]["formats"]:
        raise ValueError(f"Unsupported Seedream reference format: {fmt}.")
    if decompose and fmt not in {"png", "jpeg"}:
        raise ValueError("Seedream decomposition requires one PNG or JPEG reference.")
    if dimensions:
        width, height = dimensions
        if width * height > 36000000:
            raise ValueError("Seedream reference exceeds 36 million pixels.")
        if decompose and width * height < 262144:
            raise ValueError("Seedream decomposition reference requires at least 262144 pixels.")
        if family == "seedream-5.0-pro" and (min(width, height) < 15 or not 1 / 16 <= width / height <= 16):
            raise ValueError("Seedream Pro reference must have edges >14 and an aspect within 1:16..16:1.")
    return fmt


def reference_values(args, family):
    references = args.image or []
    decompose = args.command == "decompose"
    if (args.command == "edit" and not references) or (decompose and len(references) != 1):
        raise ValueError("Editing requires references; decomposition requires exactly one image.")
    if len(references) > 10:
        raise ValueError("Seedream accepts at most 10 reference images.")
    if args.primary_image_index < 0 or (args.primary_image_index and args.primary_image_index >= len(references)):
        raise ValueError("primary_image_index is outside the reference image list.")
    if args.transport == "seedream-seedrouter":
        if args.flatten_markup or any(not public_url(value) for value in references):
            raise ValueError("SeedRouter accepts public reference URLs only, not Data URI/local files or flattened annotations. No upload was performed.")
        return references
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
            if key in {"image", "image_urls"} else value for key, value in payload.items()}


def build_payload(args):
    capability = model_capability(args.model, args.model_family, args.transport)
    decompose = args.command == "decompose"
    prompt = Path(args.prompt_file).read_text(encoding="utf-8") if args.prompt_file else args.prompt
    if not decompose and (not isinstance(prompt, str) or not prompt.strip()):
        raise ValueError("A non-empty complete prompt is required.")
    if args.output_format not in {"png", "jpeg"}:
        raise ValueError("Seedream output_format must be png or jpeg.")
    if decompose and args.output_format != "png":
        raise ValueError("Decomposition uses PNG to preserve layer alpha.")
    if args.response_format != "url" and args.transport != "seedream-ark":
        raise ValueError("This Seedream relay returns URLs only; response_format is a carrier, not output encoding.")
    if not decompose and (args.max_images is not None or args.text_recognition):
        raise ValueError("Layer controls require decomposition.")
    if (args.max_images is not None or args.text_recognition) and not capability["text_recognition"]:
        raise ValueError("max_images and text_recognition are available only for Seedream 5.5 decomposition.")
    canvas = resolve_canvas(args.size, args.aspect, args.resolution, args.transport, decompose, prompt or "")
    payload = {"model": args.model, **canvas["payload"], "output_format": args.output_format,
               "watermark": False, "optimize_prompt_options": {"mode": "standard"}}
    if not decompose and args.background == "transparent":
        if payload["output_format"] == "jpeg":
            payload["output_format"] = "png"
            canvas.setdefault("warnings", []).append('Mapped output_format="jpeg" to "png" because Seedream transparency requires PNG.')
    if prompt:
        payload["prompt"] = prompt
    if args.transport == "seedream-ark":
        payload["response_format"] = args.response_format
        if not decompose:
            payload["background"] = args.background
    else:
        if not decompose:
            payload["background"] = args.background
        if args.transport == "seedream-apimart":
            payload["n"] = 1
    if decompose:
        payload["layer_decomposition"] = True
        if capability["text_recognition"]:
            maximum = args.max_images if args.max_images is not None else 30
            if not 2 <= maximum <= 100:
                raise ValueError("max_images must be between 2 and 100, including the base.")
            payload["layer_decomposition_options"] = {"max_images": maximum, "text_recognition": bool(args.text_recognition)}
    values = reference_values(args, capability["canonical_model"])
    if values:
        payload["image_urls" if args.transport == "seedream-apimart" else "image"] = (
            values if args.transport == "seedream-apimart" or len(values) > 1 else values[0])
    return payload, canvas, capability


def http_json(url, key, payload=None):
    headers = {"Authorization": f"Bearer {key}", "Accept": "application/json", "User-Agent": "fmage-seedream/1.0"}
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method="POST" if payload is not None else "GET")
    try:
        with urllib.request.urlopen(request, timeout=request_timeout(None if payload is not None else STATUS_QUERY_TIMEOUT_SECONDS)) as response:
            result = json.loads(read_response_bytes(response))
    except urllib.error.HTTPError as error:
        # Provider errors can echo submitted image bytes and signed URLs; keep status only.
        failure = RuntimeError(f"Seedream HTTP {error.code}; inspect the provider task log for details.")
        failure.submission_rejected = 400 <= error.code < 500
        raise failure from error
    if not isinstance(result, dict):
        raise ValueError("Seedream response must be a JSON object.")
    return result


def task_body(response):
    return response["data"] if isinstance(response.get("data"), dict) else response


def response_rows(response, transport):
    body = task_body(response)
    if transport == "seedream-apimart":
        images = body.get("result", {}).get("images", [])
        rows = []
        if not isinstance(images, list):
            raise ValueError("Invalid APIMart result images.")
        for image in images:
            if not isinstance(image, dict):
                raise ValueError("Invalid APIMart result image group.")
            urls = image.get("url", [])
            urls = [urls] if isinstance(urls, str) else urls
            if not isinstance(urls, list):
                raise ValueError("Invalid APIMart URL list.")
            for index, url in enumerate(urls):
                row = {"url": url}
                for field, name in [("layers", None), ("sizes", "size"), ("output_formats", "output_format"), ("backgrounds", "background")]:
                    entries = image.get(field)
                    if isinstance(entries, list) and len(entries) == len(urls):
                        if name:
                            row[name] = entries[index]
                        elif isinstance(entries[index], dict):
                            row.update({k: v for k, v in entries[index].items() if k in LAYER_KEYS})
                rows.append(row)
        return rows
    rows = body.get("output", {}).get("data", []) if transport == "seedream-seedrouter" else response.get("data", [])
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError("Invalid Seedream image data list.")
    return rows


def write_checkpoint(path, state, stage, **changes):
    state.update(changes, stage=stage, updated_at=datetime.now(timezone.utc).isoformat())
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def await_result(response, args, key, checkpoint, state):
    if args.transport == "seedream-ark":
        if response.get("error"):
            raise RuntimeError("Seedream Ark rejected the generation; inspect the provider log.")
        return response
    while True:
        body = task_body(response)
        # Submission uses an array wrapper at APIMart, unlike task queries.
        if isinstance(response.get("data"), list) and response["data"]:
            body = response["data"][0]
        task_id = str(body.get("task_id") or body.get("id") or state.get("remote_task_id") or "")
        if state.get("remote_task_id") and task_id != state["remote_task_id"]:
            raise ValueError("Seedream task ID changed during retrieval.")
        status = str(body.get("status") or "").lower()
        write_checkpoint(checkpoint, state, "waiting", remote_task_id=task_id or None, remote_status=status or "unknown")
        if status in FAILURE or response.get("error") or body.get("error"):
            raise RuntimeError(f"Seedream task failed ({status or 'error'}); inspect the provider task log.")
        if status in SUCCESS:
            return response
        if not task_id:
            raise RuntimeError("Seedream response has no task ID. Submission state is unknown; do not resubmit.")
        if status and status not in PENDING:
            raise RuntimeError(f"Unsupported Seedream task status: {status}")
        # Read immediately after acceptance; sleep only between subsequent reads.
        if state.get("remote_poll_count", 0):
            time.sleep(request_timeout(10 if args.transport == "seedream-seedrouter" else 3))
        response = http_json(endpoint(args.base_url, args.transport, "/tasks/" + urllib.parse.quote(task_id, safe="")), key)
        state["remote_poll_count"] = state.get("remote_poll_count", 0) + 1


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
    rows = response_rows(response, args.transport) if response is not None else state.get("result_rows", [])
    if not rows:
        raise RuntimeError("Seedream completed without image data.")
    if not state.get("request") and (len(rows) > 1 or any("z_index" in row for row in rows)):
        state["command"] = "decompose"
        state["max_images"] = 100 if args.transport == "seedream-apimart" else 17
    if not state.get("request") and response:
        returned_model = task_body(response).get("model") or response.get("model")
        if isinstance(returned_model, str) and returned_model:
            state["model"] = returned_model
    decompose = state["command"] == "decompose"
    maximum = state.get("max_images", 17) if decompose else 1
    if len(rows) > maximum:
        raise RuntimeError("Seedream returned more images than the requested contract permits.")
    # Persist URL results before any CDN call so delivery can resume without generation.
    durable_rows = [{key: value for key, value in row.items() if key != "b64_json"} for row in rows]
    write_checkpoint(checkpoint, state, "downloading", result_rows=durable_rows)
    images, layers = [], []
    output_warnings = []
    for index, row in enumerate(rows):
        if row.get("b64_json"):
            data = base64.b64decode(row["b64_json"], validate=True)
        elif public_url(str(row.get("url", ""))):
            data = download_image(row["url"], args.timeout, user_agent="fmage-seedream/1.0")
        else:
            raise ValueError("Seedream result has neither a valid image URL nor base64 image bytes.")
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
        path = save_bytes(data, checkpoint.parent, index)
        images.append(path)
        if decompose:
            layers.append({"path": str(path), "role": "base" if index == 0 else "layer",
                           **{key: value for key, value in row.items() if key in LAYER_KEYS}})
    result = {"transport": args.transport, "model": state["model"], "command": state["command"],
              "request": state.get("request", {}), "images": [str(path) for path in images],
              "image_metadata": collect_image_metadata(images), "image_count": len(images),
              "status": "completed", "async_mode": args.transport != "seedream-ark",
              **state.get("canvas", {}), "remote_task_id": state.get("remote_task_id"),
              "remote_status": "completed", "remote_poll_count": state.get("remote_poll_count", 0),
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
    root = Path(args.output_dir)
    matches = []
    for candidate in root.rglob("remote-task.json") if root.exists() else []:
        state = json.loads(candidate.read_text(encoding="utf-8"))
        if state.get("transport") == args.transport and args.remote_task_id in {state.get("remote_task_id"), state.get("recovery_id")}:
            matches.append((candidate.stat().st_mtime, candidate, state))
    if matches:
        _, path, state = max(matches, key=lambda item: item[0])
        if state["base_url"] != endpoint(args.base_url, args.transport, "") or state["credential_fingerprint"] != hashlib.sha256(key.encode()).hexdigest():
            raise ValueError("Seedream recovery requires the original service URL and submission API key.")
        return path, state
    if args.transport == "seedream-ark":
        raise ValueError("Ark has no remote task query contract; a matching local recovery_id checkpoint is required.")
    # Explicit remote retrieval is GET-only even when no local checkpoint survives.
    return None, {"model": args.model, "command": "edit", "request": {}, "remote_task_id": args.remote_task_id,
                  "canvas": {"requested_size": None, "requested_resolution": None, "warnings": []}}


@with_request_budget
def run(args):
    recovering = args.command == "recover"
    payload, canvas, capability = (None, {}, None) if recovering else build_payload(args)
    endpoint(args.base_url, args.transport, "")
    if args.dry_run:
        if recovering:
            model_capability(args.model, args.model_family, args.transport)
        return {"dry_run": True, "transport": args.transport, "model": args.model,
                "command": args.command, "method": "GET" if recovering else "POST",
                "endpoint": endpoint(args.base_url, args.transport, "/tasks/" + urllib.parse.quote(args.remote_task_id or "", safe="")) if recovering else endpoint(args.base_url, args.transport, "/images/generations"),
                "request": safe_request(payload) if payload else None, **{k: v for k, v in canvas.items() if k != "payload"},
                "generation_resubmitted": False, "async_mode": args.transport != "seedream-ark"}
    key = os.environ.get(args.api_key_env, "").strip()
    if not key:
        raise ValueError("Missing Seedream provider API key.")
    checkpoint, state = recovery_state(args, key) if recovering else (None, {
        "model": args.model, "model_family": capability["canonical_model"], "command": args.command,
        "request": safe_request(payload), "canvas": canvas,
        "max_images": (args.max_images or capability.get("default_decomposition_images", 17)) if args.command == "decompose" else 1})
    if checkpoint is None:
        root = Path(args.output_dir) / ("seedream-" + uuid.uuid4().hex)
        root.mkdir(parents=True, exist_ok=False)
        checkpoint = root / "remote-task.json"
        state.update(transport=args.transport, recovery_id=root.name, base_url=endpoint(args.base_url, args.transport, ""),
                     credential_fingerprint=hashlib.sha256(key.encode()).hexdigest())
    state.pop("error", None)
    write_checkpoint(checkpoint, state, "querying" if recovering else "submitting")
    try:
        if recovering and state.get("result_rows"):
            return finish(args, None, checkpoint, state)
        if recovering:
            if args.transport == "seedream-ark" or not state.get("remote_task_id"):
                raise ValueError("This checkpoint has no recoverable remote task or result URL. Do not resubmit automatically.")
            url = endpoint(args.base_url, args.transport, "/tasks/" + urllib.parse.quote(state["remote_task_id"], safe=""))
            response = http_json(url, key)
        else:
            response = http_json(endpoint(args.base_url, args.transport, "/images/generations"), key, payload)
        response = await_result(response, args, key, checkpoint, state)
        return finish(args, response, checkpoint, state)
    except Exception as error:
        previous = state["stage"]
        stage = ("submission_failed" if previous == "submitting" and getattr(error, "submission_rejected", False) else
                 "submission_uncertain" if previous == "submitting" else
                 "download_failed" if previous == "downloading" else "query_failed")
        detail = str(error).replace(key, "[redacted]")
        detail = re.sub(r"data:image/[^\s\"']+", "[image data redacted]", detail)
        write_checkpoint(checkpoint, state, stage, error=detail)
        raise TransportFailure(detail, checkpoint, state) from error


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["generate", "edit", "decompose", "recover"])
    parser.add_argument("--transport", choices=TRANSPORTS, required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--model-family")
    parser.add_argument("--api-key-env", default="FMAGE_ACTIVE_API_KEY")
    parser.add_argument("--prompt")
    parser.add_argument("--prompt-file")
    parser.add_argument("--image", action="append")
    parser.add_argument("--primary-image-index", type=int, default=0)
    parser.add_argument("--size")
    parser.add_argument("--aspect")
    parser.add_argument("--resolution")
    parser.add_argument("--output-format", default="png")
    parser.add_argument("--background", choices=["opaque", "transparent", "auto"], default="opaque")
    parser.add_argument("--response-format", choices=["url", "b64_json"], default="url")
    parser.add_argument("--max-images", type=int)
    parser.add_argument("--text-recognition", action="store_true")
    parser.add_argument("--flatten-markup")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--remote-task-id")
    parser.add_argument("--timeout", type=timeout_seconds)
    parser.add_argument("--dry-run", action="store_true")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "recover" and not args.remote_task_id:
            raise ValueError("Recovery requires the full existing task ID or local recovery_id.")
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
