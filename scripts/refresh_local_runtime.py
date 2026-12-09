#!/usr/bin/env python3
"""Refresh the local Fmage plugin and provider configuration (Windows / macOS)."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from runtime_store import (  # noqa: E402
    EXPECTED_MCP_TOOL_NAMES,
    is_executable_file,
    is_macos,
    is_windows,
    primary_host_for_platform,
    probe_python_executable,
    prune_unused_runtimes,
    resolve_node_executable,
    resolve_python_executable,
    stage_runtime_version,
    verify_mcp_end_to_end,
)


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_NAME = "fmage"
DEFAULT_MARKETPLACE = "personal"
MAX_DEFAULT_PROMPTS = 3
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


def codex_home_dir() -> Path:
    configured = os.environ.get("CODEX_HOME", "").strip()
    return Path(configured).expanduser() if configured else Path.home() / ".codex"


def dsh_data_home() -> Path:
    configured = os.environ.get("DSH_HOME", "").strip()
    base = Path(configured).expanduser() if configured else Path.home() / ".dsh"
    return base / "fmage"


def find_codex_cli() -> Path | None:
    configured = os.environ.get("FMAGE_CODEX_CLI", "").strip()
    if configured:
        candidate = Path(configured).expanduser()
        if not is_executable_file(candidate):
            raise RuntimeError(f"Configured FMAGE_CODEX_CLI is missing or not executable: {candidate}")
        return candidate

    codex_home = codex_home_dir()
    candidates: list[Path | None] = []
    if is_windows():
        candidates.append(codex_home / "plugins" / ".plugin-appserver" / "codex.exe")
    else:
        candidates.append(codex_home / "plugins" / ".plugin-appserver" / "codex")
        if is_macos():
            candidates.extend([
                Path("/Applications/Codex.app/Contents/Resources/codex"),
                Path.home() / "Applications" / "Codex.app" / "Contents" / "Resources" / "codex",
                Path("/opt/homebrew/bin/codex"),
                Path("/usr/local/bin/codex"),
            ])
    found = shutil.which("codex")
    if found:
        candidates.append(Path(found))
    for candidate in candidates:
        if candidate and is_executable_file(candidate):
            return candidate
    return None


def resolve_codex_cli() -> Path:
    cli = find_codex_cli()
    if cli is not None:
        return cli
    binary = "codex.exe" if is_windows() else "codex"
    raise RuntimeError(
        f"No user-writable Codex CLI was found. Set FMAGE_CODEX_CLI to the app-server {binary}."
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


def _semver_core(version: str) -> tuple[int, int, int] | None:
    core = version.split("+", 1)[0].split("-", 1)[0].strip()
    parts = core.split(".")
    if len(parts) != 3 or not all(part.isdigit() for part in parts):
        return None
    return (int(parts[0]), int(parts[1]), int(parts[2]))


def _resolved_base_version(manifest_base: str) -> str:
    pkg_path = PLUGIN_ROOT / "package.json"
    if not pkg_path.is_file():
        return manifest_base
    try:
        pkg_version = str(json.loads(pkg_path.read_text(encoding="utf-8")).get("version", "")).split("+", 1)[0].strip()
    except (OSError, ValueError):
        return manifest_base
    pkg_core = _semver_core(pkg_version)
    manifest_core = _semver_core(manifest_base)
    if pkg_core is not None and manifest_core is not None and pkg_core > manifest_core:
        return pkg_version
    return manifest_base


def compute_next_version(old_version: str = "", timestamp: str | None = None) -> str:
    manifest_path = PLUGIN_ROOT / ".codex-plugin" / "plugin.json"
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    base_version = str(payload.get("version", "")).split("+", 1)[0]
    if not base_version:
        raise RuntimeError(f"Plugin manifest has no usable version: {manifest_path}")
    base_version = _resolved_base_version(base_version)
    stamp = timestamp or datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    old_token = old_version.rsplit(".", 1)[-1] if old_version else ""
    if timestamp is None and old_token.isdigit() and len(old_token) == 14 and stamp <= old_token:
        next_time = max(
            datetime.strptime(old_token, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc) + timedelta(seconds=1),
            datetime.now(timezone.utc),
        )
        stamp = next_time.strftime("%Y%m%d%H%M%S")
    return f"{base_version}+codex.{stamp}"


def bump_cachebuster(timestamp: str | None = None) -> None:
    """Set version to <base>+codex.<UTC stamp> so the plugin cache refreshes."""
    manifest_path = PLUGIN_ROOT / ".codex-plugin" / "plugin.json"
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    base_version = str(payload.get("version", "")).split("+", 1)[0]
    if not base_version:
        raise RuntimeError(f"Plugin manifest has no usable version: {manifest_path}")
    base_version = _resolved_base_version(base_version)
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
        codex_home_dir()
        / "plugins"
        / "cache"
        / marketplace
        / PLUGIN_NAME
        / version
    )


def codex_data_home() -> Path:
    """The Codex host's own Fmage data directory; CODEX_HOME relocates it."""
    return codex_home_dir() / "fmage"


