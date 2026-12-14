"""Build the private DeepSeek Desktop plugin from the Fmage repository."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from runtime_store import (  # noqa: E402
    EXPECTED_MCP_TOOL_NAMES,
    active_jobs_running,
    fmage_local_root,
    is_executable_file,
    normalize_file_dependency_path,
    prune_unused_runtimes,
    resolve_node_executable,
    resolve_python_executable,
    stage_runtime_version,
    verify_mcp_end_to_end,
    write_runtime_target,
)

ROOT = Path(__file__).resolve().parents[1]
DESKTOP_SOURCE = ROOT / 'adapters/deepseek'
CATALOG = json.loads((DESKTOP_SOURCE / 'skills.json').read_text(encoding='utf-8'))
SKILLS = tuple(skill['name'] for skill in CATALOG)
DESCRIPTIONS = {skill['name']: skill['description'] for skill in CATALOG}
EXPLICIT_ONLY_SKILLS = frozenset(skill['name'] for skill in CATALOG if not skill['modelInvocable'])
SKILL_REPLACEMENTS = json.loads((DESKTOP_SOURCE / 'skill-text/replacements.json').read_text(encoding='utf-8'))
RUNTIME_SCRIPTS = (
    "banana_models.py", "gemini_generate_content_transport.py",
    "midjourney_transport.py", "transport_common.py",
    "openai_images_transport.py", "openai_images_async_transport.py",
    "seedream_models.py", "seedream_transport.py",
    # OpenAI-compatible Seedream relay protocol, separate from GPT Image capabilities.
    "seedream_images_transport.py", "seedream_images_async_transport.py",
    # Matches sidebar annotations to a host-normalized copy of the upload.
    "image_fingerprint.py",
    # Swaps that copy for the original the composer uploaded.
    "original_restore.py",
)
CONFIG_FILES = ("providers.example.json", "workflows.example.json", "midjourney-v8.2-contract.json", "banana-model-capabilities.json", "gpt-image-model-families.json", "seedream-model-capabilities.json")
# Harness checks dsh peers with includePrerelease=True. Keep the oldest
# supported runtime as the floor, allowing future releases and prereleases.
DEEPSEEK_PEER_VERSIONS = ">=0.2.0-rc.2"
# The server lists eleven tools: trace_image_job_plan and probe_image_generation
# stay callable by name but are no longer part of the advertised surface.
MCP_TOOL_COUNT = 11


def local_root() -> Path:
    return fmage_local_root()


def deepseek_runtime_target_path() -> Path:
    return local_root() / "deepseek" / "runtime-target.json"


def state_path() -> Path:
    return local_root() / "harness-installations.json"


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def atomic_write(path: Path, data: bytes) -> None:
    if path.is_file() and path.read_bytes() == data:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".fmage-tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)


def json_bytes(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def adapt(text: str) -> str:
    for source, desktop in SKILL_REPLACEMENTS:
        text = text.replace(source, desktop)
    return text


def skill_text(name: str) -> str:
    source = (ROOT / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
    match = re.match(r"---\r?\n.*?\r?\n---\r?\n", source, re.S)
    if not match:
        raise ValueError(f"Missing skill frontmatter: {name}")
    body = adapt(source[match.end():])
    prelude = (DESKTOP_SOURCE / 'skill-text/prelude.md').read_text(encoding='utf-8') + '\n'
    # Annotations exist only with the Desktop sidebar, so their rules ship here.
    annotations = ROOT / "adapters/deepseek/skill-annotations" / f"{name}.md"
    if annotations.is_file():
        prelude += annotations.read_text(encoding="utf-8") + "\n"
    if name == "fmage-image-regression":
        body = (DESKTOP_SOURCE / 'skill-text/image-regression.md').read_text(encoding='utf-8')
    return (
        f"---\nname: {name}\ndescription: {json.dumps(DESCRIPTIONS[name], ensure_ascii=False)}\n"
        f"user-invocable: true\ndisable-model-invocation: {'true' if name in EXPLICIT_ONLY_SKILLS else 'false'}\n"
        f"---\n\n{prelude}{body}"
    )


def payload(*, npm_version: str | None = None) -> dict[str, bytes]:
    if npm_version is not None and not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", npm_version):
        raise ValueError("npm release version must be a stable X.Y.Z without leading zeroes")
    files: dict[str, bytes] = {}
    for directory, names in (("mcp", ("server.mjs", "workflows.mjs", "timeout-policy.mjs", "retry-policy.mjs", "seedream-models.mjs")),
                             ("scripts", RUNTIME_SCRIPTS), ("config", CONFIG_FILES)):
        for name in names:
            files[f"{directory}/{name}"] = (ROOT / directory / name).read_bytes()
    files["skills/fmage-image-regression/scripts/degrade_image.py"] = (ROOT / "skills/fmage-image-regression/scripts/degrade_image.py").read_bytes()
    for name in SKILLS:
        files[f"skills/{name}/SKILL.md"] = skill_text(name).encode("utf-8")
        for path in sorted((ROOT / "skills" / name / "references").glob("*.md")):
            files[f"skills/{name}/references/{path.name}"] = adapt(path.read_text(encoding="utf-8")).encode("utf-8")
    version = npm_version if npm_version is not None else read_json(ROOT / ".codex-plugin/plugin.json")["version"]
    manifest = {
        "name": "dsh-fmage", "version": version,
        "description": "Fmage：图片生成、直传生图、Fmage SD分层、SVG 与 GIF 生成、图片退步、RunningHub 工作流与配置；DeepSeek Harness 桌面版专用。",
        "type": "module", "main": "index.mjs",
        "exports": {".": "./index.mjs", "./client": "./client.js", "./package.json": "./package.json"},
        # dsh.client publishes the settings page into the Desktop/Web client module graph.
        "dsh": {"bundle": {"patch": "./cordis.patch.yml"}, "client": {"platform": "web"}},
        "peerDependencies": {
            "@deepseek-ai/dsh-skill": DEEPSEEK_PEER_VERSIONS,
            "@deepseek-ai/dsh-mcp-client": DEEPSEEK_PEER_VERSIONS,
            "@deepseek-ai/dsh-attachment-local": DEEPSEEK_PEER_VERSIONS,
            "@deepseek-ai/cordis": "~4.0.4",
        },
        "peerDependenciesMeta": {"@deepseek-ai/dsh-attachment-local": {"optional": True}},
    }
    files["cordis.patch.yml"] = (ROOT / 'cordis.patch.yml').read_bytes()
    for name in ("index.mjs", "runtime-receipt.mjs", "config-api.mjs", "annotation-api.mjs", "originals-api.mjs", "client.js"):
        files[name] = (ROOT / "adapters/deepseek" / name).read_bytes()
    files["catalog.json"] = json_bytes(CATALOG)
    files["desktop-python.mjs"] = (ROOT / "adapters/deepseek/desktop-python.mjs").read_bytes()
    launcher = "adapters/launch.mjs" if npm_version is None else "adapters/deepseek/npm-launch.mjs"
    files["mcp/launch.mjs"] = (ROOT / launcher).read_bytes()
    if npm_version is not None:
        # Cordis is supplied by the host (4.1.x on current Desktop); do not install
        # a second Host framework or run any package installation scripts.
        manifest["peerDependencies"]["@deepseek-ai/cordis"] = "^4.0.4"
        manifest["engines"] = {"dsh": DEEPSEEK_PEER_VERSIONS}
        manifest["publishConfig"] = {"access": "public", "registry": "https://registry.npmjs.org/"}
        manifest["repository"] = {"type": "git", "url": "git+https://github.com/lhc1119692022/fmage.git"}
        manifest["icon"] = "./icon.svg"
        manifest["exports"].update({"./icon": "./icon.svg", "./locale/*.json": "./locale/*.json"})
        files["icon.svg"] = (ROOT / "assets/fmage-icon.svg").read_bytes()
        for lang in ("en", "zh"):
            locale_file = f"locale/{lang}.json"
            files[locale_file] = (ROOT / locale_file).read_bytes()
        files["README.md"] = (
            "# Fmage for DeepSeek Harness Desktop\n\n"
            "在插件管理器的「添加插件」中输入 `dsh-fmage`；也可以使用 `github:lhc1119692022/fmage`。然后在 Fmage 设置中配置自己的提供商和 API Key。"
            "运行 Python 图像工具时优先使用桌面版附带的 Python；若宿主未提供，请安装 Python 3 并按需安装 Pillow。"
            "遇到新版提醒，可卸载插件并按原方式重新安装。提供商配置独立于安装目录。\n\n"
            "Install `dsh-fmage` from Plugins → Add plugin (or use `github:lhc1119692022/fmage`). Configure your own provider and API key in Fmage settings. "
            "Desktop’s bundled Python is preferred. If unavailable, install Python 3; some features require Pillow. "
            "For a newer release, remove and reinstall the same way. Provider settings are stored outside the package.\n"
        ).encode("utf-8")
        manifest["files"] = sorted([*files, ".fmage-build.json"])
    files["package.json"] = json_bytes(manifest)
    digest = hashlib.sha256()
    for name, data in sorted(files.items()):
        digest.update(name.encode() + b"\0" + data)
    # Record the owned paths so a later build can delete files it stops shipping.
    files[".fmage-build.json"] = json_bytes({
        "host": "deepseek", "version": version, "sha256": digest.hexdigest(), "files": sorted(files),
        **({"distribution": "npm"} if npm_version is not None else {}),
    })
    return files


def stale_payload(files: dict[str, bytes], target: Path) -> list[str]:
    """Files this payload owned before and no longer ships."""
    try:
        previous = read_json(target / ".fmage-build.json").get("files")
    except (OSError, ValueError):
        previous = None
    # Markers written before the file list existed fall back to the scripts it owned.
    owned = {name for name in previous if isinstance(name, str)} if isinstance(previous, list) else {
        f"scripts/{path.name}" for path in (target / "scripts").glob("*.py")
    }
    return sorted(name for name in owned if name not in files and (target / name).is_file())


def sync_payload(files: dict[str, bytes], target: Path, check: bool = False) -> list[str]:
    changed = [name for name, data in files.items() if not (target / name).is_file() or (target / name).read_bytes() != data]
    stale = stale_payload(files, target)
    if not check:
        # Drop retired files first so a removed module cannot linger in an installed copy.
        for name in stale:
            (target / name).unlink(missing_ok=True)
        # The marker is published last; watchers never see a partially written skill.
        for name in changed:
            if name != ".fmage-build.json":
                atomic_write(target / name, files[name])
        atomic_write(target / ".fmage-build.json", files[".fmage-build.json"])
    return changed + stale


def build_archive(files: dict[str, bytes], out: Path) -> Path:
    version = json.loads(files[".fmage-build.json"])["version"]
    out.mkdir(parents=True, exist_ok=True)
    path = out / f"dsh-fmage-{version}.tgz"
    temporary = path.with_name(path.name + ".fmage-tmp")
    with tarfile.open(temporary, "w:gz") as archive:
        for name, data in sorted(files.items()):
            info = tarfile.TarInfo(f"package/{name}")
            info.size = len(data)
            info.mode = 0o644
            archive.addfile(info, io.BytesIO(data))
    os.replace(temporary, path)
    return path


def verify_archive(files: dict[str, bytes], directory: Path) -> None:
    version = json.loads(files[".fmage-build.json"])["version"]
    path = directory / f"dsh-fmage-{version}.tgz"
    with tarfile.open(path) as archive:
        actual = {entry.name.removeprefix("package/"): archive.extractfile(entry).read() for entry in archive.getmembers() if entry.isfile()}
    if actual != files:
        raise RuntimeError(f"Package content differs from the current source: {path}")


def jsonc_clean(text: str) -> str:
    # Preserve offsets for edits that retain unrelated comments and formatting.
    pattern = r'"(?:\\.|[^"\\])*"|//[^\r\n]*|/\*[\s\S]*?\*/'
    clean = re.sub(pattern, lambda m: m[0] if m[0].startswith('"') else re.sub(r'[^\r\n]', ' ', m[0]), text)
    return re.sub(r'"(?:\\.|[^"\\])*"|,(\s*[}\]])', lambda m: ' ' + m[1] if m[1] else m[0], clean)


def set_jsonc_fields(path: Path, fields: dict) -> None:
    text = path.read_text(encoding="utf-8-sig") if path.exists() else "{}\n"
    for key, value in fields.items():
        clean = jsonc_clean(text)
        obj = json.loads(clean)
        if key in obj and obj[key] == value:
            continue
        decoder = json.JSONDecoder()
        pos = clean.index("{") + 1
        found = False
        while True:
            while pos < len(clean) and clean[pos] in " \r\n\t,":
                pos += 1
            if clean[pos] == "}":
                break
            field, end = decoder.raw_decode(clean, pos)
            pos = end
            while clean[pos] in " \r\n\t:":
                pos += 1
            _, end = decoder.raw_decode(clean, pos)
            if field == key:
                text = text[:pos] + json.dumps(value, ensure_ascii=False, indent=4) + text[end:]
                found = True
                break
            pos = end
        if not found:
            start = clean.index("{") + 1
            entry = "\n    " + json.dumps(key) + ": " + json.dumps(value, ensure_ascii=False, indent=4)
            text = text[:start] + entry + ("," if obj else "") + "\n" + text[start:]
    atomic_write(path, text.encode("utf-8"))


def backup(path: Path, root: Path) -> None:
    if path.is_file():
        target = root / (hashlib.sha256(str(path).encode()).hexdigest()[:12] + "-" + path.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)


def clean_legacy(backup_root: Path) -> list[str]:
    removed = []
    shared = Path.home() / ".agents/skills"
    for name in SKILLS:
        directory = shared / name
        skill = directory / "SKILL.md"
        if not skill.is_file():
            continue
        if directory.is_symlink() or directory.resolve().parent != shared.resolve():
            raise RuntimeError(f"Refusing to move unexpected shared skill path: {directory}")
        if "# Fmage VS Code adapter" not in skill.read_text(encoding="utf-8"):
            raise RuntimeError(f"Shared skill is not the known Fmage adapter; preserved: {directory}")
        target = backup_root / "shared-skills" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(directory), str(target))
        removed.append(str(directory))
    return removed


def retire_vscode(state: dict, backup_root: Path) -> list[str]:
    """Archive the retired VS Code agent plugin and drop its settings entry."""
    settings = state.get("hosts", {}).pop("vscode", None)
    removed: list[str] = []
    if not isinstance(settings, dict) or not settings.get("path"):
        return removed
    target = Path(settings["path"])
    if target.is_dir():
        archived = backup_root / "vscode-agent-plugin"
        archived.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(target), str(archived))
        removed.append(f"{target} -> {archived}")
    user_settings = target.parents[1] / "settings.json"
    if user_settings.is_file():
        config = json.loads(jsonc_clean(user_settings.read_text(encoding="utf-8-sig")))
        locations = config.get("chat.pluginLocations")
        if isinstance(locations, dict) and target.as_posix() in locations:
            del locations[target.as_posix()]
            backup(user_settings, backup_root)
            set_jsonc_fields(user_settings, {"chat.pluginLocations": locations})
            removed.append(f"{user_settings}#chat.pluginLocations")
    return removed


def _is_junction(path: Path) -> bool:
    check = getattr(path, "is_junction", None)
    return bool(check()) if callable(check) else False


def deepseek_installation_errors(files: dict[str, bytes], profile: Path, package: Path) -> list[str]:
    config = read_json(profile / "package.json")
    installed = profile / "node_modules/dsh-fmage"
    failures = []
    if "dsh-fmage" not in config.get("dsh", {}).get("profile", {}).get("bundles", []):
        failures.append("DeepSeek Desktop bundle is not enabled")
    spec = config.get("dependencies", {}).get("dsh-fmage", "")
    spec_path = normalize_file_dependency_path(spec)
    exact_match = spec.replace("\\", "/") == "file:" + package.as_posix()
    resolved_match = spec_path is not None and spec_path == package.resolve()
    if not (exact_match or resolved_match):
        failures.append("DeepSeek Desktop must use the current private TGZ dependency, not link:")
    if installed.is_symlink() or _is_junction(installed) or installed.resolve() != installed.absolute():
        failures.append("DeepSeek Desktop requires a physical profile-local package; linked packages are not supported")
    elif sync_payload(files, installed, True):
        failures.append("DeepSeek Desktop installed package differs from the repository payload")
    return failures


@dataclass(frozen=True)
class DeepSeekRuntime:
    kind: str
    cli: list[str]
    probe: list[str]
    cwd: Path
    anchor: Path


def deepseek_runtime(settings: dict) -> DeepSeekRuntime:
    runtime = settings.get("runtime")
    if runtime is not None:
        if not isinstance(runtime, dict) or runtime.get("kind") != "source" or not runtime.get("root"):
            raise RuntimeError("DeepSeek runtime must declare kind=source and an explicit source root.")
        source = Path(runtime["root"]).expanduser().resolve()
        cli = source / "apps/cli/src/bin.ts"
        anchor = source / "apps/cli/package.json"
        for path in (cli, anchor, source / "node_modules/tsx/package.json",
                     source / "package.json", source / "node_modules/pnpm/package.json",
                     source / "node_modules/pnpm/bin/pnpm.cjs"):
            if not path.is_file():
                raise RuntimeError(f"DeepSeek source runtime dependency is missing: {path}")
        if read_json(anchor).get("name") != "@deepseek-ai/dsh":
            raise RuntimeError(f"DeepSeek source CLI manifest is invalid: {anchor}")
        manager = read_json(source / "package.json").get("packageManager", "")
        pnpm = read_json(source / "node_modules/pnpm/package.json")
        if pnpm.get("name") != "pnpm" or manager.split("+", 1)[0] != f"pnpm@{pnpm.get('version')}":
            raise RuntimeError("DeepSeek source pnpm must match the repository's packageManager pin.")
        node = shutil.which("node")
        if node is None:
            try:
                node = str(resolve_node_executable())
            except RuntimeError:
                node = None
        if node is None:
            raise RuntimeError("Node.js is required for the DeepSeek source runtime.")
        # Match the source launcher's cwd and tsx preload; never use a global dsh.
        command = [node, "--import", "tsx/esm"]
        return DeepSeekRuntime(
            "source", [*command, str(ROOT / "scripts/deepseek_source_cli.mjs"), str(source)],
            command, source, anchor,
        )

    cli = Path(settings.get("cli", ""))
    if not cli.is_file():
        raise RuntimeError(
            f"Registered DeepSeek Desktop CLI is missing: {cli}. "
            "For a source launcher, register its repository with --register-deepseek-source."
        )
    resolved_cli = cli.resolve()
    app_bundle = next((parent for parent in resolved_cli.parents if parent.name.endswith(".app")), None)
    if app_bundle is not None:
        resources = app_bundle / "Contents/Resources"
        macos_dir = app_bundle / "Contents/MacOS"
        executable = macos_dir / "DeepSeek Harness"
        if not executable.is_file() and macos_dir.is_dir():
            executable = next((p for p in sorted(macos_dir.iterdir()) if is_executable_file(p)), executable)
    else:
        resources = resolved_cli.parents[3]
        executable = resources.parent / "DeepSeek Harness.exe"
    unpacked_anchor = resources / "app/dsh/node_modules/@deepseek-ai/dsh/package.json"
    asar_anchor = resources / "app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json"
    if not executable.is_file() or not (unpacked_anchor.is_file() or (resources / "app.asar").is_file()):
        raise RuntimeError("Cannot locate the installed Desktop Electron runtime from its CLI")
    return DeepSeekRuntime(
        "electron", [str(cli)], [str(executable), "--expose-internals"], ROOT,
        unpacked_anchor if unpacked_anchor.is_file() else asar_anchor,
    )


def deepseek_environment(profile: Path, *, probe: bool = False, kind: str = "source") -> dict[str, str]:
    profile = profile.resolve()
    if profile.name != "desktop" or profile.parent.name != "profiles":
        raise RuntimeError(f"DeepSeek Fmage installation must target profiles/desktop: {profile}")
    environment = {**os.environ, "DSH_HOME": str(profile.parent.parent), "DSH_TELEMETRY_DISABLED": "1"}
    environment.pop("ELECTRON_RUN_AS_NODE", None)
    if probe and kind == "electron":
        environment["ELECTRON_RUN_AS_NODE"] = "1"
    return environment


def register_deepseek_source(source: Path) -> None:
    path = state_path()
    state = read_json(path)
    if Path(state["source"]).resolve() != ROOT.resolve():
        raise RuntimeError("Registered harness source differs from this repository.")
    settings = state["hosts"]["deepseek"]
    updated = {**settings, "runtime": {"kind": "source", "root": str(source.expanduser().resolve())}}
    updated.pop("cli", None)
    runtime = deepseek_runtime(updated)
    profile = Path(settings["profile"])
    deepseek_environment(profile)
    if not (profile / "package.json").is_file():
        raise RuntimeError(f"Existing Desktop profile is missing: {profile}")
    if settings == updated:
        print(f"DeepSeek source runtime already registered: {runtime.cwd}")
        return
    rollback = local_root() / "backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup(path, rollback)
    state["hosts"]["deepseek"] = updated
    atomic_write(path, json_bytes(state))
    print(f"DeepSeek source runtime registered: {runtime.cwd}; Desktop profile preserved: {profile}; backup: {rollback}")


def runtime_receipt(installed: Path) -> dict | None:
    """The live plugin's heartbeat record, or None when no host has it loaded."""
    try:
        loaded = read_json(installed / ".fmage-runtime.json")
    except (OSError, ValueError):
        return None
    try:
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(loaded["heartbeatAt"].replace("Z", "+00:00"))).total_seconds()
    except (KeyError, ValueError):
        return None
    return loaded if 0 <= age <= 15 else None


