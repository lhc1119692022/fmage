from __future__ import annotations

import base64
import codecs
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import struct
import socket
import time
from typing import Any
import urllib.request


DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024
STATUS_QUERY_TIMEOUT_SECONDS = 30
_REQUEST_DEADLINE: ContextVar[float | None] = ContextVar("fmage_request_deadline", default=None)


def timeout_seconds(value: int | None = None) -> int | None:
    if value is None:
        return None
    result = int(value)
    if isinstance(value, bool) or result <= 0:
        raise ValueError("timeout must be a positive integer")
    return result


@contextmanager
def request_budget(seconds: float | None):
    """Share explicit deadlines; omitted budgets preserve the runtime default."""
    if seconds is None:
        yield
        return
    deadline = time.monotonic() + seconds
    existing = _REQUEST_DEADLINE.get()
    token = _REQUEST_DEADLINE.set(min(existing, deadline) if existing is not None else deadline)
    try:
        request_timeout()
        yield
    finally:
        _REQUEST_DEADLINE.reset(token)


def request_timeout(value: float | None = None) -> float | None:
    timeout = value
    deadline = _REQUEST_DEADLINE.get()
    if deadline is None:
        return timeout
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Fmage request time budget exhausted.")
    return remaining if value is None else min(timeout, remaining)


def bounded_deadline(deadline: float) -> float:
    existing = _REQUEST_DEADLINE.get()
    return min(deadline, existing) if existing is not None else deadline


def with_request_budget(call):
    @wraps(call)
    def run(args, *positional, **keywords):
        budgets = [v for v in (args.timeout, getattr(args, "pending_total_timeout", None)) if v]
        budget = min(budgets) if budgets else None
        with request_budget(budget):
            return call(args, *positional, **keywords)
    return run


def response_chunks(response):
    """Read incrementally so a slowly streamed body cannot reset the task's deadline."""
    read = getattr(response, "read1", response.read)
    while True:
        remaining = request_timeout()
        # urllib owns the socket through a buffered file; HTTPError adds an fp wrapper.
        stream = getattr(response, "fp", None)
        if getattr(stream, "fp", None) is not None:
            stream = stream.fp
        sock = getattr(getattr(stream, "raw", None), "_sock", None)
        if isinstance(sock, socket.socket) and _REQUEST_DEADLINE.get() is not None:
            sock.settimeout(remaining)
        chunk = read(DOWNLOAD_CHUNK_BYTES)
        request_timeout()
        if not chunk:
            return
        yield chunk


def read_response_bytes(response) -> bytes:
    return b"".join(response_chunks(response))


SSE_ACCEPT_HEADER = "text/event-stream, application/json"
_SSE_HEARTBEAT_NAMES = {"ping", "heartbeat", "keepalive", "keep-alive"}
_SSE_PLAIN_HEARTBEAT_VALUES = {"ping", "pong", "heartbeat", "keepalive", "keep-alive", "ok"}
_SSE_PENDING_STATUSES = {"processing", "pending", "queued", "running"}
_SSE_IMAGE_ITEM_KEYS = ("b64_json", "url", "revised_prompt", "output_format", "mimeType", "mime_type")
_SSE_META_KEYS = ("created", "size", "quality", "background", "output_format", "usage", "id", "model")


def response_content_type(response) -> str:
    headers = getattr(response, "headers", None)
    if headers is None:
        return ""
    if isinstance(headers, dict):
        for key, value in headers.items():
            if str(key).lower() == "content-type":
                return str(value or "").split(";", 1)[0].strip().lower()
        return ""
    getter = getattr(headers, "get", None)
    raw = getter("Content-Type") if callable(getter) else None
    return str(raw or "").split(";", 1)[0].strip().lower()


def _extract_sse_lines(text: str, final: bool) -> tuple[list[str], str]:
    lines: list[str] = []
    start = 0
    length = len(text)
    index = 0
    while index < length:
        ch = text[index]
        if ch == "\n":
            lines.append(text[start:index])
            index += 1
            start = index
        elif ch == "\r":
            if index + 1 < length:
                lines.append(text[start:index])
                index += 2 if text[index + 1] == "\n" else 1
                start = index
            elif final:
                lines.append(text[start:index])
                index += 1
                start = index
            else:
                break
        else:
            index += 1
    remainder = text[start:]
    if final and remainder:
        lines.append(remainder)
        remainder = ""
    return lines, remainder