def codex_mcp_env(*, python_executable: Path | None = None, runtime_dir: Path | None = None) -> dict[str, str]:
    home = codex_data_home()
    env = {"FMAGE_DATA_HOME": str(home), "FMAGE_CODEX_SESSIONS": str(home.parent / "sessions")}
    if python_executable is not None:
        env["FMAGE_PYTHON"] = str(python_executable)
    if runtime_dir is not None:
        env["FMAGE_RUNTIME_DIR"] = str(runtime_dir)
    return env


def configure_codex_data_home(
    cache_path: Path,
    *,
    runtime_dir: Path | None = None,
    node_executable: Path | None = None,
    python_executable: Path | None = None,
) -> None:
    """Configure the installed Codex plugin's .mcp.json with host-resolved paths and versioned runtime."""
    path = cache_path / ".mcp.json"
    payload = json.loads(path.read_text(encoding="utf-8"))
    server = payload.setdefault("mcpServers", {}).setdefault("Fmage", {})
    if node_executable is not None:
        server["command"] = str(node_executable)
    else:
        server.setdefault("command", "node")
    if runtime_dir is not None:
        server["args"] = [str(runtime_dir / "mcp" / "server.mjs")]
        server["cwd"] = str(runtime_dir)
    else:
        server.setdefault("args", ["./mcp/server.mjs"])
        server.setdefault("cwd", ".")
    server.setdefault("env", {}).update(
        codex_mcp_env(python_executable=python_executable, runtime_dir=runtime_dir)
    )
    normalized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    if path.read_text(encoding="utf-8") != normalized:
        path.write_text(normalized, encoding="utf-8", newline="\n")


def _resolve_registered_mcp_launch(cache_path: Path, server: dict[str, Any]) -> tuple[list[str], Path, dict[str, str]]:
    if not isinstance(server, dict):
        raise RuntimeError(f"Installed Fmage MCP registration is missing server entry: {cache_path / '.mcp.json'}")
    raw_command = server.get("command")
    raw_args = server.get("args")
    raw_cwd = server.get("cwd")
    raw_env = server.get("env")
    if not isinstance(raw_command, str) or not raw_command.strip():
        raise RuntimeError(f"Installed Fmage MCP registration has invalid command: {cache_path / '.mcp.json'}")
    if not isinstance(raw_args, list) or not raw_args or not all(isinstance(a, str) and a.strip() for a in raw_args):
        raise RuntimeError(f"Installed Fmage MCP registration has invalid args: {cache_path / '.mcp.json'}")
    if not isinstance(raw_cwd, str) or not raw_cwd.strip():
        raise RuntimeError(f"Installed Fmage MCP registration has invalid cwd: {cache_path / '.mcp.json'}")
    if not isinstance(raw_env, dict):
        raise RuntimeError(f"Installed Fmage MCP registration is missing env: {cache_path / '.mcp.json'}")

    required_env = codex_mcp_env()
    for key, expected_value in required_env.items():
        if raw_env.get(key) != expected_value:
            raise RuntimeError(
                f"Installed Fmage MCP registration has unexpected {key} in {cache_path / '.mcp.json'}. "
                "Run the refresh without --check so the plugin names its Codex data directory."
            )

    cwd_path = Path(raw_cwd)
    if not cwd_path.is_absolute():
        cwd_path = (cache_path / cwd_path).resolve()
    if not cwd_path.is_dir():
        raise RuntimeError(f"Installed Fmage MCP working directory does not exist: {cwd_path}")

    entry_path = Path(raw_args[0])
    if not entry_path.is_absolute():
        entry_path = (cwd_path / entry_path).resolve()
    if not entry_path.is_file():
        raise RuntimeError(f"Installed Fmage MCP entry script does not exist: {entry_path}")

    if raw_command == "node":
        command_exe = str(resolve_node_executable())
    else:
        command_path = Path(raw_command)
        if not is_executable_file(command_path):
            raise RuntimeError(f"Installed Fmage MCP Node executable is missing or not executable: {command_path}")
        command_exe = str(command_path)

    configured_python = raw_env.get("FMAGE_PYTHON")
    if isinstance(configured_python, str) and configured_python.strip():
        py_path = Path(configured_python.strip())
        if probe_python_executable(py_path) is None:
            raise RuntimeError(f"Installed Fmage MCP Python executable is missing or unusable: {py_path}")

    env = {str(k): str(v) for k, v in raw_env.items()}
    return [command_exe, *raw_args], cwd_path, env