def wait_for(predicate, timeout: float, interval: float = 0.5) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def select_bundle(profile: Path, selected: bool) -> None:
    """Add or remove dsh-fmage in the profile's ordered bundle list."""
    path = profile / "package.json"
    config = read_json(path)
    bundles = config.setdefault("dsh", {}).setdefault("profile", {}).setdefault("bundles", [])
    if selected == ("dsh-fmage" in bundles):
        return
    if selected:
        bundles.append("dsh-fmage")
    else:
        bundles.remove("dsh-fmage")
    atomic_write(path, json_bytes(config))


def unload_deepseek_bundle(profile: Path, installed: Path, attempts: int = 3, per_attempt: float = 20) -> None:
    """Deselect the bundle until the running host has disposed it.

    HMR normally unloads within a couple of seconds, but a missed manifest
    notification leaves the old selection running. Cycling the selection emits
    a real bundle-list change each time, unlike rewriting the same deselection.
    """
    for attempt in range(1, attempts + 1):
        select_bundle(profile, False)
        if wait_for(lambda: runtime_receipt(installed) is None, per_attempt):
            return
        print(f"DeepSeek Desktop kept Fmage loaded after deselect (attempt {attempt}/{attempts}); cycling the bundle selection.")
        select_bundle(profile, True)
        wait_for(lambda: runtime_receipt(installed) is not None, per_attempt)
    raise RuntimeError(
        "DeepSeek Desktop did not unload Fmage after three deselections, so nothing was replaced; "
        f"quit the application and retry. Backup: {local_root() / 'backups'}")