def iter_sse_events(chunks):
    """Parse standard SSE frames incrementally from a stream of byte chunks."""
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    buffer = ""
    stripped_bom = False
    event_name: str | None = None
    data_lines: list[str] = []

    def process_line(line: str):
        nonlocal event_name, data_lines
        if line == "":
            if data_lines:
                event = (event_name, "\n".join(data_lines))
                event_name = None
                data_lines = []
                return event
            event_name = None
            return None
        if line.startswith(":"):
            return None
        if ":" in line:
            field, value = line.split(":", 1)
            if value.startswith(" "):
                value = value[1:]
        else:
            field, value = line, ""
        if field == "event":
            event_name = value
        elif field == "data":
            data_lines.append(value)
        return None

    for chunk in chunks:
        if not chunk:
            continue
        decoded = decoder.decode(chunk, final=False)
        if not stripped_bom and decoded:
            if decoded.startswith("\ufeff"):
                decoded = decoded[1:]
            stripped_bom = True
        buffer += decoded
        lines, buffer = _extract_sse_lines(buffer, final=False)
        for line in lines:
            event = process_line(line)
            if event is not None:
                yield event

    tail = decoder.decode(b"", final=True)
    if not stripped_bom and tail.startswith("\ufeff"):
        tail = tail[1:]
    buffer += tail
    lines, _ = _extract_sse_lines(buffer, final=True)
    for line in lines:
        event = process_line(line)
        if event is not None:
            yield event
    if data_lines:
        yield (event_name, "\n".join(data_lines))


def _looks_like_sse(text: str) -> bool:
    cleaned = text.lstrip("\ufeff \t\r\n")
    if not cleaned:
        return False
    first_line = cleaned.splitlines()[0]
    return first_line.startswith((":", "data:", "event:", "id:", "retry:"))


def _format_stream_error(payload: Any, fallback: str = "") -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            code = error.get("code")
            if code is None:
                code = error.get("status")
            message = str(error.get("message") or "").strip()
            error_type = str(error.get("type") or "").strip()
            detail = message or error_type or json.dumps(error, ensure_ascii=False)[:500]
            if isinstance(code, int) and 400 <= code <= 599:
                return f"HTTP {code}: {detail}"
            if code is not None and str(code).strip() and str(code).strip() not in detail:
                return f"{code}: {detail}"
            return detail
        if isinstance(error, str) and error.strip():
            return error.strip()
        message = payload.get("message")
        if isinstance(message, str) and message.strip():
            return message.strip()
    cleaned = fallback.strip()
    return cleaned[:500] if cleaned else "stream reported an error"


def _peek_response_format(response) -> tuple[bool, Any]:
    """Peek leading chunks of a text/event-stream response to detect mislabeled raw JSON."""
    iterator = iter(response_chunks(response))
    buffered: list[bytes] = []
    for chunk in iterator:
        buffered.append(chunk)
        stripped = b"".join(buffered).lstrip(b"\xef\xbb\xbf \t\r\n")
        if stripped:
            if stripped[:1] in {b"{", b"["}:
                return True, b"".join(buffered) + b"".join(iterator)
            def chain():
                yield from buffered
                yield from iterator
            return False, chain()
    return False, iter(buffered)


def _merge_openai_meta(target: dict[str, Any], payload: dict[str, Any]) -> None:
    if "created" not in target and payload.get("created_at") is not None:
        target["created"] = payload["created_at"]
    for key in _SSE_META_KEYS:
        if payload.get(key) is not None:
            target[key] = payload[key]


