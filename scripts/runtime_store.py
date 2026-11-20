#!/usr/bin/env python3
"""Cross-platform Fmage runtime store, path resolution, lease GC, and offline dry-run verification."""

from __future__ import annotations

import ctypes
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
from urllib.parse import unquote
import uuid
import zlib


PLUGIN_ROOT = Path(__file__).resolve().parents[1]
RUNTIME_RELEASE_MARKER = ".fmage-runtime-release.json"
RUNTIME_TARGET_MARKER = ".fmage-runtime-target.json"
LEASES_DIR_NAME = ".leases"
ACTIVE_JOBS_FILE = ".fmage-active-jobs.json"

RUNTIME_MCP_FILES = (
    "server.mjs",
    "workflows.mjs",
    "timeout-policy.mjs",
    "retry-policy.mjs",
    "seedream-models.mjs",
)
RUNTIME_SCRIPT_FILES = (
    "banana_models.py",
    "gemini_generate_content_transport.py",
    "midjourney_transport.py",
    "transport_common.py",
    "openai_images_transport.py",
    "openai_images_async_transport.py",
    "seedream_models.py",
    "seedream_transport.py",
    "seedream_images_transport.py",
    "seedream_images_async_transport.py",
    "image_fingerprint.py",
    "original_restore.py",
    "codex_marks.py",
)
RUNTIME_CONFIG_FILES = (
    "providers.example.json",
    "workflows.example.json",
    "midjourney-v8.2-contract.json",
    "banana-model-capabilities.json",
    "gpt-image-model-families.json",
    "seedream-model-capabilities.json",
)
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


def is_windows() -> bool:
    return sys.platform == "win32"


def is_macos() -> bool:
    return sys.platform == "darwin"


def primary_host_for_platform() -> str:
    """Windows leans toward DeepSeek Desktop; macOS leans toward Codex."""
    return "deepseek" if is_windows() else "codex"


def fmage_local_root() -> Path:
    configured = os.environ.get("FMAGE_LOCAL_ROOT", "").strip()
    if configured:
        return Path(configured).expanduser()
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        return Path(local_app_data) / "Fmage"
    if is_windows():
        return Path.home() / "AppData" / "Local" / "Fmage"
    if is_macos():
        # Preserve an existing ~/.local/share/Fmage installation if present;
        # otherwise use the standard macOS Application Support directory.
        legacy = Path.home() / ".local" / "share" / "Fmage"
        standard = Path.home() / "Library" / "Application Support" / "Fmage"
        if legacy.exists() and not standard.exists():
            return legacy
        return standard
    return Path.home() / ".local" / "share" / "Fmage"


def runtime_store_root() -> Path:
    configured = os.environ.get("FMAGE_RUNTIME_ROOT", "").strip()
    if configured:
        return Path(configured).expanduser()
    return fmage_local_root() / "runtimes"


def _abs_no_resolve(path: Path) -> Path:
    """Keep symlink paths intact (essential for Python venvs and nvm/volta shims)."""
    return Path(os.path.abspath(str(path.expanduser())))


def is_executable_file(path: Path) -> bool:
    try:
        if not path.is_file():
            return False
    except OSError:
        return False
    if is_windows():
        return path.suffix.lower() in {".exe", ".cmd", ".bat", ".com"} or os.access(path, os.X_OK)
    return os.access(path, os.X_OK)


def _dedupe_paths(candidates: list[Path | None]) -> list[Path]:
    seen: set[str] = set()
    result: list[Path] = []
    for candidate in candidates:
        if candidate is None:
            continue
        expanded = _abs_no_resolve(candidate)
        key = str(expanded).lower() if is_windows() else str(expanded)
        if key in seen:
            continue
        seen.add(key)
        result.append(expanded)
    return result