def activate_deepseek_version(profile: Path, installed: Path, version: str, attempts: int = 2, per_attempt: float = 45) -> bool:
    """Wait for the running host to load the installed version, retriggering once if needed."""
    def active() -> bool:
        return (runtime_receipt(installed) or {}).get("version") == version

    if wait_for(active, per_attempt):
        return True
    for _ in range(attempts - 1):
        print("DeepSeek Desktop did not activate the installed version; cycling the bundle selection.")
        select_bundle(profile, False)
        wait_for(lambda: runtime_receipt(installed) is None, 20)
        select_bundle(profile, True)
        if wait_for(active, per_attempt):
            return True
    return False


def install_deepseek_hot(files: dict[str, bytes], profile: Path, runtime: DeepSeekRuntime, package: Path) -> str:
    """Replace a loaded plugin through the host's own hot-reload path.

    A running Desktop keeps the installed package open, so replacing the
    directory behind its back fails and its HMR ignores dependency-only
    manifest edits. Deselecting the bundle makes the host unload the plugin and
    disposes its MCP process, the CLI then installs and reselects it, and the
    host reloads the new files without a restart. Returns "hot" or "cold".
    """
    installed = profile / "node_modules/dsh-fmage"
    if runtime_receipt(installed) is None:
        return "cold"
    data_home = profile.resolve().parent.parent / "fmage"
    busy = active_jobs_running(data_home)
    if busy is not None:
        raise RuntimeError(
            f"An active Fmage image/workflow request is running in DeepSeek Desktop "
            f"(pid={busy.get('pid')}, active={busy.get('activeCount')}); "
            "wait for it to finish before hot-reloading so the request is not interrupted."
        )
    version = json.loads(files[".fmage-build.json"])["version"]
    rollback = local_root() / "backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    for name in ("package.json", "pnpm-lock.yaml", "cordis.patch.yml"):
        backup(profile / name, rollback)
    try:
        unload_deepseek_bundle(profile, installed)
        # The plugin's MCP child exits with its fiber; give the handle a moment to close.
        time.sleep(2)
        run_deepseek_pnpm(profile, runtime, package)
    finally:
        # Restore the selection even when the install failed, so Fmage keeps working;
        # the reselect is also what makes the running host reload the new files.
        try:
            select_bundle(profile, True)
        except (OSError, ValueError) as error:
            print(f"DeepSeek Desktop bundle reselection failed: {error}")
    if not activate_deepseek_version(profile, installed, version):
        raise RuntimeError(
            "DeepSeek Desktop installed the package but did not activate the new version; "
            f"quit the application and retry. Backup: {rollback}")
    failures = deepseek_installation_errors(files, profile, package)
    if failures:
        raise RuntimeError("; ".join(failures))
    return "hot"


