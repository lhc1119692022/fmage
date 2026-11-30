from __future__ import annotations

import base64
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

from PIL import Image


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = PLUGIN_ROOT / "scripts"
SERVER_PATH = PLUGIN_ROOT / "mcp" / "server.mjs"
sys.path.insert(0, str(SCRIPTS_DIR))

import gemini_generate_content_transport as gemini
import openai_images_transport as openai
import seedream_images_transport as seedream
import transport_common as common


def make_png_bytes(size: tuple[int, int] = (4, 4), color: tuple[int, int, int] = (20, 120, 220)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


PNG_BYTES = make_png_bytes()
PNG_B64 = base64.b64encode(PNG_BYTES).decode("ascii")
PNG_BYTES_2 = make_png_bytes((4, 4), (220, 40, 60))
PNG_B64_2 = base64.b64encode(PNG_BYTES_2).decode("ascii")


class FakeResponse(io.BytesIO):
    def __init__(self, body: bytes, content_type: str | None = None):
        super().__init__(body)
        self.headers = {} if content_type is None else {"Content-Type": content_type}


class ChunkedFakeResponse:
    def __init__(self, chunks: list[bytes], content_type: str = "text/event-stream"):
        self._chunks = list(chunks)
        self.headers = {"Content-Type": content_type}

    def read1(self, _size: int = -1) -> bytes:
        return self._chunks.pop(0) if self._chunks else b""

    def read(self, size: int = -1) -> bytes:
        return self.read1(size)

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def call_mcp(config: dict[str, object], tool_name: str, tool_arguments: dict[str, object]) -> dict[str, object]:
    with tempfile.TemporaryDirectory() as temp_dir:
        config_path = Path(temp_dir) / "providers.json"
        config_path.write_text(json.dumps(config), encoding="utf-8")
        request = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": tool_arguments},
        }
        completed = subprocess.run(
            ["node", str(SERVER_PATH)],
            input=json.dumps(request) + "\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            env={
                **os.environ,
                "FMAGE_CONFIG": str(config_path),
                "FMAGE_PYTHON": sys.executable,
                "PYTHONDONTWRITEBYTECODE": "1",
            },
            timeout=20,
            check=False,
        )
    if completed.returncode != 0:
        raise AssertionError(completed.stderr or completed.stdout)
    return json.loads(completed.stdout.splitlines()[0])