def resolve_node_executable(explicit: str | Path | None = None) -> Path:
    """Resolve an executable Node.js binary on the current machine, honoring overrides."""
    override = str(explicit).strip() if explicit is not None else os.environ.get("FMAGE_NODE", "").strip()
    if override:
        candidate = _abs_no_resolve(Path(override))
        if not is_executable_file(candidate):
            raise RuntimeError(f"Configured Node.js executable is missing or not executable: {candidate}")
        return candidate

    candidates: list[Path | None] = []
    which_node = shutil.which("node")
    if which_node:
        candidates.append(Path(which_node))

    home = Path.home()
    if is_windows():
        program_files = os.environ.get("ProgramFiles", "")
        local_app_data = os.environ.get("LOCALAPPDATA", "")
        if program_files:
            candidates.append(Path(program_files) / "nodejs" / "node.exe")
        if local_app_data:
            candidates.append(Path(local_app_data) / "Programs" / "nodejs" / "node.exe")
    else:
        candidates.extend([
            Path("/opt/homebrew/bin/node"),
            Path("/usr/local/bin/node"),
            home / ".volta" / "bin" / "node",
            home / ".fnm" / "current" / "bin" / "node",
            Path("/opt/local/bin/node"),
            Path("/usr/bin/node"),
        ])
        nvm_versions = home / ".nvm" / "versions" / "node"
        if nvm_versions.is_dir():
            for version_dir in sorted(nvm_versions.iterdir(), reverse=True):
                candidates.append(version_dir / "bin" / "node")

    for candidate in _dedupe_paths(candidates):
        if is_executable_file(candidate):
            return candidate
    raise RuntimeError(
        "No executable Node.js binary was found on this machine. "
        "Install Node.js or set FMAGE_NODE to the full node executable path."
    )