def run_deepseek_pnpm(profile: Path, runtime: DeepSeekRuntime, package: Path) -> None:
    """Install the TGZ into the profile; `dsh plugin` forwards to pnpm and never selects bundles."""
    rollback = local_root() / "backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "cordis.patch.yml"):
        backup(profile / name, rollback)
    # Both Electron and source pnpm verify lockfiles against supply-chain
    # policies on existing profile dependencies, even when the Fmage tarball
    # is local. Prefer local cache while allowing missing registry metadata to
    # resolve; never disable policy checks or automatically retry failures.
    cache_policy = "--prefer-offline"
    result = subprocess.run([*runtime.cli, "plugin", "--profile", "desktop", "add",
                             "file:" + package.as_posix(), cache_policy, "--ignore-scripts"],
                            cwd=runtime.cwd, env=deepseek_environment(profile), check=False)
    if result.returncode:
        raise RuntimeError(f"DeepSeek Desktop TGZ installation failed (exit {result.returncode}); backup: {rollback}")


def install_deepseek(files: dict[str, bytes], profile: Path, runtime: DeepSeekRuntime, package: Path) -> None:
    if not deepseek_installation_errors(files, profile, package):
        return
    run_deepseek_pnpm(profile, runtime, package)
    failures = deepseek_installation_errors(files, profile, package)
    if failures:
        raise RuntimeError("; ".join(failures))


