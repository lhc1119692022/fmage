#!/usr/bin/env python3
"""Refresh the local Fmage plugin and provider configuration."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from typing import Any



PLUGIN_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_NAME = "fmage"
DEFAULT_MARKETPLACE = "personal"
MAX_DEFAULT_PROMPTS = 3
EXPECTED_MCP_TOOL_NAMES = {
    "workflow_image",
    "regress_image",
    "generate_image",
    "generate_image_batch",
    "edit_image",
    "edit_image_batch",
    "get_image_task_status",
    "get_provider_status",
    "generate_svg",
    "generate_gif",
    "decompose_image",
}
REQUIRED_SKILLS = {
    "fmage-workflow": True,
    "fmage": True,
    "fmage-config": True,
    "fmage-direct": False,
    "fmage-image-regression": True,
    "fmage-svg": False,
    "fmage-gif": False,
    "fmage-seedream-layers": False,
}


def run_command(command: list[str], *, capture_output: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        cwd=PLUGIN_ROOT,
        check=False,
        capture_output=capture_output,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def require_success(result: subprocess.CompletedProcess[str], label: str) -> None:
    if result.returncode == 0:
        return
    output = (result.stdout or "") + (result.stderr or "")
    detail = output.strip()
    raise RuntimeError(f"{label} failed{': ' + detail if detail else ''}")


def resolve_codex_cli() -> Path:
    configured = os.environ.get("FMAGE_CODEX_CLI", "").strip()
    candidates = [
        Path(configured).expanduser() if configured else None,
        Path.home() / ".codex" / "plugins" / ".plugin-appserver" / "codex.exe",
    ]
    found = shutil.which("codex")
    if found:
        candidates.append(Path(found))
    for candidate in candidates:
        if candidate and candidate.is_file():
            return candidate
    raise RuntimeError(
        "No user-writable Codex CLI was found. Set FMAGE_CODEX_CLI to the app-server codex.exe."
    )


def resolve_marketplace(cli: Path) -> str:
    """Read the marketplace from the installed plugin record."""
    for record in plugin_list(cli).get("installed", []):
        if not isinstance(record, dict) or record.get("name") != PLUGIN_NAME:
            continue
        name = record.get("marketplaceName")
        if isinstance(name, str) and name.strip():
            return name.strip()
    return DEFAULT_MARKETPLACE


def bump_cachebuster(timestamp: str | None = None) -> None:
    """Set version to <base>+codex.<UTC stamp> so the plugin cache refreshes."""
    manifest_path = PLUGIN_ROOT / ".codex-plugin" / "plugin.json"
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    base_version = str(payload.get("version", "")).split("+", 1)[0]
    if not base_version:
        raise RuntimeError(f"Plugin manifest has no usable version: {manifest_path}")
    stamp = timestamp or datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    payload["version"] = f"{base_version}+codex.{stamp}"
    manifest_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n"
    )


def source_version() -> str:
    manifest_path = PLUGIN_ROOT / ".codex-plugin" / "plugin.json"
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = payload.get("version")
    if not isinstance(version, str) or not version.strip():
        raise RuntimeError(f"Plugin manifest has no usable version: {manifest_path}")
    return version


def plugin_list(cli: Path) -> dict[str, Any]:
    result = run_command([str(cli), "plugin", "list", "--json"], capture_output=True)
    require_success(result, "listing installed plugins")
    try:
        payload = json.loads(result.stdout or "")
    except json.JSONDecodeError as error:
        raise RuntimeError("Codex plugin list did not return valid JSON.") from error
    if not isinstance(payload, dict):
        raise RuntimeError("Codex plugin list returned an invalid payload.")
    return payload


def cache_path_for_version(marketplace: str, version: str) -> Path:
    return (
        Path.home()
        / ".codex"
        / "plugins"
        / "cache"
        / marketplace
        / PLUGIN_NAME
        / version
    )


def codex_data_home() -> Path:
    """The Codex host's own Fmage data directory; CODEX_HOME relocates it."""
    configured = os.environ.get("CODEX_HOME", "").strip()
    base = Path(configured).expanduser() if configured else Path.home() / ".codex"
    return base / "fmage"


def codex_mcp_env() -> dict[str, str]:
    home = codex_data_home()
    return {"FMAGE_DATA_HOME": str(home), "FMAGE_CODEX_SESSIONS": str(home.parent / "sessions")}


def configure_codex_data_home(cache_path: Path) -> None:
    """Name the data directory in the installed plugin's MCP registration."""
    path = cache_path / ".mcp.json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    server = payload.setdefault("mcpServers", {}).setdefault("Fmage", {})
    server.setdefault("command", "node")
    server.setdefault("args", ["./mcp/server.mjs"])
    server.setdefault("cwd", ".")
    server.setdefault("env", {}).update(codex_mcp_env())
    normalized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    if path.read_text(encoding="utf-8") != normalized:
        path.write_text(normalized, encoding="utf-8", newline="\n")