def parse_openai_sse_events(events) -> dict[str, Any]:
    """Assemble OpenAI-compatible image SSE events into a standard response dict."""
    completed_items: list[dict[str, Any]] = []
    merged_meta: dict[str, Any] = {}
    last_pending: dict[str, Any] | None = None

    for event_name, raw_data in events:
        data_text = raw_data.strip()
        if not data_text or data_text == "[DONE]":
            continue
        event_key = (event_name or "").strip().lower()
        if event_key in _SSE_HEARTBEAT_NAMES:
            continue
        try:
            payload = json.loads(data_text)
        except json.JSONDecodeError as error:
            if event_key == "error":
                raise RuntimeError(f"API stream error: {data_text[:500]}") from error
            if data_text.lower() in _SSE_PLAIN_HEARTBEAT_VALUES:
                continue
            raise RuntimeError(
                f"API stream contained invalid JSON. First bytes: {data_text[:200]!r}"
            ) from error

        if not isinstance(payload, dict):
            continue

        payload_type = str(payload.get("type") or "").strip().lower()
        if (
            event_key == "error"
            or payload_type == "error"
            or payload_type.endswith(".failed")
            or payload.get("error")
        ):
            raise RuntimeError(f"API stream error: {_format_stream_error(payload, data_text)}")

        if payload_type in _SSE_HEARTBEAT_NAMES:
            continue
        if "partial_image" in event_key or "partial_image" in payload_type:
            continue

        data_list = payload.get("data")
        if isinstance(data_list, list):
            image_rows = [
                row
                for row in data_list
                if isinstance(row, dict) and (row.get("b64_json") or row.get("url"))
            ]
            if image_rows:
                completed_items.extend(image_rows)
                for key, value in payload.items():
                    if key != "data" and value is not None:
                        merged_meta[key] = value
                continue

        if payload.get("b64_json") or payload.get("url"):
            item = {key: payload[key] for key in _SSE_IMAGE_ITEM_KEYS if payload.get(key) is not None}
            completed_items.append(item)
            _merge_openai_meta(merged_meta, payload)
            continue

        _merge_openai_meta(merged_meta, payload)
        status = str(payload.get("status") or "").strip().lower()
        if status in _SSE_PENDING_STATUSES and (payload.get("task_id") or payload.get("id")):
            last_pending = payload

    if completed_items:
        return {**merged_meta, "data": completed_items}
    if last_pending is not None:
        return last_pending
    raise RuntimeError("API stream ended without a completed image response.")


def read_openai_image_response(response) -> dict[str, Any]:
    """Read an OpenAI-compatible image HTTP response, supporting both JSON and SSE."""
    if response_content_type(response) == "text/event-stream":
        is_json, stream_or_bytes = _peek_response_format(response)
        if not is_json:
            return parse_openai_sse_events(iter_sse_events(stream_or_bytes))
        payload = stream_or_bytes
    else:
        payload = read_response_bytes(response)

    text = payload.decode("utf-8", errors="replace")
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as error:
        if _looks_like_sse(text):
            return parse_openai_sse_events(iter_sse_events([payload]))
        raise RuntimeError(f"API did not return JSON. First bytes: {payload[:200]!r}") from error

    if not isinstance(parsed, dict):
        raise RuntimeError(f"API did not return a JSON object. First bytes: {payload[:200]!r}")
    return parsed


def merge_gemini_response_chunks(chunks: list[dict[str, Any]]) -> dict[str, Any]:
    """Merge streamed Gemini GenerateContentResponse chunks into one standard dict."""
    candidates_by_key: dict[int, dict[str, Any]] = {}
    candidate_order: list[int] = []
    merged: dict[str, Any] = {}
    saw_candidates = False

    for chunk in chunks:
        if not isinstance(chunk, dict):
            continue
        if chunk.get("error"):
            raise RuntimeError(f"API stream error: {_format_stream_error(chunk)}")
        for key, value in chunk.items():
            if key != "candidates" and value is not None:
                merged[key] = value
        candidates = chunk.get("candidates")
        if not isinstance(candidates, list):
            continue
        saw_candidates = True
        for position, candidate in enumerate(candidates):
            if not isinstance(candidate, dict):
                continue
            raw_index = candidate.get("index")
            key = raw_index if isinstance(raw_index, int) else position
            target = candidates_by_key.get(key)
            if target is None:
                target = {"index": key}
                candidates_by_key[key] = target
                candidate_order.append(key)
            for field, value in candidate.items():
                if field == "content" or value is None:
                    continue
                target[field] = value
            content = candidate.get("content")
            if isinstance(content, dict):
                target_content = target.setdefault("content", {"parts": []})
                if content.get("role") and not target_content.get("role"):
                    target_content["role"] = content["role"]
                parts = content.get("parts")
                if isinstance(parts, list):
                    target_content.setdefault("parts", []).extend(parts)

    if not saw_candidates:
        raise RuntimeError("API stream ended without a completed Gemini response.")
    merged["candidates"] = [candidates_by_key[key] for key in candidate_order]
    return merged