def verify_deepseek_loader(runtime: DeepSeekRuntime, profile: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="fmage-desktop-profile-") as temporary:
        environment = deepseek_environment(Path(temporary) / "profiles/desktop", probe=True, kind=runtime.kind)
        environment["FMAGE_CONFIG"] = str(Path(temporary) / "no-credentials.json")
        result = subprocess.run([
            *runtime.probe, str(ROOT / "tests/deepseek_profile_smoke.mjs"),
            str(runtime.anchor), str(profile), temporary,
        ], cwd=runtime.cwd, env=environment,
            capture_output=True, text=True, encoding="utf-8", timeout=45, check=False)
        if result.returncode or '"nativeProfileLoader":true' not in result.stdout:
            raise RuntimeError(f"DeepSeek native profile activation probe failed: {result.stderr or result.stdout}")
        print(f"DeepSeek {runtime.kind} isolated native profile activation verified: {len(SKILLS)} skills, {MCP_TOOL_COUNT} MCP tools (not the live desktop process)")
        graph_temp = Path(temporary) / "client-graph"
        graph = subprocess.run([
            *runtime.probe, str(ROOT / "tests/deepseek_client_graph.mjs"),
            str(runtime.anchor), str(profile), str(graph_temp),
        ], cwd=runtime.cwd, env=environment, capture_output=True, text=True, encoding="utf-8", timeout=45, check=False)
        if graph.returncode or '"clientModuleRow":"dsh-fmage"' not in graph.stdout:
            raise RuntimeError(f"DeepSeek settings page is not discovered by the client module graph: {graph.stderr or graph.stdout}")
        print("DeepSeek settings page verified: client module row dsh-fmage -> client.js")