class SseParserTests(unittest.TestCase):
    def test_iter_sse_events_handles_chunk_boundaries_bom_crlf_and_comments(self) -> None:
        # Split UTF-8 BOM, multi-byte UTF-8 text, and CRLF across chunks; omit trailing blank line on EOF.
        text = "\ufeff: keep-alive\r\nevent: image_generation.completed\r\ndata: {\"note\":\"你好\"}\r\n\r\ndata: line1\ndata: line2"
        raw = text.encode("utf-8")
        # Slice into small chunks that intentionally split \r\n and multi-byte UTF-8 sequences.
        chunks = [raw[i : i + 3] for i in range(0, len(raw), 3)]
        events = list(common.iter_sse_events(chunks))
        self.assertEqual(
            events,
            [
                ("image_generation.completed", '{"note":"你好"}'),
                (None, "line1\nline2"),
            ],
        )

    def test_openai_sse_official_events_skip_partial_and_collect_multiple_completed(self) -> None:
        stream = ChunkedFakeResponse(
            [
                b": heartbeat\n\n",
                b"event: ping\ndata: {}\n\n",
                (
                    b"event: image_generation.partial_image\n"
                    b'data: {"type":"image_generation.partial_image","b64_json":"AAAA","partial_image_index":0}\n\n'
                ),
                (
                    b"event: image_generation.completed\n"
                    + f'data: {{"type":"image_generation.completed","b64_json":"{PNG_B64}","created_at":1700000001,"size":"1024x1024","quality":"high","output_format":"png"}}\n\n'.encode("utf-8")
                ),
                (
                    b"event: image_generation.completed\n"
                    + f'data: {{"type":"image_generation.completed","b64_json":"{PNG_B64_2}","usage":{{"total_tokens":42}}}}\n\n'.encode("utf-8")
                ),
                b"data: [DONE]\n\n",
            ],
            content_type="text/event-stream; charset=utf-8",
        )
        result = common.read_openai_image_response(stream)
        self.assertEqual(result["created"], 1700000001)
        self.assertEqual(result["size"], "1024x1024")
        self.assertEqual(result["usage"], {"total_tokens": 42})
        self.assertEqual([item["b64_json"] for item in result["data"]], [PNG_B64, PNG_B64_2])

    def test_openai_sse_relay_wrapped_data_and_ark_partial_succeeded(self) -> None:
        relay_stream = FakeResponse(
            (
                ": ping\n\n"
                'data: {"type":"heartbeat"}\n\n'
                f'data: {{"created":1700000002,"data":[{{"b64_json":"{PNG_B64}"}}]}}\n\n'
                "data: [DONE]\n\n"
            ).encode("utf-8"),
            content_type="text/event-stream",
        )
        relay_result = common.read_openai_image_response(relay_stream)
        self.assertEqual(relay_result["created"], 1700000002)
        self.assertEqual(relay_result["data"], [{"b64_json": PNG_B64}])

        ark_stream = FakeResponse(
            (
                "event: image_generation.partial_succeeded\n"
                'data: {"type":"image_generation.partial_succeeded","url":"https://example.invalid/1.png","size":"2048x2048"}\n\n'
                "event: image_generation.completed\n"
                'data: {"type":"image_generation.completed","usage":{"generated_images":1}}\n\n'
            ).encode("utf-8"),
            content_type="text/event-stream",
        )
        ark_result = common.read_openai_image_response(ark_stream)
        self.assertEqual(ark_result["data"], [{"url": "https://example.invalid/1.png"}])
        self.assertEqual(ark_result["usage"], {"generated_images": 1})

    def test_openai_sse_fallbacks_for_mislabeled_headers_and_whitespace_keepalive(self) -> None:
        # 1. Server labels text/event-stream but sends plain JSON anyway.
        mislabeled_json = ChunkedFakeResponse(
            [b"   \n", f'{{"data":[{{"b64_json":"{PNG_B64}"}}]}}'.encode("utf-8")],
            content_type="text/event-stream",
        )
        self.assertEqual(common.read_openai_image_response(mislabeled_json)["data"][0]["b64_json"], PNG_B64)

        # 2. Server labels text/plain but sends SSE frames.
        mislabeled_sse = FakeResponse(
            f": keep-alive\n\ndata: {{\"data\":[{{\"b64_json\":\"{PNG_B64}\"}}]}}\n\n".encode("utf-8"),
            content_type="text/plain",
        )
        self.assertEqual(common.read_openai_image_response(mislabeled_sse)["data"][0]["b64_json"], PNG_B64)

        # 3. Server uses chunked JSON with whitespace keepalive.
        padded_json = ChunkedFakeResponse(
            [b"   ", b"\n\t", f'{{"data":[{{"b64_json":"{PNG_B64}"}}]}}'.encode("utf-8")],
            content_type="application/json",
        )
        self.assertEqual(common.read_openai_image_response(padded_json)["data"][0]["b64_json"], PNG_B64)

    def test_openai_sse_error_and_truncated_stream_raise(self) -> None:
        error_stream = FakeResponse(
            b'event: error\ndata: {"type":"error","error":{"code":503,"message":"upstream busy"}}\n\n',
            content_type="text/event-stream",
        )
        with self.assertRaisesRegex(RuntimeError, r"HTTP 503: upstream busy"):
            common.read_openai_image_response(error_stream)

        heartbeat_only = FakeResponse(
            b": ping\n\nevent: ping\ndata: ok\n\ndata: [DONE]\n\n",
            content_type="text/event-stream",
        )
        with self.assertRaisesRegex(RuntimeError, r"without a completed image response"):
            common.read_openai_image_response(heartbeat_only)

    def test_gemini_sse_merges_chunks_ignores_heartbeats_and_supports_json_array_fallback(self) -> None:
        stream = ChunkedFakeResponse(
            [
                b": keep-alive\n\n",
                b'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"generating..."}]}}]}\n\n',
                (
                    b'data: {"candidates":[{"index":0,"content":{"role":"model","parts":['
                    + f'{{"inlineData":{{"mimeType":"image/png","data":"{PNG_B64}"}}}}' .encode("utf-8")
                    + b']},"finishReason":"STOP"}],"usageMetadata":{"totalTokenCount":123}}\n\n'
                ),
            ],
            content_type="text/event-stream",
        )
        merged = common.read_gemini_response(stream)
        self.assertEqual(merged["usageMetadata"], {"totalTokenCount": 123})
        self.assertEqual(merged["candidates"][0]["finishReason"], "STOP")
        extracted = gemini.data_response_from_candidates(merged)
        self.assertEqual(extracted["data"][0]["b64_json"], PNG_B64)

        array_fallback = FakeResponse(
            json.dumps(
                [
                    {"candidates": [{"index": 0, "content": {"parts": [{"text": "step 1"}]}}]},
                    {
                        "candidates": [
                            {
                                "index": 0,
                                "content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": PNG_B64}}]},
                            }
                        ]
                    },
                ]
            ).encode("utf-8"),
            content_type="application/json",
        )
        merged_array = common.read_gemini_response(array_fallback)
        self.assertEqual(gemini.data_response_from_candidates(merged_array)["data"][0]["b64_json"], PNG_B64)

        error_stream = FakeResponse(
            b'data: {"error":{"code":429,"message":"quota exceeded","status":"RESOURCE_EXHAUSTED"}}\n\n',
            content_type="text/event-stream",
        )
        with self.assertRaisesRegex(RuntimeError, r"HTTP 429: quota exceeded"):
            common.read_gemini_response(error_stream)


class LiveHttpStreamingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.captured: list[dict[str, object]] = []
        captured = self.captured

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                captured.append(
                    {
                        "path": self.path,
                        "accept": self.headers.get("Accept"),
                        "content_type": self.headers.get("Content-Type"),
                        "body": body,
                    }
                )
                if "streamGenerateContent" in self.path or ":generateContent" in self.path:
                    chunks = [
                        b": heartbeat\n\n",
                        (
                            b'data: {"candidates":[{"index":0,"content":{"role":"model","parts":['
                            + f'{{"inlineData":{{"mimeType":"image/png","data":"{PNG_B64}"}}}}'.encode("utf-8")
                            + b']},"finishReason":"STOP"}]}\n\n'
                        ),
                    ]
                else:
                    chunks = [
                        b": keep-alive\n\n",
                        b'event: image_generation.partial_image\ndata: {"type":"image_generation.partial_image","b64_json":"AAAA"}\n\n',
                        (
                            b"event: image_generation.completed\n"
                            + f'data: {{"type":"image_generation.completed","b64_json":"{PNG_B64}","output_format":"png"}}\n\n'.encode("utf-8")
                        ),
                        b"data: [DONE]\n\n",
                    ]
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for chunk in chunks:
                    self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def test_openai_generate_and_edit_stream_and_unsolicited_sse(self) -> None:
        base_url = f"http://127.0.0.1:{self.port}/v1"
        with tempfile.TemporaryDirectory() as temp_dir, mock.patch.dict(os.environ, {"TEST_KEY": "secret"}):
            root = Path(temp_dir)
            # 1. Explicit --stream generate
            gen_args = openai.build_parser().parse_args(
                [
                    "generate",
                    "--prompt",
                    "a blue square",
                    "--base-url",
                    base_url,
                    "--model",
                    "gpt-image-2.5",
                    "--api-key-env",
                    "TEST_KEY",
                    "--output-dir",
                    str(root / "gen"),
                    "--stream",
                ]
            )
            gen_result = openai.run_generate(gen_args)
            self.assertEqual(Path(gen_result["images"][0]).read_bytes(), PNG_BYTES)
            self.assertEqual(self.captured[-1]["accept"], common.SSE_ACCEPT_HEADER)
            self.assertIs(json.loads(self.captured[-1]["body"].decode("utf-8"))["stream"], True)

            # 2. Explicit --stream edit sends lowercase "true" in multipart form-data
            ref_path = root / "ref.png"
            ref_path.write_bytes(PNG_BYTES)
            edit_args = openai.build_parser().parse_args(
                [
                    "edit",
                    "--prompt",
                    "make it brighter",
                    "--image",
                    str(ref_path),
                    "--base-url",
                    base_url,
                    "--model",
                    "gpt-image-2.5",
                    "--api-key-env",
                    "TEST_KEY",
                    "--output-dir",
                    str(root / "edit"),
                    "--stream",
                ]
            )
            edit_result = openai.run_edit(edit_args)
            self.assertEqual(Path(edit_result["images"][0]).read_bytes(), PNG_BYTES)
            self.assertEqual(self.captured[-1]["accept"], common.SSE_ACCEPT_HEADER)
            self.assertIn(b'name="stream"\r\n\r\ntrue\r\n', self.captured[-1]["body"])

            # 3. Default (no --stream) keeps Accept: application/json, omits stream, yet still parses SSE!
            default_args = openai.build_parser().parse_args(
                [
                    "generate",
                    "--prompt",
                    "a blue square",
                    "--base-url",
                    base_url,
                    "--model",
                    "gpt-image-2.5",
                    "--api-key-env",
                    "TEST_KEY",
                    "--output-dir",
                    str(root / "default"),
                ]
            )
            default_result = openai.run_generate(default_args)
            self.assertEqual(Path(default_result["images"][0]).read_bytes(), PNG_BYTES)
            self.assertEqual(self.captured[-1]["accept"], "application/json")
            self.assertNotIn("stream", json.loads(self.captured[-1]["body"].decode("utf-8")))

    def test_seedream_and_gemini_live_sse_streaming(self) -> None:
        base_url = f"http://127.0.0.1:{self.port}/v1"
        with tempfile.TemporaryDirectory() as temp_dir, mock.patch.dict(os.environ, {"TEST_KEY": "secret"}):
            root = Path(temp_dir)
            sd_args = seedream.build_parser().parse_args(
                [
                    "generate",
                    "--prompt",
                    "a calm sea",
                    "--base-url",
                    base_url,
                    "--model",
                    "doubao-seedream-5-5-260128",
                    "--api-key-env",
                    "TEST_KEY",
                    "--output-dir",
                    str(root / "sd"),
                    "--stream",
                ]
            )
            sd_result = seedream.run_generate(sd_args)
            self.assertEqual(Path(sd_result["images"][0]).read_bytes(), PNG_BYTES)
            self.assertEqual(self.captured[-1]["accept"], common.SSE_ACCEPT_HEADER)
            self.assertIs(json.loads(self.captured[-1]["body"].decode("utf-8"))["stream"], True)

            gem_args = gemini.build_parser().parse_args(
                [
                    "generate",
                    "--prompt",
                    "a calm sea",
                    "--base-url",
                    f"http://127.0.0.1:{self.port}",
                    "--model",
                    "gemini-3.1-flash-image",
                    "--api-key-env",
                    "TEST_KEY",
                    "--output-dir",
                    str(root / "gem"),
                    "--stream",
                ]
            )
            gem_result = gemini.run_request(gem_args, [])
            self.assertEqual(Path(gem_result["images"][0]).read_bytes(), PNG_BYTES)
            self.assertEqual(self.captured[-1]["path"], "/v1beta/models/gemini-3.1-flash-image:streamGenerateContent?alt=sse")
            self.assertEqual(self.captured[-1]["accept"], common.SSE_ACCEPT_HEADER)