def parse_gemini_sse_events(events) -> dict[str, Any]:
    """Assemble Gemini streamGenerateContent SSE events into one GenerateContentResponse."""
    chunks: list[dict[str, Any]] = []
    for event_name, raw_data in events:
        data_text = raw_data.strip()
        if not data_text or data_text == "[DONE]":
            continue
        event_key = (event_name or "").strip().lower()
        if event_key in _SSE_HEARTBEAT_NAMES:
            continue
        try:
            payload = json.loads(data_text)
        except json.JSONDecodeError as error:
            if event_key == "error":
                raise RuntimeError(f"API stream error: {data_text[:500]}") from error
            if data_text.lower() in _SSE_PLAIN_HEARTBEAT_VALUES:
                continue
            raise RuntimeError(
                f"API stream contained invalid JSON. First bytes: {data_text[:200]!r}"
            ) from error

        if isinstance(payload, list):
            chunks.extend(item for item in payload if isinstance(item, dict))
            continue
        if not isinstance(payload, dict):
            continue
        payload_type = str(payload.get("type") or "").strip().lower()
        if event_key == "error" or payload_type == "error" or payload.get("error"):
            raise RuntimeError(f"API stream error: {_format_stream_error(payload, data_text)}")
        if payload_type in _SSE_HEARTBEAT_NAMES:
            continue
        chunks.append(payload)

    return merge_gemini_response_chunks(chunks)


def read_gemini_response(response) -> dict[str, Any]:
    """Read a Gemini generateContent / streamGenerateContent HTTP response (JSON or SSE)."""
    if response_content_type(response) == "text/event-stream":
        is_json, stream_or_bytes = _peek_response_format(response)
        if not is_json:
            return parse_gemini_sse_events(iter_sse_events(stream_or_bytes))
        payload = stream_or_bytes
    else:
        payload = read_response_bytes(response)

    text = payload.decode("utf-8", errors="replace")
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as error:
        if _looks_like_sse(text):
            return parse_gemini_sse_events(iter_sse_events([payload]))
        raise RuntimeError(f"API did not return JSON. First bytes: {payload[:200]!r}") from error

    if isinstance(parsed, dict):
        return parsed
    if isinstance(parsed, list):
        return merge_gemini_response_chunks([item for item in parsed if isinstance(item, dict)])
    raise RuntimeError(f"API did not return a JSON object. First bytes: {payload[:200]!r}")


def primary_reference(references: list[str], index: int = 0) -> str:
    if index < 0 or index >= len(references):
        raise ValueError("primary_image_index is outside the supplied image list.")
    return references[index]


DOWNLOAD_CHUNK_BYTES = 1024 * 1024
ALLOWED_IMAGE_CONTENT_TYPES = {
    "application/octet-stream",
    "binary/octet-stream",
}

_PROVIDER_METADATA_OMIT_KEYS = {
    "authorization",
    "b64_json",
    "base64",
    "binary",
    "bytes",
    "content",
    "cookie",
    "cookies",
    "credential",
    "credentials",
    "headers",
    "image",
    "image_bytes",
    "image_data",
    "image_url",
    "image_urls",
    "images",
    "input_text",
    "prompt",
    "provider_prompt",
    "revised_prompt",
    "secret",
    "secrets",
    "set_cookie",
    "text",
    "token",
    "tokens",
    "url",
    "urls",
}
_PROVIDER_METADATA_SECRET_FRAGMENTS = (
    "api_key",
    "apikey",
    "access_token",
    "auth_token",
    "refresh_token",
    "signature",
    "signed_url",
)
_PROVIDER_METADATA_MAX_DEPTH = 6
_PROVIDER_METADATA_MAX_ITEMS = 50
_PROVIDER_METADATA_MAX_STRING_CHARS = 2048


