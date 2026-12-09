from __future__ import annotations

import copy
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PLUGIN_ROOT / "scripts"))

from migrate_local_config import main, migrate_file, migrate_payload


class MigrateLocalConfigTests(unittest.TestCase):
    def test_only_legacy_600_timeout_is_removed(self) -> None:
        payload = {
            "providers": {
                "missing": {"transport": "openai-images", "model": "gpt-image-2", "api_key": "keep-key"},
                "short": {"transport": "gemini-generate-content", "timeout": 60, "api_key_env": "KEEP_ENV"},
                "legacy": {"transport": "openai-images", "timeout": 600},
                "long": {"transport": "openai-images", "timeout": 900, "base_url": "https://custom.invalid"},
            },
            "active_providers": ["short", "missing"],
            "workflow_connections": {"custom": {"api_key": "keep-workflow-key"}},
        }
        original = copy.deepcopy(payload)
        changes = migrate_payload(payload)
        for name, expected in (("missing", None), ("short", 60), ("legacy", None), ("long", 900)):
            self.assertEqual(payload["providers"][name].get("timeout"), expected)
            actual_provider = copy.deepcopy(payload["providers"][name])
            actual_provider.pop("timeout", None)
            original_provider = copy.deepcopy(original["providers"][name])
            original_provider.pop("timeout", None)
            self.assertEqual(actual_provider, original_provider)
        self.assertEqual(payload["active_providers"], original["active_providers"])
        self.assertEqual(payload["workflow_connections"], original["workflow_connections"])
        self.assertNotIn("keep-key", "\n".join(changes))
        self.assertEqual(migrate_payload(payload), [])

    def test_workflow_defaults_are_added_once_and_existing_entries_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            payload = {"providers": {}, "workflow_connections": {"custom": {"api_key": "test-secret"}}, "workflows": {"custom": {"workflow_id": "123"}}, "active_workflow": "custom", "retry_on_failure": True, "retry_count": 4, "complexity": "low", "google_search": True}
            path.write_text(json.dumps(payload), encoding="utf-8")
            migrate_file(path)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), payload)
            path.write_text(json.dumps({"providers": {}}), encoding="utf-8")
            self.assertTrue(migrate_file(path))
            migrated = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(migrated["retry_on_failure"], False)
            self.assertEqual(migrated["retry_count"], 2)
            self.assertIs(migrated["complexity"], False)
            self.assertIs(migrated["google_search"], False)
            self.assertEqual(migrated["workflows"]["SeedVR2 放大"]["output_node_ids"], ["170"])
            self.assertEqual(migrated["workflows"]["SeedVR2 放大"]["inputs"]["resolution_k"]["default"], 4)
            self.assertEqual(migrated["workflow_connections"]["runninghub"]["api_key"], "")
            self.assertEqual(migrate_file(path), [])

    def test_legacy_json_transport_is_left_for_the_server_to_reject(self) -> None:
        payload = {
            "active_providers": ["EzAI-nano", "808-MJ"],
            "providers": {
                "EzAI-nano": {
                    "transport": "ezai-banana-images",
                    "base_url": "https://api-direct.ezaiclub.com",
                    "model": "nano-banana-pro",
                    "response_format": "url",
                    "api_key": "keep-this-secret",
                },
                "808-image-2": {
                    "transport": "openai-images",
                    "transport_profile": "808",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2",
                    "api_key": "other-secret",
                },
                "808-MJ": {
                    "transport": "808-midjourney",
                    "base_url": "https://example.invalid/v1",
                    "model": "midjourney-v8.2",
                    "api_key": "other-secret",
                },
            },
        }

        changes = migrate_payload(payload)

        provider = payload["providers"]["EzAI-nano"]
        # json-images was retired; the retired legacy transport is left untouched so the
        # server reports it against the currently supported protocol list.
        self.assertEqual(provider["transport"], "ezai-banana-images")
        self.assertEqual(provider["model"], "nano-banana-pro")
        self.assertEqual(provider["api_key"], "keep-this-secret")
        self.assertEqual(provider["response_format"], "url")
        self.assertFalse(any("json-images" in change for change in changes))

    def test_removes_midjourney_provider_and_active_entry(self) -> None:
        payload = {
            "active_providers": ["808-image-2", "808-MJ"],
            "providers": {
                "808-image-2": {
                    "transport": "openai-images",
                    "transport_profile": "808",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2",
                    "response_format": "url",
                    "timeout": 600,
                    "api_key": "keep-this-secret",
                },
                "808-MJ": {
                    "transport": "808-midjourney",
                    "model": "midjourney-v8.2",
                    "api_key": "remove-this-secret",
                },
            },
        }

        changes = migrate_payload(payload)

        self.assertNotIn("808-MJ", payload["providers"])
        self.assertNotIn("808-MJ", payload["active_providers"])
        self.assertTrue(any('removed provider "808-MJ"' in change for change in changes))

    def test_removes_provider_with_retired_transport_and_active_entry(self) -> None:
        payload = {
            "active_providers": ["retired", "normal"],
            "providers": {
                "retired": {
                    "transport": "zenmux-vertex",
                    "base_url": "https://example.invalid",
                    "model": "google/gemini-3.1-flash-image",
                    "api_key": "remove-this-secret",
                },
                "normal": {
                    "transport": "gemini-generate-content",
                    "base_url": "https://example.invalid",
                    "model": "gemini-3.1-flash-image",
                    "api_key": "keep-this-secret",
                },
            },
        }

        changes = migrate_payload(payload)

        self.assertNotIn("retired", payload["providers"])
        self.assertEqual(payload["active_providers"], ["normal"])
        self.assertTrue(any("retired transport" in change for change in changes))

    def test_migrates_legacy_transport_and_removes_prompt_preparation_fields(self) -> None:
        payload = {
            "active_providers": ["legacy"],
            "providers": {
                "legacy": {
                    "transport": "808-openai-images",
                    "compatibility": "dall-e3",
                    "prompt_profile": "dall-e3",
                    "prompt_policy": {"max_chars": 4000},
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2",
                    "api_key": "keep-this-secret",
                }
            },
        }

        migrate_payload(payload)

        legacy = payload["providers"]["legacy"]
        self.assertEqual(legacy["transport"], "openai-images")
        self.assertTrue(legacy["async_mode"])
        self.assertNotIn("transport_profile", legacy)
        self.assertNotIn("compatibility", legacy)
        self.assertNotIn("prompt_profile", legacy)
        self.assertNotIn("prompt_policy", legacy)
        self.assertNotIn("808-MJ", payload["providers"])

    def test_removes_dalle_provider_and_active_entries(self) -> None:
        payload = {
            "active_providers": ["Dall-image-2", "normal"],
            "providers": {
                "Dall-image-2": {
                    "transport": "openai-images",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2",
                    "api_key": "remove-this-secret",
                },
                "normal": {
                    "transport": "openai-images",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2",
                    "api_key": "keep-this-secret",
                },
            },
        }

        changes = migrate_payload(payload)

        self.assertNotIn("Dall-image-2", payload["providers"])
        self.assertEqual(payload["active_providers"], ["normal"])
        self.assertTrue(any('removed provider "Dall-image-2"' in change for change in changes))

    def test_removes_legacy_response_format_from_gpt_image_providers(self) -> None:
        payload = {
            "active_providers": ["gpt-image"],
            "providers": {
                "gpt-image": {
                    "transport": "openai-images",
                    "model": "gpt-image-2.6-sunburst-token",
                    "response_format": "url",
                    "api_key": "keep-this-secret",
                },
                "legacy-non-gpt": {
                    "transport": "openai-images",
                    "model": "flux-1.1-pro",
                    "response_format": "url",
                    "api_key": "keep-this-secret",
                },
            },
        }

        changes = migrate_payload(payload)

        self.assertNotIn("response_format", payload["providers"]["gpt-image"])
        self.assertEqual(payload["providers"]["gpt-image"]["api_key"], "keep-this-secret")
        self.assertTrue(any("response_format" in change for change in changes))
        self.assertEqual(payload["providers"]["legacy-non-gpt"]["response_format"], "url")

    def test_legacy_seedream_transports_are_disabled_pending_manual_verification(self) -> None:
        providers = {
            "apimart": {"transport": "seedream-apimart", "base_url": "https://relay.invalid/v1", "model": "opaque-model", "api_key_env": "IMAGE_KEY", "async_mode": True, "model_family": "seedream-5.5"},
            "router": {"transport": "seedream-seedrouter", "base_url": "https://other.invalid/custom", "model": "seedream-5-0-pro", "api_key_env": "ROUTER_KEY"},
        }
        payload = {"providers": copy.deepcopy(providers), "active_providers": ["apimart", "other", "router"], "default_provider": "apimart", "active_provider": "router"}
        changes = migrate_payload(payload)
        for name in providers:
            migrated = payload["providers"][name]
            self.assertEqual(migrated["transport"], providers[name]["transport"])
            for field in ("base_url", "model", "api_key_env"):
                self.assertEqual(migrated[field], providers[name][field])
            self.assertTrue(any(name in change and "WARNING" in change and "endpoint" in change for change in changes))
        self.assertEqual(payload["active_providers"], ["other"])
        self.assertEqual(payload["default_provider"], "")
        self.assertIsNone(payload["active_provider"])
        self.assertTrue(payload["providers"]["apimart"]["async_mode"])
        self.assertNotIn("model_family", payload["providers"]["apimart"])
        before = copy.deepcopy(payload)
        self.assertTrue(any("WARNING" in change for change in migrate_payload(payload)))
        self.assertEqual(payload, before)

    def test_seedream_test_renames_without_disabling_and_retired_protocols_require_review(self) -> None:
        providers = {
            "test": {"transport": "seedream-test", "base_url": "https://relay.invalid/v1", "model": "opaque-model", "api_key": "keep-this-secret", "async_mode": True},
            "canonical": {"transport": "seedream", "base_url": "https://relay.invalid/api/v3", "model": "seedream-5.5", "api_key_env": "IMAGE_KEY", "async_mode": True},
            "ark": {"transport": "seedream-ark", "base_url": "https://relay.invalid/api/v3", "model": "seedream-5-5"},
            "compat": {"transport": "seedream-compat", "base_url": "https://relay.invalid/v1", "model": "seedream-5-5"},
        }
        payload = {"providers": copy.deepcopy(providers), "active_providers": list(providers), "default_provider": "test"}
        changes = migrate_payload(payload)
        self.assertEqual(payload["providers"]["test"]["transport"], "seedream")
        self.assertEqual(payload["providers"]["canonical"], providers["canonical"])
        for name in ("ark", "compat"):
            self.assertEqual(payload["providers"][name], providers[name])
            self.assertTrue(any(name in item and "WARNING" in item for item in changes))
        for field in ("base_url", "model", "api_key", "async_mode"):
            self.assertEqual(payload["providers"]["test"][field], providers["test"][field])
        self.assertEqual(payload["active_providers"], ["test", "canonical"])
        self.assertEqual(payload["default_provider"], "test")
        before = copy.deepcopy(payload)
        migrate_payload(payload)
        self.assertEqual(payload, before)

    def test_current_seedream_removes_model_family_without_changing_other_models(self) -> None:
        payload = {"providers": {
            "ark": {"transport": "seedream-ark", "model": "ep-custom", "model_family": "seedream-5.0-pro"},
            "compat": {"transport": "seedream-compat", "model": "seedream-5-5", "model_family": "seedream-5.5"},
            "other": {"transport": "gemini-generate-content", "model": "gemini-3-pro-image", "model_family": "legacy-custom"},
        }}
        migrate_payload(payload)
        self.assertNotIn("model_family", payload["providers"]["ark"])
        self.assertNotIn("model_family", payload["providers"]["compat"])
        self.assertEqual(payload["providers"]["other"]["model_family"], "legacy-custom")

    def test_legacy_seedream_check_reports_pending_without_writing(self) -> None:
        payload = {"providers": {"old": {"transport": "seedream-apimart", "base_url": "https://relay.invalid/v1/images/generations", "model": "seedream-5-5", "api_key_env": "KEEP_KEY"}}, "active_providers": ["old"], "default_provider": "old"}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps(payload), encoding="utf-8")
            self.assertTrue(any("WARNING" in entry for entry in migrate_file(path, check_only=True)))
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), payload)
            migrate_file(path)
            migrated = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(migrated["providers"]["old"], payload["providers"]["old"])
            self.assertEqual(migrated["active_providers"], [])
            self.assertEqual(migrated["default_provider"], "")
            saved = path.read_text(encoding="utf-8")
            self.assertTrue(any("WARNING" in entry for entry in migrate_file(path)))
            self.assertEqual(path.read_text(encoding="utf-8"), saved)

    def test_legacy_seedream_without_active_list_cannot_be_selected(self) -> None:
        payload = {"providers": {
            "old": {"transport": "seedream-seedrouter", "base_url": "https://relay.invalid/v1"},
            "other": {"transport": "openai-images", "model": "gpt-image-2"},
        }}
        migrate_payload(payload)
        self.assertEqual(payload["active_providers"], [])
        before = copy.deepcopy(payload)
        self.assertTrue(migrate_payload(payload))
        self.assertEqual(payload, before)

    def test_legacy_active_provider_selects_only_previously_enabled_entries(self) -> None:
        providers = {
            "old": {"transport": "seedream-seedrouter", "base_url": "https://relay.invalid/v1"},
            "selected-openai": {"transport": "openai-images", "model": "gpt-image-2"},
            "idle-openai": {"transport": "openai-images", "model": "gpt-image-2"},
        }
        cases = (
            ("single-openai", "selected-openai", ["selected-openai"]),
            ("single-legacy", "old", []),
            ("array", ["old", "selected-openai"], ["selected-openai"]),
            ("empty-array", [], []),
        )
        for label, legacy_active, expected in cases:
            with self.subTest(label=label):
                payload = {"providers": copy.deepcopy(providers), "active_provider": legacy_active}
                migrate_payload(payload)
                self.assertEqual(payload["active_providers"], expected)
                self.assertNotIn("idle-openai", payload["active_providers"])
                self.assertEqual(payload["providers"]["idle-openai"], providers["idle-openai"])

    def test_cli_check_distinguishes_pending_changes_from_isolated_warning(self) -> None:
        payload = {"providers": {"old": {
            "transport": "seedream-apimart",
            "base_url": "https://relay.invalid/v1/images/generations",
            "model": "seedream-5-5",
            "api_key_env": "KEEP_KEY",
        }}, "active_providers": ["old"], "default_provider": "old"}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps(payload), encoding="utf-8")
            check_argv = ["migrate_local_config.py", "--config", str(path), "--check"]
            output = io.StringIO()
            with patch.object(sys, "argv", check_argv), redirect_stdout(output):
                self.assertEqual(main(), 1)
            self.assertIn("WARNING", output.getvalue())
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), payload)

            migrate_file(path)
            saved = path.read_text(encoding="utf-8")
            with patch.object(Path, "write_text", side_effect=AssertionError("rewrote isolated config")):
                self.assertTrue(migrate_file(path))
            self.assertEqual(path.read_text(encoding="utf-8"), saved)
            output = io.StringIO()
            with patch.object(sys, "argv", check_argv), redirect_stdout(output):
                self.assertEqual(main(), 0)
            self.assertIn("WARNING", output.getvalue())
            self.assertIn("compatible", output.getvalue())
            self.assertEqual(path.read_text(encoding="utf-8"), saved)

    def test_check_mode_does_not_write(self) -> None:
        payload = {
            "active_providers": ["808-image-2", "808-MJ"],
            "providers": {
                "808-image-2": {
                    "transport": "openai-images",
                    "transport_profile": "808",
                    "base_url": "https://example.invalid/v1",
                    "model": "gpt-image-2",
                    "api_key": "keep-this-secret",
                },
                "808-MJ": {"transport": "808-midjourney", "model": "midjourney-v8.2"},
            },
        }
        with tempfile.TemporaryDirectory() as temporary_directory:
            path = Path(temporary_directory) / "providers.json"
            original = copy.deepcopy(payload)
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

            changes = migrate_file(path, check_only=True)

            self.assertTrue(changes)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), original)


if __name__ == "__main__":
    unittest.main()