def verify_mcp_handshake(server_path: Path, env: dict[str, str] | None = None) -> dict[str, Any]:
    """Run full offline MCP verification (initialize, tools/list, status, text2img & edit dry-run)."""
    node = resolve_node_executable()
    merged_env = dict(env or {})
    if "FMAGE_PYTHON" not in merged_env:
        merged_env["FMAGE_PYTHON"] = str(resolve_python_executable())
    return verify_mcp_end_to_end(
        [str(node), str(server_path)],
        cwd=server_path.parents[1],
        env=merged_env,
        expected_tools=EXPECTED_MCP_TOOL_NAMES,
        label=f"Fmage MCP ({server_path})",
    )


def verify_cached_plugin(cache_path: Path) -> dict[str, Any]:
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
    command, cwd_path, env = _resolve_registered_mcp_launch(cache_path, server)

    for skill_name, allow_implicit in REQUIRED_SKILLS.items():
        metadata_path = cache_path / "skills" / skill_name / "agents" / "openai.yaml"
        metadata = metadata_path.read_text(encoding="utf-8")
        expected_value = "true" if allow_implicit else "false"
        if f"allow_implicit_invocation: {expected_value}" not in metadata:
            raise RuntimeError(f"Skill {skill_name} has an unexpected invocation policy: {metadata_path}")

    return verify_mcp_end_to_end(
        command,
        cwd=cwd_path,
        env=env,
        expected_tools=EXPECTED_MCP_TOOL_NAMES,
        label=f"Codex installed Fmage ({cache_path.name})",
    )


def verify_plugin(cli: Path, marketplace: str) -> tuple[Path, dict[str, Any]]:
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
    report = verify_cached_plugin(cache_path)
    return cache_path, report


def refresh_plugin(*, check_only: bool) -> None:
    cli = resolve_codex_cli()
    marketplace = resolve_marketplace(cli)
    if check_only:
        cache_path, report = verify_plugin(cli, marketplace)
        print(
            f"Plugin is current, enabled, and offline dry-run verified: {PLUGIN_NAME}@{marketplace} "
            f"{source_version()} (cache={cache_path}, runtime={report.get('plugin_root')}, "
            f"python={report.get('python_command')})"
        )
        return

    records = plugin_list(cli).get("installed", [])
    active = next((r for r in records if r.get("pluginId") == f"{PLUGIN_NAME}@{marketplace}"), {})
    old_version = active.get("version", "") if isinstance(active, dict) else ""
    source = active.get("source", {}) if isinstance(active, dict) else {}
    if active and (
        source.get("source") != "local" or Path(source.get("path", "")).resolve() != PLUGIN_ROOT.resolve()
    ):
        raise RuntimeError("Installed local marketplace source does not resolve to this plugin repository.")

    node_exe = resolve_node_executable()
    python_exe = resolve_python_executable()
    next_version = compute_next_version(old_version)
    if old_version and next_version.split("+", 1)[-1] <= old_version.split("+", 1)[-1]:
        raise RuntimeError("Target cachebuster must be newer than the installed version.")

    print(
        f"Refreshing {PLUGIN_NAME}@{marketplace}: installed={old_version or '(none)'}, "
        f"target={next_version}, enabled={active.get('enabled') if isinstance(active, dict) else None}"
    )

    # Phase 1: Stage into a version-isolated Fmage-managed runtime directory and
    # verify offline generate + local-image edit dry-run BEFORE switching Codex.
    staged_dir, staged_meta = stage_runtime_version(PLUGIN_ROOT, version=next_version)
    staged_env = codex_mcp_env(python_executable=python_exe, runtime_dir=staged_dir)
    try:
        verify_mcp_end_to_end(
            [str(node_exe), str(staged_dir / "mcp" / "server.mjs")],
            cwd=staged_dir,
            env=staged_env,
            expected_tools=EXPECTED_MCP_TOOL_NAMES,
            label=f"Codex staged runtime ({staged_meta['release_id']})",
        )
    except Exception:
        shutil.rmtree(staged_dir, ignore_errors=True)
        raise

    # Phase 2: Publish the new version into Codex; roll back plugin.json if install or verification fails.
    manifest_path = PLUGIN_ROOT / ".codex-plugin" / "plugin.json"
    previous_manifest = manifest_path.read_bytes()
    stamp = next_version.rsplit(".", 1)[-1]
    bump_cachebuster(stamp)
    try:
        install = run_command([str(cli), "plugin", "add", f"{PLUGIN_NAME}@{marketplace}"])
        require_success(install, "reinstalling plugin")
        configure_codex_data_home(
            cache_path_for_version(marketplace, source_version()),
            runtime_dir=staged_dir,
            node_executable=node_exe,
            python_executable=python_exe,
        )
        cache_path, report = verify_plugin(cli, marketplace)
    except Exception:
        manifest_path.write_bytes(previous_manifest)
        if old_version:
            run_command([str(cli), "plugin", "add", f"{PLUGIN_NAME}@{marketplace}"], capture_output=True)
        raise

    # Phase 3: Defer cleanup of older runtime directories that still have open chat leases.
    gc = prune_unused_runtimes(keep_ids={staged_meta["release_id"]}, max_keep_inactive=1)
    print(
        f"Plugin refreshed, enabled, and offline dry-run verified: {PLUGIN_NAME}@{marketplace} "
        f"{source_version()} (cache={cache_path}, runtime={staged_dir}, python={report.get('python_command')})"
    )
    if gc["in_use"]:
        print(
            "Preserved previous runtime directory(s) still used by open chats: "
            + ", ".join(gc["in_use"])
        )
    if gc["removed"]:
        print("Cleaned up unused previous runtime directory(s): " + ", ".join(gc["removed"]))
    print("Existing chats stay on their startup runtime; new Codex chats will use the updated version.")