def verify_mcp_handshake(server_path: Path, env: dict[str, str] | None = None) -> None:
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("Node.js is required to verify the Fmage MCP server.")
    requests = "\n".join(
        [
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "fmage-runtime-check", "version": "1"},
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "notifications/initialized",
                    "params": {},
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/list",
                    "params": {},
                }
            ),
        ]
    ) + "\n"
    try:
        result = subprocess.run(
            [node, str(server_path)],
            cwd=server_path.parents[1],
            input=requests,
            capture_output=True,
            check=False,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            env={**os.environ, **(env or {})},
        )
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"Fmage MCP handshake timed out: {server_path}") from error
    if result.returncode != 0:
        raise RuntimeError(f"Fmage MCP server exited with code {result.returncode}: {server_path}")

    responses: dict[int, dict[str, Any]] = {}
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(message, dict) and isinstance(message.get("id"), int):
            responses[message["id"]] = message

    initialize = responses.get(1, {}).get("result")
    server_info = initialize.get("serverInfo") if isinstance(initialize, dict) else None
    if not isinstance(server_info, dict) or server_info.get("name") != "Fmage":
        raise RuntimeError(f"Fmage MCP initialize response is invalid: {server_path}")

    tools_result = responses.get(2, {}).get("result")
    tools = tools_result.get("tools") if isinstance(tools_result, dict) else None
    tool_names = {tool.get("name") for tool in tools if isinstance(tool, dict)} if isinstance(tools, list) else set()
    if tool_names != EXPECTED_MCP_TOOL_NAMES:
        raise RuntimeError(
            f"Fmage MCP tool list mismatch: expected {sorted(EXPECTED_MCP_TOOL_NAMES)}, got {sorted(tool_names)}"
        )