def verify_deepseek_mcp_dry_run(installed: Path, *, node: Path | None = None, python: Path | None = None) -> dict:
    """Verify the installed DeepSeek Desktop launcher offline through generate + local edit dry-run."""
    node_exe = node or resolve_node_executable()
    python_exe = python or resolve_python_executable()
    launcher = installed / "mcp" / "launch.mjs"
    if not launcher.is_file():
        raise RuntimeError(f"Installed DeepSeek Desktop MCP launcher is missing: {launcher}")
    env = {"FMAGE_SIDEBAR": "1", "FMAGE_PYTHON": str(python_exe)}
    report = verify_mcp_end_to_end(
        [str(node_exe), str(launcher)],
        cwd=installed,
        env=env,
        expected_tools=EXPECTED_MCP_TOOL_NAMES,
        label=f"DeepSeek installed Fmage ({installed.name})",
    )
    print(
        f"DeepSeek Desktop offline dry-run verified: text2img + local-image edit "
        f"(runtime={report.get('plugin_root')}, python={report.get('python_command')})"
    )
    return report


def deepseek_runtime_status(installed: Path, files: dict[str, bytes]) -> str:
    marker = installed / ".fmage-runtime.json"
    if not marker.is_file():
        return "NOT verified: no successful activation receipt"
    try:
        loaded = read_json(marker)
        expected = json.loads(files[".fmage-build.json"])
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(loaded["heartbeatAt"].replace("Z", "+00:00"))).total_seconds()
        if not 0 <= age <= 15:
            return "NOT verified: activation heartbeat is stale"
        if loaded.get("sha256") != expected["sha256"] or loaded.get("version") != expected["version"]:
            return "RELOAD REQUIRED: desktop still has a previous payload loaded"
        if loaded.get("skillCount") != len(SKILLS) or loaded.get("toolCount") != MCP_TOOL_COUNT or not loaded.get("mcpReady"):
            return "NOT ready: skill/MCP registration is incomplete"
        return f"live activation verified: {loaded['version']}, pid={loaded['pid']}, {len(SKILLS)} skills, {MCP_TOOL_COUNT} tools"
    except (OSError, ValueError, KeyError):
        return "NOT verified: invalid or legacy activation receipt"