def refresh_config(
    *,
    config: str | None,
    check_only: bool,
    hosts: list[str] | None = None,
) -> None:
    explicit = (config or os.environ.get("FMAGE_CONFIG", "")).strip()
    if explicit:
        targets = [(Path(explicit).expanduser(), False)]
    else:
        selected = hosts or ["codex"]
        targets = []
        seen: set[str] = set()
        for host in selected:
            path = (dsh_data_home() if host == "deepseek" else codex_data_home()) / "providers.json"
            key = str(path.resolve())
            if key not in seen:
                seen.add(key)
                targets.append((path, True))

    for target_path, if_exists in targets:
        command = [
            sys.executable,
            str(PLUGIN_ROOT / "scripts" / "migrate_local_config.py"),
            "--config",
            str(target_path),
        ]
        if check_only:
            command.append("--check")
        if if_exists:
            command.append("--if-exists")
        result = run_command(command)
        if check_only and result.returncode == 1:
            raise RuntimeError(f"Local Fmage configuration needs migration: {target_path}")
        require_success(result, f"migrating local Fmage configuration ({target_path})")


def _resolve_target_hosts(host_arg: str, *, skip_plugin: bool) -> list[str]:
    from harness_plugins import state_path as deepseek_state_path

    has_deepseek = deepseek_state_path().is_file()
    has_codex = find_codex_cli() is not None

    if host_arg == "codex":
        return ["codex"]
    if host_arg == "deepseek":
        return ["deepseek"]
    if host_arg == "all":
        return ["deepseek", "codex"] if primary_host_for_platform() == "deepseek" else ["codex", "deepseek"]

    # host_arg == "auto": honor platform preference (Windows -> DeepSeek primary; macOS -> Codex primary),
    # and include both hosts whenever both are present on this machine.
    ordered: list[str] = []
    if primary_host_for_platform() == "deepseek":
        if has_deepseek:
            ordered.append("deepseek")
        if has_codex and not skip_plugin:
            ordered.append("codex")
    else:
        if has_codex and not skip_plugin:
            ordered.append("codex")
        if has_deepseek:
            ordered.append("deepseek")
    if not ordered:
        # Preserve explicit error when neither host is detected.
        ordered.append(primary_host_for_platform())
    return ordered


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", help="Path to the local providers.json")
    parser.add_argument("--check", action="store_true", help="Only verify local runtime state")
    parser.add_argument(
        "--host",
        choices=("auto", "all", "codex", "deepseek"),
        default="auto",
        help="Target host(s). Default auto prefers DeepSeek Desktop on Windows and Codex on macOS, syncing any installed hosts.",
    )
    parser.add_argument("--skip-plugin", action="store_true")
    parser.add_argument("--skip-config", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    hosts = _resolve_target_hosts(args.host, skip_plugin=args.skip_plugin)
    if not args.skip_config:
        refresh_config(config=args.config, check_only=args.check, hosts=hosts)
    if "codex" in hosts and not args.skip_plugin:
        refresh_plugin(check_only=args.check)
    if "deepseek" in hosts:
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