class McpStreamRoutingTests(unittest.TestCase):
    def test_mcp_routes_stream_flag_and_enforces_validation(self) -> None:
        config = {
            "providers": {
                "oa_default": {
                    "transport": "openai-images",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2.5",
                    "api_key": "",
                },
                "oa_stream": {
                    "transport": "openai-images",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2.5",
                    "stream": True,
                    "api_key": "",
                },
                "sd_stream": {
                    "transport": "seedream",
                    "base_url": "https://example.invalid/v1",
                    "model": "doubao-seedream-5-5-260128",
                    "stream": True,
                    "api_key": "",
                },
                "gem_stream": {
                    "transport": "gemini-generate-content",
                    "base_url": "https://example.invalid",
                    "model": "gemini-3.1-flash-image",
                    "stream": True,
                    "api_key": "",
                },
                "bad_both": {
                    "transport": "openai-images",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2.5",
                    "async_mode": True,
                    "stream": True,
                    "api_key": "",
                },
                "bad_type": {
                    "transport": "openai-images",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2.5",
                    "stream": "yes",
                    "api_key": "",
                },
                "bad_mj": {
                    "transport": "midjourney",
                    "base_url": "https://example.invalid/v1",
                    "model": "mj-v8.2",
                    "stream": True,
                    "api_key": "",
                },
            },
            "active_providers": [
                "oa_default",
                "oa_stream",
                "sd_stream",
                "gem_stream",
                "bad_both",
                "bad_type",
                "bad_mj",
            ],
        }

        default_dry = call_mcp(config, "generate_image", {"provider": "oa_default", "prompt": "test", "dry_run": True})
        self.assertNotIn("stream", default_dry["result"]["structuredContent"]["request"])
        default_status = call_mcp(config, "get_provider_status", {"provider": "oa_default"})
        self.assertNotIn("stream", default_status["result"]["structuredContent"])

        oa_dry = call_mcp(config, "generate_image", {"provider": "oa_stream", "prompt": "test", "dry_run": True})
        self.assertIs(oa_dry["result"]["structuredContent"]["request"]["stream"], True)
        self.assertIs(oa_dry["result"]["structuredContent"]["stream"], True)
        oa_status = call_mcp(config, "get_provider_status", {"provider": "oa_stream"})
        self.assertIs(oa_status["result"]["structuredContent"]["stream"], True)

        sd_dry = call_mcp(config, "generate_image", {"provider": "sd_stream", "prompt": "test", "dry_run": True})
        self.assertIs(sd_dry["result"]["structuredContent"]["request"]["stream"], True)

        gem_dry = call_mcp(config, "generate_image", {"provider": "gem_stream", "prompt": "test", "dry_run": True})
        self.assertTrue(
            gem_dry["result"]["structuredContent"]["endpoint"].endswith(
                "/v1beta/models/gemini-3.1-flash-image:streamGenerateContent?alt=sse"
            )
        )

        for bad_provider, pattern in (
            ("bad_both", r"cannot enable both async_mode and stream"),
            ("bad_type", r"stream must be a boolean"),
            ("bad_mj", r"midjourney.*does not support stream"),
        ):
            with self.subTest(provider=bad_provider):
                resp = call_mcp(config, "get_provider_status", {"provider": bad_provider})
                self.assertIn("error", resp)
                self.assertRegex(resp["error"]["message"], pattern)


if __name__ == "__main__":
    unittest.main()