def refresh_registered(*, check_only: bool = False) -> None:
    path = state_path()
    if not path.exists():
        return
    state = read_json(path)
    if Path(state["source"]).resolve() != ROOT.resolve():
        raise RuntimeError("Registered harness source differs from this repository.")
    if "vscode" in state["hosts"]:
        if check_only:
            print("Retired VS Code installation is still registered; rerun without --check to archive it.")
        else:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
            for item in retire_vscode(state, local_root() / "backups" / stamp):
                print(f"Retired VS Code installation: {item}")
            atomic_write(path, json_bytes(state))
    # Resolve the selected runtime before writing payloads or invoking an installer.
    deepseek = deepseek_runtime(state["hosts"]["deepseek"]) if "deepseek" in state["hosts"] else None
    failures = []
    hot_verified = False
    for host, settings in state["hosts"].items():
        if host == "vscode":
            # Retired above; a check-only run reports it without failing the rest.
            continue
        if host != "deepseek":
            raise RuntimeError(f"Unsupported registered host: {host}")
        target = Path(settings["path"])
        files = payload()
        build_meta = json.loads(files[".fmage-build.json"])
        version = build_meta["version"]
        sha256 = build_meta["sha256"]
        changes = sync_payload(files, target, check_only)
        if check_only and changes:
            failures.append(f"{host}: {len(changes)} outdated files")
        node_exe = resolve_node_executable()
        python_exe = resolve_python_executable()
        staged_release_id: str | None = None
        staged_dir: Path | None = None
        target_file = deepseek_runtime_target_path()
        previous_target_bytes = target_file.read_bytes() if target_file.is_file() else None
        if not check_only:
            # Stage into an immutable version directory and verify offline generate/edit
            # dry-run BEFORE unloading or replacing the live DeepSeek Desktop package.
            staged_dir, staged_meta = stage_runtime_version(ROOT, version=version)
            staged_release_id = staged_meta["release_id"]
            try:
                verify_mcp_end_to_end(
                    [str(node_exe), str(staged_dir / "mcp" / "server.mjs")],
                    cwd=staged_dir,
                    env={"FMAGE_SIDEBAR": "1", "FMAGE_PYTHON": str(python_exe)},
                    expected_tools=EXPECTED_MCP_TOOL_NAMES,
                    label=f"DeepSeek staged runtime ({staged_release_id})",
                )
            except Exception:
                shutil.rmtree(staged_dir, ignore_errors=True)
                raise
            write_runtime_target(
                target_file,
                runtime_dir=staged_dir,
                release_id=staged_release_id,
                version=version,
                sha256=sha256,
                node=node_exe,
                python=python_exe,
            )
            package = build_archive(files, Path(state["packages"]))
            print(f"{host} plugin synchronized: {target}; package: {package}; runtime: {staged_dir}")
        elif not changes:
            print(f"{host} plugin matches repository: {target}")
        verify_archive(files, Path(state["packages"]))
        profile = Path(settings["profile"])
        installed = profile / "node_modules/dsh-fmage"
        package = Path(state["packages"]) / f"dsh-fmage-{version}.tgz"
        if not check_only:
            try:
                mode = install_deepseek_hot(files, profile, deepseek, package)
                if mode == "cold":
                    install_deepseek(files, profile, deepseek, package)
            except Exception:
                # Roll back the staged target pointer so failed installs leave no stale target.
                if previous_target_bytes is not None:
                    atomic_write(target_file, previous_target_bytes)
                elif target_file.is_file():
                    target_file.unlink(missing_ok=True)
                if staged_dir is not None:
                    shutil.rmtree(staged_dir, ignore_errors=True)
                raise
            hot_verified = hot_verified or mode == "hot"
            print("DeepSeek Desktop install path: " + (
                "hot reload through the running host (host half; client.js changes need an app restart)"
                if mode == "hot" else "offline CLI (host not loaded)"))
        problems = deepseek_installation_errors(files, profile, package)
        failures.extend(problems)
        print(f"DeepSeek Desktop physical installation checked: {installed}")
        if not problems:
            verify_deepseek_loader(deepseek, profile)
            verify_deepseek_mcp_dry_run(installed, node=node_exe, python=python_exe)
        if not check_only and staged_release_id:
            gc = prune_unused_runtimes(keep_ids={staged_release_id}, max_keep_inactive=1)
            if gc["in_use"]:
                print("Preserved previous runtime directory(s) still used by running chats: " + ", ".join(gc["in_use"]))
            if gc["removed"]:
                print("Cleaned up unused previous runtime directory(s): " + ", ".join(gc["removed"]))
        print("DeepSeek Desktop runtime " + deepseek_runtime_status(installed, files))
    if failures:
        raise RuntimeError("; ".join(failures))
    if not check_only:
        print(
            "Host half hot-reloaded. If this build changed client.js, fully quit and reopen the Desktop app "
            "so the renderer loads the new client bundle; Electron does not use the Web SSE live path."
            if hot_verified else
            "Installed artifacts updated. Existing host processes may require plugin/window reload; no active requests were interrupted."
        )


