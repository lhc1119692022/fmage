from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = PLUGIN_ROOT / "scripts"
SERVER_PATH = PLUGIN_ROOT / "mcp" / "server.mjs"
sys.path.insert(0, str(SCRIPTS_DIR))

import migrate_local_config as migrate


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


class MultiModelProviderTests(unittest.TestCase):
    def _hub_config(self) -> dict[str, object]:
        return {
            "providers": {
                "hub": {
                    "base_url": "https://hub.example/v1",
                    "api_key": "",
                    "transport": "openai-images",
                    "model": "gpt-image-2.5",
                    "models": [
                        {
                            "model": "gpt-image-2.5",
                            "transport": "openai-images",
                            "enabled": True,
                            "stream": True,
                        },
                        {
                            "model": "gemini-3.1-flash-image",
                            "transport": "gemini-generate-content",
                            "enabled": True,
                            "stream": True,
                            "auth_scheme": "bearer",
                        },
                        {
                            "model": "doubao-seedream-5-5-260128",
                            "transport": "seedream",
                            "enabled": True,
                        },
                        {
                            "model": "mj-v8.2",
                            "transport": "midjourney",
                            "enabled": True,
                        },
                        {
                            "model": "disabled-model",
                            "transport": "openai-images",
                            "enabled": False,
                        },
                    ],
                },
                "backup": {
                    "base_url": "https://backup.example/v1",
                    "api_key": "",
                    "transport": "openai-images",
                    "model": "gpt-image-2.5",
                },
            },
            "active_providers": ["hub", "backup"],
            "default_provider": "hub",
            "default_model": "gemini-3.1-flash-image",
        }

    def test_default_provider_and_default_model_route_without_arguments(self) -> None:
        config = self._hub_config()
        status = call_mcp(config, "get_provider_status", {})["result"]["structuredContent"]
        self.assertEqual(status["default_provider"], "hub")
        self.assertEqual(status["default_model"], "gemini-3.1-flash-image")
        self.assertEqual(status["selected_provider"], "hub")
        self.assertEqual(status["model"], "gemini-3.1-flash-image")
        self.assertEqual(status["transport"], "gemini-generate-content")
        self.assertIs(status["stream"], True)
        self.assertEqual(len(status["models"]), 5)

        dry = call_mcp(config, "generate_image", {"prompt": "a sunlit hill", "dry_run": True})["result"]["structuredContent"]
        self.assertEqual(dry["provider"], "hub")
        self.assertEqual(dry["provider_model"], "gemini-3.1-flash-image")
        self.assertEqual(dry["provider_transport"], "gemini-generate-content")
        self.assertTrue(dry["endpoint"].endswith("/v1/models/gemini-3.1-flash-image:streamGenerateContent?alt=sse"))

    def test_explicit_model_and_combined_selector_switch_transports_on_same_hub(self) -> None:
        config = self._hub_config()

        # 1. Explicit provider + model -> openai-images with stream=true
        oa_dry = call_mcp(
            config,
            "generate_image",
            {"provider": "hub", "model": "gpt-image-2.5", "prompt": "a red cube", "dry_run": True},
        )["result"]["structuredContent"]
        self.assertEqual(oa_dry["provider_transport"], "openai-images")
        self.assertIs(oa_dry["request"]["stream"], True)

        # 2. Compact "provider/model" selector -> seedream without stream
        sd_dry = call_mcp(
            config,
            "generate_image",
            {"provider": "hub/doubao-seedream-5-5-260128", "prompt": "a quiet lake", "dry_run": True},
        )["result"]["structuredContent"]
        self.assertEqual(sd_dry["provider"], "hub")
        self.assertEqual(sd_dry["provider_transport"], "seedream")
        self.assertEqual(sd_dry["provider_model"], "doubao-seedream-5-5-260128")
        self.assertNotIn("stream", sd_dry["request"])

        # 3. Midjourney model inside the same hub does NOT inherit sibling stream=true
        mj_dry = call_mcp(
            config,
            "generate_image",
            {"provider": "hub", "model": "mj-v8.2", "prompt": "cyberpunk alley --ar 16:9", "dry_run": True},
        )["result"]["structuredContent"]
        self.assertEqual(mj_dry["provider_transport"], "midjourney")
        self.assertIs(mj_dry["async_mode"], True)
        self.assertNotIn("stream", mj_dry)

        # 4. Model-only unique match across active providers
        unique_dry = call_mcp(
            config,
            "generate_image",
            {"model": "doubao-seedream-5-5-260128", "prompt": "a quiet lake", "dry_run": True},
        )["result"]["structuredContent"]
        self.assertEqual(unique_dry["provider"], "hub")
        self.assertEqual(unique_dry["provider_model"], "doubao-seedream-5-5-260128")

    def test_disabled_model_and_ambiguous_model_only_are_rejected(self) -> None:
        config = self._hub_config()
        disabled_resp = call_mcp(
            config,
            "generate_image",
            {"provider": "hub", "model": "disabled-model", "prompt": "test", "dry_run": True},
        )
        self.assertIn("error", disabled_resp)
        self.assertRegex(disabled_resp["error"]["message"], r"not enabled on provider \"hub\"")

        # When default_provider does not own a model and two other active providers both do, model-only is ambiguous.
        ambiguous_config = {
            "providers": {
                "first": {"transport": "seedream", "base_url": "https://a.example/v1", "model": "seedream-5.5", "api_key": ""},
                "second": {"transport": "openai-images", "base_url": "https://b.example/v1", "model": "gpt-image-2.5", "api_key": ""},
                "third": {"transport": "openai-images", "base_url": "https://c.example/v1", "model": "gpt-image-2.5", "api_key": ""},
            },
            "active_providers": ["first", "second", "third"],
            "default_provider": "first",
        }
        amb_resp = call_mcp(
            ambiguous_config,
            "generate_image",
            {"model": "gpt-image-2.5", "prompt": "test", "dry_run": True},
        )
        self.assertIn("error", amb_resp)
        self.assertRegex(amb_resp["error"]["message"], r"multiple active providers")

    def test_migrate_local_config_normalizes_legacy_fields_inside_models_array(self) -> None:
        payload = {
            "providers": {
                "hub": {
                    "base_url": "https://hub.example/v1",
                    "api_key": "k",
                    "transport": "openai-images",
                    "model": "gpt-image-2.5",
                    "models": [
                        {
                            "model": "gpt-image-2.5",
                            "transport": "openai-images",
                            "enabled": True,
                            "stream": True,
                            "response_format": "url",
                            "timeout": 600,
                        },
                        {
                            "model": "gemini-3.1-flash-image",
                            "transport": "gemini-generate-content",
                            "enabled": True,
                        },
                    ],
                }
            },
            "active_providers": ["hub"],
            "default_provider": "hub",
            "default_model": "gemini-3.1-flash-image",
            "retry_on_failure": False,
            "retry_count": 2,
            "complexity": False,
        }
        changes = migrate.migrate_payload(payload)
        self.assertTrue(any("response_format" in c for c in changes))
        self.assertTrue(any("timeout" in c for c in changes))
        self.assertNotIn("response_format", payload["providers"]["hub"]["models"][0])
        self.assertNotIn("timeout", payload["providers"]["hub"]["models"][0])
        self.assertIs(payload["providers"]["hub"]["models"][0]["stream"], True)
        self.assertEqual(payload["default_model"], "gemini-3.1-flash-image")


if __name__ == "__main__":
    unittest.main()
