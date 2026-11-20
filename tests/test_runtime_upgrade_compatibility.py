from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import harness_plugins as hp
import migrate_local_config as mlc
import refresh_local_runtime as rlr
import runtime_store as rs


class LiveUpgradeAndCompatibilityTests(unittest.TestCase):
    def _write_keyless_config(self, path: Path, *, include_808_sd: bool = True) -> None:
        providers = {
            "primary-openai": {
                "transport": "openai-images",
                "base_url": "https://example.invalid/v1",
                "model": "gpt-image-2.5",
                "api_key": "",
            },
        }
        active = ["primary-openai"]
        if include_808_sd:
            providers["808-SD"] = {
                "transport": "seedream",
                "base_url": "https://relay.invalid/v1",
                "model": "seedream-5.5",
                "api_key": "",
            }
            active.insert(0, "808-SD")
        payload = {
            "default_provider": active[0],
            "active_providers": active,
            "providers": providers,
            "workflow_connections": {"runninghub": {"base_url": "https://www.runninghub.ai", "api_key": "keep-rh-key"}},
            "workflows": {
                "keep-wf": {
                    "connection": "runninghub",
                    "workflow_id": "12345",
                    "output_node_ids": ["9"],
                    "inputs": {},
                }
            },
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def test_release_live_old_chat_survives_upgrade_and_cache_cleanup_with_unicode_space_paths(self) -> None:
        """Release test: keep an old-chat MCP alive across upgrade + cache eviction, verify both chats offline."""
        node = rs.resolve_node_executable()
        python = rs.resolve_python_executable()
        with tempfile.TemporaryDirectory(prefix="fmage-release-") as temp:
            base = Path(temp) / "项目 测试 路径"
            store_root = base / "Fmage 运行时"
            codex_home = base / "Codex 主目录"
            data_home = codex_home / "fmage"
            config_path = data_home / "providers.json"
            self._write_keyless_config(config_path, include_808_sd=True)
            ref_dir = base / "参考图 目录"
            ref_dir.mkdir(parents=True, exist_ok=True)
            ref_image = ref_dir / "角色 设定 图.png"
            ref_image.write_bytes(rs._minimal_png_bytes(16, 16))

            # Install v1 into the self-managed versioned runtime store and a simulated Codex cache dir.
            v1_dir, v1_meta = rs.stage_runtime_version(
                REPO_ROOT, version="0.1.0+codex.20260101000001", store_root=store_root
            )
            cache_v1 = codex_home / "plugins" / "cache" / "personal" / "fmage" / "0.1.0+codex.20260101000001"
            cache_v1.mkdir(parents=True, exist_ok=True)
            (cache_v1 / ".mcp.json").write_text(
                json.dumps({"mcpServers": {"Fmage": {"command": "node", "args": ["./mcp/server.mjs"], "cwd": "."}}}),
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"CODEX_HOME": str(codex_home)}):
                rlr.configure_codex_data_home(
                    cache_v1,
                    runtime_dir=v1_dir,
                    node_executable=node,
                    python_executable=python,
                )
            v1_reg = json.loads((cache_v1 / ".mcp.json").read_text(encoding="utf-8"))["mcpServers"]["Fmage"]
            v1_env = {**os.environ, **v1_reg["env"]}
            v1_env.pop("FMAGE_CODEX_SESSIONS", None)
            v1_env.pop("FMAGE_CONFIG", None)

            # Start old chat (v1) and keep it alive during the upgrade.
            with rs.McpClientSession([v1_reg["command"], *v1_reg["args"]], cwd=Path(v1_reg["cwd"]), env=v1_env, label="old-chat-v1") as old_chat:
                old_chat.request("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "old", "version": "1"}}, stage="v1-init")
                old_chat.notify("notifications/initialized")
                old_status = old_chat.call_tool("get_provider_status", {}, stage="v1-status")["structuredContent"]
                self.assertEqual(old_status["selected_provider"], "808-SD")
                self.assertEqual(Path(old_status["plugin_root"]).resolve(), v1_dir.resolve())
                # Active lease must exist for the live old chat.
                self.assertTrue(rs.list_active_leases(v1_dir), "live old chat must hold a runtime lease")

                # Perform upgrade to v2 while old chat stays running.
                v2_dir, v2_meta = rs.stage_runtime_version(
                    REPO_ROOT, version="0.1.0+codex.20260101000002", store_root=store_root
                )
                self.assertNotEqual(v1_dir, v2_dir)
                cache_v2 = codex_home / "plugins" / "cache" / "personal" / "fmage" / "0.1.0+codex.20260101000002"
                cache_v2.mkdir(parents=True, exist_ok=True)
                (cache_v2 / ".mcp.json").write_text(
                    json.dumps({"mcpServers": {"Fmage": {"command": "node", "args": ["./mcp/server.mjs"], "cwd": "."}}}),
                    encoding="utf-8",
                )
                with patch.dict(os.environ, {"CODEX_HOME": str(codex_home)}):
                    rlr.configure_codex_data_home(
                        cache_v2,
                        runtime_dir=v2_dir,
                        node_executable=node,
                        python_executable=python,
                    )

                # Simulate Codex deleting its previous cache directory immediately on upgrade.
                shutil.rmtree(cache_v1)
                self.assertFalse(cache_v1.exists())

                # Run deferred GC with max_keep_inactive=0; v1 MUST be preserved because old_chat holds a lease.
                gc_during = rs.prune_unused_runtimes(store_root, keep_ids={v2_meta["release_id"]}, max_keep_inactive=0)
                self.assertIn(v1_meta["release_id"], gc_during["in_use"])
                self.assertTrue(v1_dir.is_dir())

                # Old chat continues to run offline text2img + local-image edit dry-run without error.
                old_gen = old_chat.call_tool(
                    "generate_image",
                    {"prompt": "old chat text2img check", "prompt_mode": "direct", "dry_run": True},
                    stage="v1-generate-after-upgrade",
                )["structuredContent"]
                self.assertTrue(old_gen["dry_run"])

                old_edit = old_chat.call_tool(
                    "edit_image",
                    {"prompt": "old chat edit check", "prompt_mode": "direct", "images": [str(ref_image)], "dry_run": True},
                    stage="v1-edit-after-upgrade",
                )["structuredContent"]
                self.assertTrue(old_edit["dry_run"])

                # New chat (v2) also passes offline text2img + local-image edit dry-run.
                v2_reg = json.loads((cache_v2 / ".mcp.json").read_text(encoding="utf-8"))["mcpServers"]["Fmage"]
                v2_env = {**os.environ, **v2_reg["env"]}
                v2_env.pop("FMAGE_CODEX_SESSIONS", None)
                v2_env.pop("FMAGE_CONFIG", None)
                with rs.McpClientSession([v2_reg["command"], *v2_reg["args"]], cwd=Path(v2_reg["cwd"]), env=v2_env, label="new-chat-v2") as new_chat:
                    new_chat.request("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "new", "version": "2"}}, stage="v2-init")
                    new_chat.notify("notifications/initialized")
                    new_gen = new_chat.call_tool(
                        "generate_image",
                        {"prompt": "new chat text2img check", "prompt_mode": "direct", "dry_run": True},
                        stage="v2-generate",
                    )["structuredContent"]
                    self.assertTrue(new_gen["dry_run"])
                    new_edit = new_chat.call_tool(
                        "edit_image",
                        {"prompt": "new chat edit check", "prompt_mode": "direct", "images": [str(ref_image)], "dry_run": True},
                        stage="v2-edit",
                    )["structuredContent"]
                    self.assertTrue(new_edit["dry_run"])

            # After old chat exits, deferred GC cleans up v1 cleanly while preserving v2.
            gc_after = rs.prune_unused_runtimes(store_root, keep_ids={v2_meta["release_id"]}, max_keep_inactive=0)
            self.assertIn(v1_meta["release_id"], gc_after["removed"])
            self.assertFalse(v1_dir.exists())
            self.assertTrue(v2_dir.is_dir())

    def test_pre_spawn_diagnostics_report_missing_python_and_missing_provider_clearly(self) -> None:
        node = rs.resolve_node_executable()
        with tempfile.TemporaryDirectory(prefix="fmage-diag-") as temp:
            base = Path(temp) / "诊断 测试"
            data_home = base / "data"
            config_path = data_home / "providers.json"
            self._write_keyless_config(config_path, include_808_sd=False)

            env = {
                **os.environ,
                "FMAGE_DATA_HOME": str(data_home),
                "FMAGE_CONFIG": str(config_path),
                "FMAGE_PYTHON": str(base / "missing-python-dir" / "python3"),
            }
            env.pop("FMAGE_CODEX_SESSIONS", None)
            with rs.McpClientSession([str(node), str(REPO_ROOT / "mcp" / "server.mjs")], cwd=REPO_ROOT, env=env, label="diag") as session:
                session.request("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "diag", "version": "1"}}, stage="init")
                session.notify("notifications/initialized")

                # Missing Python must report actionable interpreter message rather than raw ENOENT.
                with self.assertRaisesRegex(RuntimeError, "未找到可执行的 Python 解释器"):
                    session.call_tool(
                        "generate_image",
                        {"prompt": "test", "prompt_mode": "direct", "dry_run": True},
                        stage="missing-python",
                    )

                # Missing provider (e.g., 808-SD only in an exported copy) must name active config & enabled providers.
                with self.assertRaises(RuntimeError) as ctx:
                    session.call_tool(
                        "generate_image",
                        {"prompt": "test", "prompt_mode": "direct", "provider": "808-SD", "dry_run": True},
                        stage="missing-provider",
                    )
                message = str(ctx.exception)
                self.assertIn("808-SD", message)
                self.assertIn("primary-openai", message)
                self.assertIn("FMAGE_CONFIG", message)

    def test_pre_spawn_diagnostics_report_removed_plugin_dir_explicitly(self) -> None:
        """If an unmanaged old plugin dir is removed underneath a running process, report it clearly instead of ENOENT."""
        node = rs.resolve_node_executable()
        python = rs.resolve_python_executable()
        with tempfile.TemporaryDirectory(prefix="fmage-removed-dir-") as temp:
            base = Path(temp)
            data_home = base / "data"
            config_path = data_home / "providers.json"
            self._write_keyless_config(config_path, include_808_sd=False)
            ephemeral_root = base / "ephemeral-old-cache"
            for rel, content in rs.runtime_payload_files(REPO_ROOT).items():
                dest = ephemeral_root / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(content)

            env = {
                **os.environ,
                "FMAGE_DATA_HOME": str(data_home),
                "FMAGE_CONFIG": str(config_path),
                "FMAGE_PYTHON": str(python),
            }
            env.pop("FMAGE_CODEX_SESSIONS", None)
            # Launch with cwd=base so Windows allows deleting ephemeral_root while server.mjs holds PLUGIN_ROOT=ephemeral_root.
            with rs.McpClientSession([str(node), str(ephemeral_root / "mcp" / "server.mjs")], cwd=base, env=env, label="removed-dir") as session:
                session.request("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}, stage="init")
                session.notify("notifications/initialized")
                shutil.rmtree(ephemeral_root)
                self.assertFalse(ephemeral_root.exists())
                # Status still works (pure Node), while generate_image must report the deleted plugin directory.
                status = session.call_tool("get_provider_status", {}, stage="status-after-delete")["structuredContent"]
                self.assertEqual(status["selected_provider"], "primary-openai")
                with self.assertRaisesRegex(RuntimeError, "旧版 Fmage 插件目录已被清理或移动"):
                    session.call_tool(
                        "generate_image",
                        {"prompt": "test", "prompt_mode": "direct", "dry_run": True},
                        stage="generate-after-delete",
                    )

    def test_failed_staged_self_check_preserves_previous_manifest_and_cleans_broken_stage(self) -> None:
        with tempfile.TemporaryDirectory(prefix="fmage-rollback-") as temp:
            root = Path(temp)
            store_root = root / "runtimes"
            fake_repo = root / "repo"
            shutil.copytree(REPO_ROOT / ".codex-plugin", fake_repo / ".codex-plugin")
            for rel, content in rs.runtime_payload_files(REPO_ROOT).items():
                dest = fake_repo / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(content)
            manifest = fake_repo / ".codex-plugin" / "plugin.json"
            original_manifest = manifest.read_bytes()
            installed_record = {
                "installed": [
                    {
                        "name": "fmage",
                        "pluginId": "fmage@personal",
                        "marketplaceName": "personal",
                        "version": "0.1.0+codex.20260101000001",
                        "installed": True,
                        "enabled": True,
                        "source": {"source": "local", "path": str(fake_repo)},
                    }
                ]
            }
            run_calls: list[list[str]] = []

            def fail_verify(*_args, **_kwargs):
                raise RuntimeError("edit_image(dry_run) failed: simulated verification error")

            with patch.object(rlr, "PLUGIN_ROOT", fake_repo), \
                 patch.object(rlr, "resolve_codex_cli", return_value=Path("codex")), \
                 patch.object(rlr, "plugin_list", return_value=installed_record), \
                 patch.object(rlr, "resolve_node_executable", return_value=rs.resolve_node_executable()), \
                 patch.object(rlr, "resolve_python_executable", return_value=rs.resolve_python_executable()), \
                 patch.object(rs, "runtime_store_root", return_value=store_root), \
                 patch.object(rlr, "verify_mcp_end_to_end", side_effect=fail_verify), \
                 patch.object(rlr, "run_command", side_effect=lambda cmd, **_kw: run_calls.append(cmd)):
                with self.assertRaisesRegex(RuntimeError, "simulated verification error"):
                    rlr.refresh_plugin(check_only=False)

            # Previous manifest untouched, codex plugin add never invoked, broken stage cleaned up.
            self.assertEqual(manifest.read_bytes(), original_manifest)
            self.assertEqual(run_calls, [])
            remaining = [p for p in store_root.iterdir()] if store_root.exists() else []
            self.assertEqual(remaining, [])

    def test_cross_platform_macos_cli_app_bundle_and_spaces_in_file_dependency(self) -> None:
        with tempfile.TemporaryDirectory(prefix="fmage-macos-") as temp:
            root = Path(temp)
            # macOS Electron .app layout with spaces in directory name.
            app = root / "Applications" / "DeepSeek Harness.app"
            cli = app / "Contents" / "Resources" / "runtime" / "cli" / "bin" / "dsh"
            exe = app / "Contents" / "MacOS" / "DeepSeek Harness"
            asar = app / "Contents" / "Resources" / "app.asar"
            for path in (cli, exe, asar):
                hp.atomic_write(path, b"fixture")
            runtime = hp.deepseek_runtime({"cli": str(cli)})
            self.assertEqual(runtime.kind, "electron")
            self.assertEqual(runtime.probe[0], str(exe))
            self.assertEqual(runtime.anchor, app / "Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json")

            # Spaces + Chinese characters in package TGZ path (e.g. macOS Application Support).
            profile = root / "Library" / "Application Support" / "dsh" / "profiles" / "desktop"
            package = root / "Library" / "Application Support" / "Fmage 测试" / "packages" / "dsh-fmage-0.1.0.tgz"
            hp.atomic_write(package, b"tgz")
            files = hp.payload()
            hp.sync_payload(files, profile / "node_modules/dsh-fmage")
            encoded_spec = "file:" + package.as_posix().replace(" ", "%20")
            hp.atomic_write(
                profile / "package.json",
                hp.json_bytes({
                    "dependencies": {"dsh-fmage": encoded_spec},
                    "dsh": {"profile": {"bundles": ["dsh-fmage"]}},
                }),
            )
            self.assertEqual(hp.deepseek_installation_errors(files, profile, package), [])

            # Platform host preference: Windows -> deepseek, macOS -> codex.
            with patch.object(rs, "is_windows", return_value=True):
                self.assertEqual(rs.primary_host_for_platform(), "deepseek")
            with patch.object(rs, "is_windows", return_value=False):
                self.assertEqual(rs.primary_host_for_platform(), "codex")

    def test_deepseek_hot_reload_refuses_to_interrupt_active_job(self) -> None:
        with tempfile.TemporaryDirectory(prefix="fmage-busy-") as temp:
            root = Path(temp)
            profile = root / "dsh" / "profiles" / "desktop"
            installed = profile / "node_modules" / "dsh-fmage"
            installed.mkdir(parents=True, exist_ok=True)
            data_home = root / "dsh" / "fmage"
            data_home.mkdir(parents=True, exist_ok=True)
            (data_home / rs.ACTIVE_JOBS_FILE).write_text(
                json.dumps({"pid": os.getpid(), "activeCount": 1}),
                encoding="utf-8",
            )
            files = hp.payload()
            with patch.object(hp, "runtime_receipt", return_value={"version": "old"}):
                with self.assertRaisesRegex(RuntimeError, "active Fmage image/workflow request is running"):
                    hp.install_deepseek_hot(files, profile, hp.DeepSeekRuntime("source", [], [], root, root), root / "p.tgz")

    def test_migrate_local_config_backs_up_before_atomic_write_and_preserves_keys(self) -> None:
        with tempfile.TemporaryDirectory(prefix="fmage-migrate-") as temp:
            path = Path(temp) / "配置 目录" / "providers.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            original = {
                "active_providers": ["808-SD"],
                "providers": {
                    "808-SD": {
                        "transport": "seedream-test",
                        "base_url": "https://relay.invalid/v1",
                        "model": "seedream-5.5",
                        "api_key": "secret-must-survive",
                    }
                },
                "workflow_connections": {"runninghub": {"base_url": "https://www.runninghub.ai", "api_key": "wf-secret"}},
                "workflows": {"my-wf": {"connection": "runninghub", "workflow_id": "99", "output_node_ids": ["1"], "inputs": {}}},
            }
            path.write_text(json.dumps(original, ensure_ascii=False, indent=2), encoding="utf-8")
            changes = mlc.migrate_file(path)
            self.assertTrue(changes)
            migrated = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(migrated["providers"]["808-SD"]["transport"], "seedream")
            self.assertEqual(migrated["providers"]["808-SD"]["api_key"], "secret-must-survive")
            self.assertEqual(migrated["workflow_connections"]["runninghub"]["api_key"], "wf-secret")
            self.assertIn("my-wf", migrated["workflows"])
            backups = list((path.parent / "backups").glob("providers-migrate-*.json"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(json.loads(backups[0].read_text(encoding="utf-8")), original)

    def test_electron_installer_uses_prefer_offline_for_pnpm_policy_checks(self) -> None:
        with tempfile.TemporaryDirectory(prefix="fmage-electron-pnpm-") as temp:
            root = Path(temp)
            profile = root / "dsh" / "profiles" / "desktop"
            profile.mkdir(parents=True, exist_ok=True)
            package = root / "dsh-fmage-0.1.0.tgz"
            package.write_bytes(b"tgz")
            runtime = hp.DeepSeekRuntime("electron", ["dsh.cmd"], ["DeepSeek.exe"], root, root)
            with patch.object(hp, "local_root", return_value=root), \
                 patch.object(hp.subprocess, "run") as run:
                run.return_value = hp.subprocess.CompletedProcess([], 0)
                hp.run_deepseek_pnpm(profile, runtime, package)
            argv = run.call_args.args[0]
            self.assertIn("--prefer-offline", argv)
            self.assertIn("--ignore-scripts", argv)
            self.assertNotIn("--offline", argv)


if __name__ == "__main__":
    unittest.main()