def probe_python_executable(python_path: Path) -> dict[str, Any] | None:
    """Check whether `python_path` runs Python 3 and whether Pillow is importable."""
    if not is_executable_file(python_path):
        return None
    snippet = (
        "import importlib.util, json, sys; "
        "print(json.dumps({'major': sys.version_info[0], 'minor': sys.version_info[1], "
        "'version': '.'.join(map(str, sys.version_info[:3])), "
        "'pillow': importlib.util.find_spec('PIL') is not None}))"
    )
    try:
        result = subprocess.run(
            [str(python_path), "-c", snippet],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    try:
        info = json.loads((result.stdout or "").strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        return None
    if not isinstance(info, dict) or int(info.get("major", 0)) < 3:
        return None
    return {
        "executable": str(python_path),
        "version": str(info.get("version", "")),
        "pillow": bool(info.get("pillow")),
    }


def resolve_python_executable(
    explicit: str | Path | None = None,
    *,
    prefer_pillow: bool = True,
) -> Path:
    """Resolve an executable Python 3 binary on the current machine, honoring overrides."""
    override = str(explicit).strip() if explicit is not None else os.environ.get("FMAGE_PYTHON", "").strip()
    if override:
        candidate = _abs_no_resolve(Path(override))
        info = probe_python_executable(candidate)
        if info is None:
            raise RuntimeError(f"Configured Python executable is missing or cannot run Python 3: {candidate}")
        return candidate

    candidates: list[Path | None] = []
    env_python = os.environ.get("PYTHON", "").strip()
    if env_python:
        candidates.append(Path(env_python))

    home = Path.home()
    local_root = fmage_local_root()
    if is_windows():
        candidates.extend([
            local_root / "venv" / "Scripts" / "python.exe",
            home / ".codex" / "runtimes" / "fmage-3.14" / "Scripts" / "python.exe",
        ])
    else:
        candidates.extend([
            local_root / "venv" / "bin" / "python3",
            local_root / "venv" / "bin" / "python",
            home / ".codex" / "runtimes" / "fmage-3.14" / "bin" / "python3",
            home / ".codex" / "runtimes" / "fmage-3.14" / "bin" / "python",
        ])

    if sys.executable:
        candidates.append(Path(sys.executable))

    which_names = ("python", "python3") if is_windows() else ("python3", "python")
    for name in which_names:
        found = shutil.which(name)
        if found:
            candidates.append(Path(found))

    if not is_windows():
        candidates.extend([
            Path("/opt/homebrew/bin/python3"),
            Path("/usr/local/bin/python3"),
            Path("/Library/Frameworks/Python.framework/Versions/Current/bin/python3"),
            Path("/usr/bin/python3"),
        ])

    first_valid: Path | None = None
    for candidate in _dedupe_paths(candidates):
        info = probe_python_executable(candidate)
        if info is None:
            continue
        if first_valid is None:
            first_valid = candidate
        if not prefer_pillow or info["pillow"]:
            return candidate
    if first_valid is not None:
        return first_valid
    raise RuntimeError(
        "No executable Python 3 interpreter was found on this machine. "
        "Install Python 3 or set FMAGE_PYTHON to the full python3 executable path."
    )


def sanitize_release_segment(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", value.strip())
    return cleaned.strip(".-") or "0.0.0"


def runtime_payload_files(repo_root: Path = PLUGIN_ROOT) -> dict[str, bytes]:
    """Collect the immutable runtime files required by mcp/server.mjs and its helpers."""
    files: dict[str, bytes] = {}
    for directory, names in (
        ("mcp", RUNTIME_MCP_FILES),
        ("scripts", RUNTIME_SCRIPT_FILES),
        ("config", RUNTIME_CONFIG_FILES),
    ):
        for name in names:
            source = repo_root / directory / name
            files[f"{directory}/{name}"] = source.read_bytes()
    files["skills/fmage-image-regression/scripts/degrade_image.py"] = (
        repo_root / "skills" / "fmage-image-regression" / "scripts" / "degrade_image.py"
    ).read_bytes()
    launch_src = repo_root / "adapters" / "launch.mjs"
    if launch_src.is_file():
        files["mcp/launch.mjs"] = launch_src.read_bytes()
    return files


def compute_runtime_release(repo_root: Path = PLUGIN_ROOT, version: str | None = None) -> tuple[str, str, dict[str, bytes]]:
    if not version:
        manifest = json.loads((repo_root / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8"))
        version = str(manifest.get("version") or "0.1.0")
    files = runtime_payload_files(repo_root)
    digest = hashlib.sha256()
    for name, data in sorted(files.items()):
        digest.update(name.encode("utf-8") + b"\0" + data)
    sha256 = digest.hexdigest()
    release_id = f"{sanitize_release_segment(version)}-{sha256[:12]}"
    return release_id, sha256, files


def _verify_staged_files(target: Path, files: dict[str, bytes], expected_sha256: str) -> bool:
    marker = target / RUNTIME_RELEASE_MARKER
    if not marker.is_file():
        return False
    try:
        meta = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if meta.get("sha256") != expected_sha256:
        return False
    for rel_path, data in files.items():
        disk = target / rel_path
        if not disk.is_file():
            return False
        try:
            if disk.read_bytes() != data:
                return False
        except OSError:
            return False
    return True


def stage_runtime_version(
    repo_root: Path = PLUGIN_ROOT,
    *,
    version: str | None = None,
    store_root: Path | None = None,
) -> tuple[Path, dict[str, Any]]:
    """Install one immutable runtime version into its own directory without touching active versions."""
    root = (store_root or runtime_store_root()).expanduser()
    root.mkdir(parents=True, exist_ok=True)
    release_id, sha256, files = compute_runtime_release(repo_root, version)
    target = root / release_id
    if _verify_staged_files(target, files, sha256):
        meta = json.loads((target / RUNTIME_RELEASE_MARKER).read_text(encoding="utf-8"))
        return target, meta

    staging = root / f".staging-{release_id}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    try:
        staging.mkdir(parents=True, exist_ok=False)
        for rel_path, data in sorted(files.items()):
            dest = staging / rel_path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
        meta = {
            "release_id": release_id,
            "version": version or json.loads((repo_root / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"],
            "sha256": sha256,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "files": sorted(files),
        }
        (staging / RUNTIME_RELEASE_MARKER).write_text(
            json.dumps(meta, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        try:
            os.replace(staging, target)
        except OSError:
            # Windows cannot os.replace a directory onto an existing directory;
            # if a concurrent installer already finalized the same immutable release, reuse it.
            if _verify_staged_files(target, files, sha256):
                shutil.rmtree(staging, ignore_errors=True)
                return target, json.loads((target / RUNTIME_RELEASE_MARKER).read_text(encoding="utf-8"))
            if target.exists():
                backup_broken = root / f".broken-{release_id}-{uuid.uuid4().hex[:8]}"
                os.replace(target, backup_broken)
                os.replace(staging, target)
                shutil.rmtree(backup_broken, ignore_errors=True)
            else:
                raise
        return target, meta
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if is_windows():
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def list_active_leases(version_dir: Path) -> list[dict[str, Any]]:
    """Return live leases for `version_dir` and prune lease files belonging to exited PIDs."""
    leases_dir = version_dir / LEASES_DIR_NAME
    if not leases_dir.is_dir():
        return []
    active: list[dict[str, Any]] = []
    for lease_file in sorted(leases_dir.glob("*.json")):
        try:
            record = json.loads(lease_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            lease_file.unlink(missing_ok=True)
            continue
        pid = record.get("pid") if isinstance(record, dict) else None
        if isinstance(pid, int) and is_pid_alive(pid):
            active.append(record)
        else:
            lease_file.unlink(missing_ok=True)
    return active


def active_jobs_running(data_home: Path) -> dict[str, Any] | None:
    """Return live active-job record if an MCP process currently has an in-flight image/workflow job."""
    path = data_home / ACTIVE_JOBS_FILE
    if not path.is_file():
        return None
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(record, dict):
        return None
    pid = record.get("pid")
    count = record.get("activeCount", 0)
    if isinstance(pid, int) and isinstance(count, int) and count > 0 and is_pid_alive(pid):
        return record
    return None


def prune_unused_runtimes(
    store_root: Path | None = None,
    *,
    keep_ids: set[str] | list[str] | tuple[str, ...] = (),
    max_keep_inactive: int = 1,
) -> dict[str, list[str]]:
    """Remove old version directories only after every process holding a lease has exited."""
    root = (store_root or runtime_store_root()).expanduser()
    result: dict[str, list[str]] = {"kept": [], "in_use": [], "removed": []}
    if not root.is_dir():
        return result

    keep_set = {str(item) for item in keep_ids if item}
    inactive_candidates: list[tuple[float, Path]] = []
    now = time.time()

    for entry in sorted(root.iterdir()):
        if not entry.is_dir():
            continue
        if entry.name.startswith((".staging-", ".broken-")):
            try:
                if now - entry.stat().st_mtime > 3600:
                    shutil.rmtree(entry, ignore_errors=True)
            except OSError:
                pass
            continue
        if not (entry / RUNTIME_RELEASE_MARKER).is_file():
            continue
        if entry.name in keep_set:
            result["kept"].append(entry.name)
            continue
        if list_active_leases(entry):
            result["in_use"].append(entry.name)
            continue
        try:
            mtime = entry.stat().st_mtime
        except OSError:
            mtime = 0.0
        inactive_candidates.append((mtime, entry))

    inactive_candidates.sort(key=lambda item: item[0], reverse=True)
    for index, (_, entry) in enumerate(inactive_candidates):
        if index < max(0, max_keep_inactive):
            result["kept"].append(entry.name)
            continue
        shutil.rmtree(entry, ignore_errors=True)
        if not entry.exists():
            result["removed"].append(entry.name)
        else:
            result["in_use"].append(entry.name)

    return result


def write_runtime_target(path: Path, *, runtime_dir: Path, release_id: str, version: str, sha256: str, node: Path, python: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "runtimeDir": str(runtime_dir),
        "releaseId": release_id,
        "version": version,
        "sha256": sha256,
        "node": str(node),
        "python": str(python),
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    data = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if path.is_file() and path.read_bytes() == data:
        return
    temporary = path.with_name(path.name + f".{os.getpid()}.tmp")
    temporary.write_bytes(data)
    os.replace(temporary, path)


def normalize_file_dependency_path(spec: str) -> Path | None:
    """Resolve a package.json `file:...` dependency specifier cleanly even with spaces or CJK."""
    if not isinstance(spec, str) or not spec.startswith("file:"):
        return None
    raw = unquote(spec[len("file:"):])
    # Handle both file:C:/... and file:///C:/... or file:/Users/...
    if raw.startswith("///"):
        raw = raw[3:] if is_windows() else raw[2:]
    elif raw.startswith("//"):
        raw = raw[2:] if is_windows() else raw[1:]
    if is_windows() and re.match(r"^/[A-Za-z]:/", raw):
        raw = raw[1:]
    return Path(raw).resolve()


def _minimal_png_bytes(width: int = 16, height: int = 16) -> bytes:
    """Create a valid RGB PNG image without external dependencies."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw_rows = b"".join(b"\x00" + (b"\x40\x80\xc0" * width) for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw_rows))
        + chunk(b"IEND", b"")
    )


class McpClientSession:
    """Interactive stdio JSON-RPC client for offline verification and upgrade tests."""

    def __init__(self, command: list[str], *, cwd: Path, env: dict[str, str], label: str = "Fmage MCP") -> None:
        self.command = command
        self.cwd = cwd
        self.env = env
        self.label = label
        self._next_id = 1
        self._stderr_chunks: list[str] = []
        self._stderr_thread: threading.Thread | None = None
        self.proc: subprocess.Popen[str] | None = None

    def __enter__(self) -> McpClientSession:
        self.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def start(self) -> None:
        try:
            self.proc = subprocess.Popen(
                self.command,
                cwd=str(self.cwd),
                env=self.env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
        except OSError as error:
            raise RuntimeError(
                f"{self.label} failed to launch ({self.command[0]} in {self.cwd}): {error}"
            ) from error

        def _drain_stderr() -> None:
            assert self.proc is not None and self.proc.stderr is not None
            for line in self.proc.stderr:
                self._stderr_chunks.append(line)

        self._stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
        self._stderr_thread.start()

    @property
    def stderr_text(self) -> str:
        return "".join(self._stderr_chunks).strip()

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        assert self.proc is not None and self.proc.stdin is not None
        payload = {"jsonrpc": "2.0", "method": method, "params": params or {}}
        self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def request(self, method: str, params: dict[str, Any] | None = None, *, stage: str, timeout: float = 30.0) -> dict[str, Any]:
        assert self.proc is not None and self.proc.stdin is not None and self.proc.stdout is not None
        req_id = self._next_id
        self._next_id += 1
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}
        try:
            self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
        except OSError as error:
            raise RuntimeError(
                f"{self.label} [{stage}] failed sending request: {error}"
                + (f" | stderr: {self.stderr_text}" if self.stderr_text else "")
            ) from error

        result_box: list[dict[str, Any]] = []
        error_box: list[Exception] = []

        def _read_until_id() -> None:
            assert self.proc is not None and self.proc.stdout is not None
            try:
                while True:
                    line = self.proc.stdout.readline()
                    if line == "":
                        break
                    if not line.strip():
                        continue
                    try:
                        message = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(message, dict) and message.get("id") == req_id:
                        result_box.append(message)
                        return
            except Exception as exc:  # pragma: no cover - defensive
                error_box.append(exc)

        reader = threading.Thread(target=_read_until_id, daemon=True)
        reader.start()
        reader.join(timeout)
        if reader.is_alive():
            self.kill()
            raise RuntimeError(
                f"{self.label} [{stage}] timed out after {timeout:.0f}s."
                + (f" | stderr: {self.stderr_text}" if self.stderr_text else "")
            )
        if error_box:
            raise RuntimeError(f"{self.label} [{stage}] read error: {error_box[0]}") from error_box[0]
        if not result_box:
            code = self.proc.poll()
            raise RuntimeError(
                f"{self.label} [{stage}] exited before responding (exit={code})."
                + (f" | stderr: {self.stderr_text}" if self.stderr_text else "")
            )
        message = result_box[0]
        if "error" in message:
            err = message["error"]
            detail = err.get("message") if isinstance(err, dict) else str(err)
            raise RuntimeError(f"{self.label} [{stage}] returned RPC error: {detail}")
        return message

    def call_tool(self, name: str, arguments: dict[str, Any], *, stage: str, timeout: float = 30.0) -> dict[str, Any]:
        response = self.request(
            "tools/call",
            {"name": name, "arguments": arguments},
            stage=stage,
            timeout=timeout,
        )
        result = response.get("result")
        if not isinstance(result, dict):
            raise RuntimeError(f"{self.label} [{stage}] returned an invalid tool result.")
        if result.get("isError"):
            content = result.get("content") or []
            detail = " ".join(
                str(item.get("text", "")) for item in content if isinstance(item, dict)
            ).strip()
            raise RuntimeError(f"{self.label} [{stage}] failed: {detail or result}")
        return result

    def kill(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            try:
                self.proc.kill()
                self.proc.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass

    def close(self) -> None:
        if self.proc is None:
            return
        try:
            if self.proc.stdin and not self.proc.stdin.closed:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.kill()
        if self._stderr_thread is not None:
            self._stderr_thread.join(timeout=2)
        for stream in (self.proc.stdout, self.proc.stderr):
            try:
                if stream and not stream.closed:
                    stream.close()
            except OSError:
                pass


def verify_mcp_end_to_end(
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    expected_tools: set[str] | None = None,
    label: str = "Fmage MCP",
    timeout: float = 30.0,
) -> dict[str, Any]:
    """Run offline initialize + tools/list + status + text2img dry-run + local-image edit dry-run.

    Uses a keyless synthetic config and a local PNG placed inside a directory with spaces and
    Chinese characters so no API quota is consumed and path handling is verified on every update.
    """
    if not cwd.is_dir():
        raise RuntimeError(f"{label} [preflight] working directory does not exist: {cwd}")
    with tempfile.TemporaryDirectory(prefix="fmage-check-") as temp_root:
        unicode_dir = Path(temp_root) / "自检 测试 目录"
        unicode_dir.mkdir(parents=True, exist_ok=True)
        ref_image = unicode_dir / "参考图 测试.png"
        ref_image.write_bytes(_minimal_png_bytes(16, 16))
        data_home = unicode_dir / "数据 目录"
        data_home.mkdir(parents=True, exist_ok=True)
        config_path = data_home / "providers.json"
        synthetic_config = {
            "default_provider": "selfcheck-openai",
            "active_providers": ["selfcheck-openai"],
            "providers": {
                "selfcheck-openai": {
                    "transport": "openai-images",
                    "base_url": "https://selfcheck.invalid/v1",
                    "model": "gpt-image-2.5",
                    "api_key": "",
                }
            },
        }
        config_path.write_text(json.dumps(synthetic_config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        probe_env = {
            **os.environ,
            **env,
            "FMAGE_DATA_HOME": str(data_home),
            "FMAGE_CONFIG": str(config_path),
        }
        # Avoid scanning real Codex sessions during synthetic offline verification.
        probe_env.pop("FMAGE_CODEX_SESSIONS", None)

        with McpClientSession(command, cwd=cwd, env=probe_env, label=label) as session:
            init_resp = session.request(
                "initialize",
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "fmage-runtime-selfcheck", "version": "2"},
                },
                stage="initialize",
                timeout=timeout,
            )
            server_info = (init_resp.get("result") or {}).get("serverInfo")
            if not isinstance(server_info, dict) or server_info.get("name") != "Fmage":
                raise RuntimeError(f"{label} [initialize] returned unexpected serverInfo: {server_info!r}")

            session.notify("notifications/initialized")

            tools_resp = session.request("tools/list", {}, stage="tools/list", timeout=timeout)
            tools = (tools_resp.get("result") or {}).get("tools")
            tool_names = {t.get("name") for t in tools if isinstance(t, dict)} if isinstance(tools, list) else set()
            expected = expected_tools if expected_tools is not None else EXPECTED_MCP_TOOL_NAMES
            if tool_names != expected:
                raise RuntimeError(
                    f"{label} [tools/list] mismatch: expected {sorted(expected)}, got {sorted(tool_names)}"
                )

            status_res = session.call_tool(
                "get_provider_status",
                {},
                stage="get_provider_status",
                timeout=timeout,
            )
            status_data = status_res.get("structuredContent") or {}
            if status_data.get("selected_provider") != "selfcheck-openai":
                raise RuntimeError(
                    f"{label} [get_provider_status] selected unexpected provider: {status_data!r}"
                )

            gen_res = session.call_tool(
                "generate_image",
                {
                    "prompt": "Offline self-check blue geometric square on white background",
                    "prompt_mode": "direct",
                    "dry_run": True,
                },
                stage="generate_image(dry_run)",
                timeout=timeout,
            )
            gen_data = gen_res.get("structuredContent") or {}
            if gen_data.get("dry_run") is not True:
                raise RuntimeError(f"{label} [generate_image(dry_run)] did not confirm dry_run: {gen_data!r}")

            edit_res = session.call_tool(
                "edit_image",
                {
                    "prompt": "Offline self-check keep the square and add a warm border",
                    "prompt_mode": "direct",
                    "images": [str(ref_image)],
                    "dry_run": True,
                },
                stage="edit_image(dry_run)",
                timeout=timeout,
            )
            edit_data = edit_res.get("structuredContent") or {}
            if edit_data.get("dry_run") is not True:
                raise RuntimeError(f"{label} [edit_image(dry_run)] did not confirm dry_run: {edit_data!r}")

            return {
                "server": server_info,
                "tools": sorted(tool_names),
                "config_path": status_data.get("config_path"),
                "python_command": status_data.get("python_command"),
                "plugin_root": status_data.get("plugin_root"),
                "generate_dry_run": True,
                "edit_dry_run": True,
            }