def max_download_bytes() -> int:
    value = os.environ.get("FMAGE_MAX_DOWNLOAD_BYTES", "").strip()
    if not value:
        return DEFAULT_MAX_DOWNLOAD_BYTES
    try:
        parsed = int(value)
    except ValueError:
        return DEFAULT_MAX_DOWNLOAD_BYTES
    return parsed if parsed > 0 else DEFAULT_MAX_DOWNLOAD_BYTES


def _non_empty_string(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def request_prompt(request: Any) -> str | None:
    if not isinstance(request, dict):
        return None

    direct = _non_empty_string(request.get("prompt"))
    if direct:
        return direct

    messages = request.get("messages")
    if isinstance(messages, list):
        parts: list[str] = []
        for message in messages:
            if not isinstance(message, dict):
                continue
            content = message.get("content")
            if isinstance(content, str):
                text = _non_empty_string(content)
                if text:
                    parts.append(text)
            elif isinstance(content, list):
                for item in content:
                    if not isinstance(item, dict):
                        continue
                    text = _non_empty_string(item.get("text")) or _non_empty_string(
                        item.get("input_text")
                    )
                    if text:
                        parts.append(text)
        if parts:
            return "\n\n".join(parts)

    instances = request.get("instances")
    if isinstance(instances, list):
        parts = [
            prompt
            for item in instances
            if isinstance(item, dict)
            for prompt in [_non_empty_string(item.get("prompt"))]
            if prompt
        ]
        if parts:
            return "\n\n".join(parts)

    contents = request.get("contents")
    if isinstance(contents, list):
        parts = []
        for content in contents:
            if not isinstance(content, dict):
                continue
            content_parts = content.get("parts")
            if not isinstance(content_parts, list):
                continue
            for item in content_parts:
                if not isinstance(item, dict):
                    continue
                text = _non_empty_string(item.get("text"))
                if text:
                    parts.append(text)
        if parts:
            return "\n\n".join(parts)
    return None


def request_metadata_without_prompts(value: Any) -> Any:
    if isinstance(value, dict):
        sanitized: dict[str, Any] = {}
        for key, item in value.items():
            normalized_key = str(key).strip().lower().replace("-", "_")
            if normalized_key in {
                "prompt",
                "provider_prompt",
                "revised_prompt",
                "text",
                "input_text",
            }:
                continue
            cleaned = request_metadata_without_prompts(item)
            if cleaned in ({}, [], None):
                continue
            sanitized[key] = cleaned
        return sanitized
    if isinstance(value, list):
        sanitized_items = [request_metadata_without_prompts(item) for item in value]
        return [item for item in sanitized_items if item not in ({}, [], None)]
    return value


def provider_revised_prompts(response: Any) -> list[str]:
    if not isinstance(response, dict):
        return []
    candidates: list[Any] = [response.get("revised_prompt")]
    data = response.get("data")
    if isinstance(data, list):
        candidates.extend(
            item.get("revised_prompt")
            for item in data
            if isinstance(item, dict)
        )

    prompts: list[str] = []
    for candidate in candidates:
        prompt = _non_empty_string(candidate)
        if prompt and prompt not in prompts:
            prompts.append(prompt)
    return prompts


def build_prompt_provenance(
    submitted_prompt: str | None,
    response: Any = None,
    source_prompt: str | None = None,
) -> dict[str, Any]:
    submitted = _non_empty_string(submitted_prompt)
    source = _non_empty_string(source_prompt)
    provider_prompts = provider_revised_prompts(response)
    rewritten_prompts = [prompt for prompt in provider_prompts if prompt != submitted]

    if not provider_prompts:
        provider_status = "not_returned"
    elif rewritten_prompts:
        provider_status = "rewritten"
    else:
        provider_status = "echoed"

    provenance: dict[str, Any] = {
        "submitted": submitted,
        "changed": bool((source and source != submitted) or rewritten_prompts),
        "provider_prompt_status": provider_status,
    }
    if source and source != submitted:
        provenance["source"] = source
    if rewritten_prompts:
        provenance["provider_revised"] = rewritten_prompts[0]
        if len(rewritten_prompts) > 1:
            provenance["provider_revised_prompts"] = rewritten_prompts
    return {key: value for key, value in provenance.items() if value is not None}


def _sanitize_provider_metadata(value: Any, depth: int = 0) -> Any:
    if depth > _PROVIDER_METADATA_MAX_DEPTH:
        return None
    if isinstance(value, dict):
        sanitized: dict[str, Any] = {}
        for key, item in value.items():
            normalized_key = str(key).strip().lower().replace("-", "_")
            if normalized_key in _PROVIDER_METADATA_OMIT_KEYS or any(
                fragment in normalized_key for fragment in _PROVIDER_METADATA_SECRET_FRAGMENTS
            ):
                continue
            cleaned = _sanitize_provider_metadata(item, depth + 1)
            if cleaned in ({}, [], None):
                continue
            sanitized[key] = cleaned
        return sanitized
    if isinstance(value, list):
        sanitized_items = [
            _sanitize_provider_metadata(item, depth + 1)
            for item in value[:_PROVIDER_METADATA_MAX_ITEMS]
        ]
        return [item for item in sanitized_items if item not in ({}, [], None)]
    if isinstance(value, str):
        if len(value) <= _PROVIDER_METADATA_MAX_STRING_CHARS:
            return value
        return value[:_PROVIDER_METADATA_MAX_STRING_CHARS] + "…[truncated]"
    if isinstance(value, (bool, int, float)) or value is None:
        return value
    return str(value)[:_PROVIDER_METADATA_MAX_STRING_CHARS]


def sanitize_provider_response_metadata(response: Any) -> dict[str, Any]:
    sanitized = _sanitize_provider_metadata(response)
    return sanitized if isinstance(sanitized, dict) else {}


def parse_size(value: str | None) -> tuple[int, int] | None:
    if not value or value.lower() == "auto":
        return None
    import re

    match = re.fullmatch(r"\s*(\d+)\s*[xX*:,]\s*(\d+)\s*", value)
    if not match:
        raise ValueError(f"Invalid size '{value}'. Use WIDTHxHEIGHT or auto.")
    return int(match.group(1)), int(match.group(2))


def png_dimensions(data: bytes) -> tuple[int, int] | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24:
        return struct.unpack(">II", data[16:24])
    return None


def jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    if not data.startswith(b"\xff\xd8"):
        return None
    index = 2
    while index + 9 < len(data):
        if data[index] != 0xFF:
            index += 1
            continue
        marker = data[index + 1]
        index += 2
        if marker in {0xD8, 0xD9}:
            continue
        if index + 2 > len(data):
            return None
        length = int.from_bytes(data[index : index + 2], "big")
        if length < 2 or index + length > len(data):
            return None
        if 0xC0 <= marker <= 0xC3 or 0xC5 <= marker <= 0xC7 or 0xC9 <= marker <= 0xCB or 0xCD <= marker <= 0xCF:
            height = int.from_bytes(data[index + 3 : index + 5], "big")
            width = int.from_bytes(data[index + 5 : index + 7], "big")
            return width, height
        index += length
    return None


def webp_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 30 or not data.startswith(b"RIFF") or data[8:12] != b"WEBP":
        return None
    chunk = data[12:16]
    if chunk == b"VP8X" and len(data) >= 30:
        width = 1 + int.from_bytes(data[24:27], "little")
        height = 1 + int.from_bytes(data[27:30], "little")
        return width, height
    if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        width = int.from_bytes(data[26:28], "little") & 0x3FFF
        height = int.from_bytes(data[28:30], "little") & 0x3FFF
        return width, height
    if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
        b0, b1, b2, b3 = data[21], data[22], data[23], data[24]
        width = 1 + (((b1 & 0x3F) << 8) | b0)
        height = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6))
        return width, height
    return None