def configure_installations(deepseek_cli: Path) -> None:
    runtime = deepseek_runtime({"cli": str(deepseek_cli)})
    target = local_root() / "deepseek/dsh-fmage"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    rollback = local_root() / "backups" / stamp
    sync_payload(payload(), target)
    profile = Path(os.environ.get("DSH_HOME", str(Path.home() / ".dsh"))) / "profiles/desktop"
    if not (profile / "package.json").is_file():
        raise RuntimeError("DeepSeek Desktop profile is not initialized; launch the desktop application first.")
    for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "cordis.patch.yml"):
        backup(profile / name, rollback)
    files = payload()
    package = build_archive(files, local_root() / "packages")
    install_deepseek(files, profile, runtime, package)
    profile_config = read_json(profile / "package.json")
    if "dsh-fmage" not in profile_config.get("dsh", {}).get("profile", {}).get("bundles", []):
        raise RuntimeError("DeepSeek package installed but its bundle is not enabled; legacy installs preserved.")
    atomic_write(state_path(), json_bytes({"source": str(ROOT), "packages": str(local_root() / "packages"), "hosts": {
        "deepseek": {"path": str(target), "cli": str(deepseek_cli), "profile": str(profile)},
    }}))
    for removed in clean_legacy(rollback):
        print(f"Legacy Fmage installation archived: {removed}")
    print(f"Rollback files: {rollback}")
    refresh_registered()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--configure", action="store_true", help="Install the private payload and migrate the old shared adapter")
    parser.add_argument("--deepseek-cli", type=Path)
    parser.add_argument("--register-deepseek-source", type=Path,
                        help="Bind an existing Desktop registration to its source repository; preserves the profile and does not install")
    parser.add_argument("--build", action="store_true", help="Export the Desktop package")
    parser.add_argument("--output", type=Path, default=local_root() / "packages")
    args = parser.parse_args()
    if args.register_deepseek_source:
        if args.check or args.configure or args.build or args.deepseek_cli:
            parser.error("--register-deepseek-source cannot be combined with check, configure, build, or deepseek-cli")
        register_deepseek_source(args.register_deepseek_source)
    elif args.configure:
        if args.check or not args.deepseek_cli or not args.deepseek_cli.is_file():
            parser.error("--configure requires the existing Desktop --deepseek-cli and cannot use --check")
        configure_installations(args.deepseek_cli)
    elif args.build:
        print(build_archive(payload(), args.output))
    else:
        refresh_registered(check_only=args.check)


if __name__ == "__main__":
    main()