def verify_cached_plugin(cache_path: Path) -> None:
    required_files = [
        cache_path / ".codex-plugin" / "plugin.json",
        cache_path / ".mcp.json",
        cache_path / "mcp" / "server.mjs",
        cache_path / "mcp" / "workflows.mjs",
        cache_path / "mcp" / "seedream-models.mjs",
        cache_path / "config" / "workflows.example.json",
        cache_path / "scripts" / "gemini_generate_content_transport.py",
        cache_path / "scripts" / "midjourney_transport.py",
        cache_path / "scripts" / "seedream_models.py",
        cache_path / "scripts" / "seedream_transport.py",
        cache_path / "scripts" / "seedream_images_transport.py",
        cache_path / "scripts" / "seedream_images_async_transport.py",
        cache_path / "scripts" / "codex_marks.py",
        cache_path / "config" / "midjourney-v8.2-contract.json",
        cache_path / "config" / "gpt-image-model-families.json",
        cache_path / "config" / "seedream-model-capabilities.json",
    ]
    for skill_name in REQUIRED_SKILLS:
        required_files.extend(
            [
                cache_path / "skills" / skill_name / "SKILL.md",
                cache_path / "skills" / skill_name / "agents" / "openai.yaml",
            ]
        )
    for required_file in required_files:
        if not required_file.is_file():
            raise RuntimeError(f"Installed plugin cache is missing {required_file}.")

    try:
        manifest = json.loads((cache_path / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8"))
        mcp_config = json.loads((cache_path / ".mcp.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError(f"Installed plugin cache metadata is invalid: {cache_path}") from error

    if manifest.get("mcpServers") != "./.mcp.json":
        raise RuntimeError(f"Installed plugin manifest does not point to ./.mcp.json: {cache_path}")
    if manifest.get("skills") != "./skills/":
        raise RuntimeError(f"Installed plugin manifest does not point to ./skills/: {cache_path}")
    default_prompts = manifest.get("interface", {}).get("defaultPrompt")
    if not isinstance(default_prompts, list) or len(default_prompts) > MAX_DEFAULT_PROMPTS:
        raise RuntimeError(
            f"Installed plugin has more than {MAX_DEFAULT_PROMPTS} supported default prompts: {cache_path}"
        )
    server = mcp_config.get("mcpServers", {}).get("Fmage")
    expected_server = {
        "command": "node",
        "args": ["./mcp/server.mjs"],
        "cwd": ".",
        "env": codex_mcp_env(),
    }
    if server != expected_server:
        raise RuntimeError(
            f"Installed Fmage MCP registration is invalid: {cache_path / '.mcp.json'}. "
            "Run the refresh without --check so the plugin names its Codex data directory."
        )

    for skill_name, allow_implicit in REQUIRED_SKILLS.items():
        metadata_path = cache_path / "skills" / skill_name / "agents" / "openai.yaml"
        metadata = metadata_path.read_text(encoding="utf-8")
        expected_value = "true" if allow_implicit else "false"
        if f"allow_implicit_invocation: {expected_value}" not in metadata:
            raise RuntimeError(f"Skill {skill_name} has an unexpected invocation policy: {metadata_path}")

    verify_mcp_handshake(cache_path / "mcp" / "server.mjs", codex_mcp_env())


def verify_plugin(cli: Path, marketplace: str) -> Path:
    payload = plugin_list(cli)
    expected_id = f"{PLUGIN_NAME}@{marketplace}"
    records = payload.get("installed")
    if not isinstance(records, list):
        raise RuntimeError("Codex plugin list has no installed plugin array.")
    record = next(
        (item for item in records if isinstance(item, dict) and item.get("pluginId") == expected_id),
        None,
    )
    expected_version = source_version()
    if not isinstance(record, dict):
        raise RuntimeError(f"Plugin {expected_id} is not installed.")
    if record.get("version") != expected_version:
        raise RuntimeError(
            f"Plugin {expected_id} has version {record.get('version')!r}; expected {expected_version!r}."
        )
    if record.get("installed") is not True or record.get("enabled") is not True:
        raise RuntimeError(f"Plugin {expected_id} is not both installed and enabled.")
    cache_path = cache_path_for_version(marketplace, expected_version)
    verify_cached_plugin(cache_path)
    return cache_path


def refresh_plugin(*, check_only: bool) -> None:
    cli = resolve_codex_cli()
    marketplace = resolve_marketplace(cli)
    if check_only:
        cache_path = verify_plugin(cli, marketplace)
        print(
            f"Plugin is current, enabled, and MCP-verified: {PLUGIN_NAME}@{marketplace} "
            f"{source_version()} ({cache_path})"
        )
        return

    records = plugin_list(cli).get("installed", [])
    active = next((r for r in records if r.get("pluginId") == f"{PLUGIN_NAME}@{marketplace}"), {})
    old_version = active.get("version", "")
    source = active.get("source", {})
    if source.get("source") != "local" or Path(source.get("path", "")).resolve() != PLUGIN_ROOT.resolve():
        raise RuntimeError("Installed local marketplace source does not resolve to this plugin repository.")
    print(f"Refreshing {PLUGIN_NAME}@{marketplace}: installed={old_version}, source={source_version()}, enabled={active.get('enabled')}")
    bump_cachebuster()

    old_token = old_version.rsplit(".", 1)[-1]
    new_token = source_version().rsplit(".", 1)[-1]
    if old_token.isdigit() and len(old_token) == 14 and new_token <= old_token:
        next_time = max(datetime.strptime(old_token, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc) + timedelta(seconds=1), datetime.now(timezone.utc))
        bump_cachebuster(next_time.strftime("%Y%m%d%H%M%S"))
    if old_version and source_version().split("+", 1)[-1] <= old_version.split("+", 1)[-1]:
        raise RuntimeError("Target cachebuster must be newer than the installed version.")

    install = run_command([str(cli), "plugin", "add", f"{PLUGIN_NAME}@{marketplace}"])
    require_success(install, "reinstalling plugin")
    configure_codex_data_home(cache_path_for_version(marketplace, source_version()))
    cache_path = verify_plugin(cli, marketplace)
    print(
        f"Plugin refreshed, enabled, and MCP-verified: {PLUGIN_NAME}@{marketplace} "
        f"{source_version()} ({cache_path})"
    )
    print("Start a new Codex task so Codex reloads the updated skill and MCP catalogs.")


def refresh_config(*, config: str | None, check_only: bool) -> None:
    command = [sys.executable, str(PLUGIN_ROOT / "scripts" / "migrate_local_config.py")]
    if config:
        command.extend(["--config", config])
    if check_only:
        command.append("--check")
    result = run_command(command)
    if check_only and result.returncode == 1:
        raise RuntimeError("Local Fmage configuration needs migration.")
    require_success(result, "migrating local Fmage configuration")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", help="Path to the local providers.json")
    parser.add_argument("--check", action="store_true", help="Only verify local runtime state")
    parser.add_argument("--skip-plugin", action="store_true")
    parser.add_argument("--skip-config", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not args.skip_config:
        refresh_config(config=args.config, check_only=args.check)
    if not args.skip_plugin:
        refresh_plugin(check_only=args.check)
    from harness_plugins import refresh_registered
    refresh_registered(check_only=args.check)
    print("Fmage local runtime refresh complete.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error