# SVG (vector) and GIF (animated) results skip local size and dimension checks.
UNCHECKED_DIMENSION_SUFFIXES = {".svg", ".gif"}


def image_dimensions(path: Path) -> tuple[int, int] | None:
    data = path.read_bytes()[:512 * 1024]
    return png_dimensions(data) or jpeg_dimensions(data) or webp_dimensions(data)


def sniff_extension(data: bytes, preferred: str = "png") -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8"):
        return "jpg"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if looks_like_svg(data):
        return "svg"
    return preferred if preferred in {"png", "jpg", "jpeg", "webp", "svg", "gif"} else "png"


IMAGE_MIME_TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp", "gif": "image/gif"}


def sniffed_image_type(data: bytes) -> tuple[str, str] | None:
    """(extension, MIME type) read from a raster image's signature, or None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        extension = "png"
    elif data.startswith(b"\xff\xd8"):
        extension = "jpg"
    elif data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        extension = "webp"
    elif data.startswith((b"GIF87a", b"GIF89a")):
        extension = "gif"
    else:
        return None
    return extension, IMAGE_MIME_TYPES[extension]


def upload_name_and_type(path: Path, data: bytes) -> tuple[str, str]:
    """
    Filename and Content-Type for one uploaded image.

    The bytes decide, not the name: chat hosts hand over attachments as
    content-addressed files with no extension, and providers reject an upload
    labeled application/octet-stream. A filename whose suffix disagrees with
    the bytes is given the right one, because some gateways read it instead.
    """
    sniffed = sniffed_image_type(data)
    if sniffed is None:
        return path.name, mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    extension, mime_type = sniffed
    suffix = path.suffix.lower().lstrip(".")
    if suffix == extension or (extension == "jpg" and suffix == "jpeg"):
        return path.name, mime_type
    base = path.stem if suffix in {"png", "jpg", "jpeg", "webp", "gif"} else path.name
    return f"{base}.{extension}", mime_type


def looks_like_svg(data: bytes) -> bool:
    head = data[:4096].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    if head.startswith(b"<svg"):
        return True
    return head.startswith((b"<?xml", b"<!doctype svg", b"<!--")) and b"<svg" in head


def decode_b64_image(value: str) -> bytes:
    if "," in value and value.strip().lower().startswith("data:"):
        value = value.split(",", 1)[1]
    return base64.b64decode(value)


def validate_content_type(content_type: str | None) -> None:
    if not content_type:
        return
    media_type = content_type.split(";", 1)[0].strip().lower()
    if media_type.startswith("image/") or media_type in ALLOWED_IMAGE_CONTENT_TYPES:
        return
    raise RuntimeError(f"Image download returned unexpected Content-Type: {content_type}")


def download_image(url: str, timeout: int, user_agent: str | None = None) -> bytes:
    headers = {"User-Agent": user_agent} if user_agent else {}
    request = urllib.request.Request(url, method="GET", headers=headers)
    limit = max_download_bytes()
    with urllib.request.urlopen(request, timeout=request_timeout(timeout)) as response:
        validate_content_type(response.headers.get("Content-Type"))
        content_length = response.headers.get("Content-Length")
        if content_length and int(content_length) > limit:
            raise RuntimeError(f"Image download is larger than {limit} bytes.")

        chunks: list[bytes] = []
        total = 0
        for chunk in response_chunks(response):
            total += len(chunk)
            if total > limit:
                raise RuntimeError(f"Image download exceeded {limit} bytes.")
            chunks.append(chunk)
    return b"".join(chunks)


def save_response_images_from_data(
    response: dict[str, Any],
    run_dir: Path,
    timeout: int,
    preferred_format: str = "png",
    base64_keys: tuple[str, ...] = ("b64_json",),
    user_agent: str | None = None,
) -> list[Path]:
    data = response.get("data")
    if not isinstance(data, list):
        raise RuntimeError(f"API response does not contain a data list: {json.dumps(response)[:1000]}")

    saved: list[Path] = []
    seen_digests: set[str] = set()
    for index, item in enumerate(data, start=1):
        if not isinstance(item, dict):
            continue

        image_bytes: bytes | None = None
        for key in base64_keys:
            if item.get(key):
                image_bytes = decode_b64_image(str(item[key]))
                break
        if image_bytes is None and item.get("url"):
            image_bytes = download_image(str(item["url"]), timeout, user_agent=user_agent)

        if not image_bytes:
            continue

        if len(data) > 1:
            digest = hashlib.sha256(image_bytes).hexdigest()
            if digest in seen_digests:
                continue
            seen_digests.add(digest)

        ext = sniff_extension(image_bytes, preferred_format)
        direct_output_dir = os.environ.get("FMAGE_DIRECT_OUTPUT_DIR", "").strip()
        if direct_output_dir:
            output_dir = Path(direct_output_dir)
            output_dir.mkdir(parents=True, exist_ok=True)
            timestamp = os.environ.get("FMAGE_OUTPUT_TIMESTAMP", "").strip() or time.strftime(
                "%Y%m%d-%H%M%S"
            )
            try:
                first_sequence = max(1, int(os.environ.get("FMAGE_OUTPUT_SEQUENCE", "1")))
            except ValueError:
                first_sequence = 1
            sequence = first_sequence + index - 1
            base_name = f"{timestamp}-{sequence:03d}"
            path = output_dir / f"{base_name}.{ext}"
            attempt = 0
            while path.exists():
                attempt += 1
                path = output_dir / f"{base_name}-{attempt}.{ext}"
        else:
            path = run_dir / f"image_{index}.{ext}"
        path.write_bytes(image_bytes)
        saved.append(path)

    if not saved:
        raise RuntimeError(f"No images found in API response: {json.dumps(response)[:1000]}")
    return saved


def collect_image_metadata(images: list[Path]) -> list[dict[str, Any]]:
    metadata: list[dict[str, Any]] = []
    for path in images:
        item: dict[str, Any] = {"path": str(path.resolve())}
        if path.suffix.lower() in UNCHECKED_DIMENSION_SUFFIXES:
            item["format"] = path.suffix.lower().lstrip(".")
            metadata.append(item)
            continue
        dimensions = image_dimensions(path)
        if dimensions:
            width, height = dimensions
            item.update(
                {
                    "width": width,
                    "height": height,
                    "aspect_ratio": round(width / height, 6),
                }
            )
        metadata.append(item)
    return metadata


def output_size_warnings(requested_size: str | None, image_metadata: list[dict[str, Any]]) -> list[str]:
    try:
        requested_dimensions = parse_size(requested_size)
    except ValueError:
        return []
    if not requested_dimensions:
        return []

    requested_width, requested_height = requested_dimensions
    warnings: list[str] = []
    for index, item in enumerate(image_metadata, start=1):
        image_name = Path(str(item.get("path") or f"image_{index}")).name
        if Path(image_name).suffix.lower() in UNCHECKED_DIMENSION_SUFFIXES:
            continue
        width = item.get("width")
        height = item.get("height")
        if not isinstance(width, int) or not isinstance(height, int):
            warnings.append(
                f"Could not determine actual dimensions for {image_name}; saved as-is with no local upscale or resize."
            )
            continue
        if width == requested_width and height == requested_height:
            continue
        relation = "smaller than" if width < requested_width or height < requested_height else "different from"
        warnings.append(
            f"Provider returned {image_name} at {width}x{height}, {relation} requested "
            f"{requested_width}x{requested_height}; saved as-is with no local upscale or resize."
        )
    return warnings


def write_latest_state(root: Path, manifest_path: Path, images: list[Path], updated_at: str) -> None:
    latest_path = root / "latest.json"
    latest_path.write_text(
        json.dumps(
            {
                "manifest": str(manifest_path.resolve()),
                "images": [str(path.resolve()) for path in images],
                "updated_at": updated_at,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
