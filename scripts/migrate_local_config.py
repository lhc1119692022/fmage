#!/usr/bin/env python3
"""Migrate a local Fmage providers.json to the current provider schema."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any



PLUGIN_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CONFIG_PATH = Path.home() / ".codex" / "fmage" / "providers.json"
OPENAI_IMAGES_TRANSPORT = "openai-images"
GEMINI_GENERATE_CONTENT_TRANSPORT = "gemini-generate-content"
REMOVED_PROMPT_FIELDS = (
    "compatibility",
    "compatibility_profile",
    "prompt_profile",
    "prompt_policy",
)
REMOVED_TRANSPORTS = {"zenmux-vertex"}
# Matches the shared family patterns in config/gpt-image-model-families.json.
GPT_IMAGE_MODEL_PATTERN = re.compile(
    r"(?:^|[^a-z0-9])gpt[-_\s]+image[-_\s]+[0-9]+(?:\.[0-9]+)*(?=$|[^a-z0-9.])",
    re.IGNORECASE | re.ASCII,
)
# A fresh retry is a new paid provider request, so it stays opt-in.
RETRY_DEFAULTS = {"retry_on_failure": False, "retry_count": 2}
# Global generation switches: false never sends the field.
GENERATION_DEFAULTS = {"complexity": False, "google_search": False}
LEGACY_SEEDREAM_COMPAT_TRANSPORTS = {"seedream-apimart", "seedream-seedrouter"}
SEEDREAM_TRANSPORTS = {"seedream-ark", "seedream-compat"}


def resolve_config_path(explicit: str | None = None) -> Path:
    if explicit and explicit.strip():
        return Path(explicit).expanduser().resolve()
    configured = os.environ.get("FMAGE_CONFIG", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    data_home = os.environ.get("FMAGE_DATA_HOME", "").strip()
    if data_home:
        return (Path(data_home).expanduser() / "providers.json").resolve()
    codex_home = os.environ.get("CODEX_HOME", "").strip()
    if codex_home:
        return (Path(codex_home).expanduser() / "fmage" / "providers.json").resolve()
    return DEFAULT_CONFIG_PATH.resolve()


def _is_mapping(value: Any) -> bool:
    return isinstance(value, dict)


def _is_gpt_image_model(value: Any) -> bool:
    return bool(GPT_IMAGE_MODEL_PATTERN.search(str(value or "")))


def _is_removed_dalle_provider(provider_name: str, provider: dict[str, Any]) -> bool:
    identity = " ".join(
        str(value)
        for value in (provider_name, provider.get("model", ""))
        if value is not None
    ).lower()
    return bool(
        re.search(r"dall[\s_-]*(?:e|image)", identity)
        or re.search(r"(?:^|[^a-z])de3(?:[^a-z]|$)", identity)
    )


def _migrate_seedream_transport(
    provider: dict[str, Any], provider_name: str, changes: list[str]
) -> bool:
    legacy_transport = provider.get("transport")
    pending_manual_check = False
    if legacy_transport == "seedream-test":
        provider["transport"] = "seedream"
        changes.append(f"{provider_name}: renamed transport seedream-test to seedream; preserved endpoint, model and credentials")
    elif legacy_transport in LEGACY_SEEDREAM_COMPAT_TRANSPORTS | SEEDREAM_TRANSPORTS:
        pending_manual_check = True
        changes.append(
            f"{provider_name}: WARNING retired {legacy_transport} protocol left unchanged and disabled; "
            "review endpoint and response format before manually selecting the canonical seedream transport"
        )
    if legacy_transport in LEGACY_SEEDREAM_COMPAT_TRANSPORTS | {"seedream", "seedream-test"} | SEEDREAM_TRANSPORTS:
        if "model_family" in provider:
            provider.pop("model_family")
            changes.append(
                f"{provider_name}: removed model_family; model capabilities are inferred from model ID"
            )
    return pending_manual_check


def _normalize_legacy_fields(provider: dict[str, Any], provider_name: str, changes: list[str]) -> None:
    if provider.get("timeout") == 600:
        provider.pop("timeout")
        changes.append(f"{provider_name}: removed legacy forced timeout")
    legacy_profile = provider.pop("transport_profile", None)
    if provider.get("transport") == "808-openai-images":
        provider["transport"] = OPENAI_IMAGES_TRANSPORT
        legacy_profile = "808"
    if legacy_profile == "808":
        if provider.get("transport") == OPENAI_IMAGES_TRANSPORT:
            provider.setdefault("async_mode", True)
            provider.setdefault("image_field", "image[]")
        elif provider.get("transport") == GEMINI_GENERATE_CONTENT_TRANSPORT:
            provider.setdefault("auth_scheme", "bearer")
        changes.append(f"{provider_name}: migrated legacy profile to generic protocol options")
    elif legacy_profile is not None:
        raise ValueError(f"{provider_name}: unsupported legacy transport profile")

    removed_fields = [field for field in REMOVED_PROMPT_FIELDS if field in provider]
    if removed_fields:
        for field in removed_fields:
            provider.pop(field, None)
        changes.append(
            f'{provider_name}: removed obsolete prompt-preparation fields ({", ".join(removed_fields)})'
        )

    if (
        provider.get("transport") == OPENAI_IMAGES_TRANSPORT
        and _is_gpt_image_model(provider.get("model"))
        and "response_format" in provider
    ):
        provider.pop("response_format", None)
        changes.append(
            f"{provider_name}: removed legacy response_format (unsupported by GPT Image models)"
        )



def migrate_payload(payload: dict[str, Any]) -> list[str]:
    providers = payload.get("providers")
    if not _is_mapping(providers):
        raise ValueError('Fmage configuration must contain an object named "providers".')

    changes: list[str] = []
    removed_provider_names: set[str] = set()
    disabled_seedream_names: set[str] = set()
    for provider_name, provider in list(providers.items()):
        name = str(provider_name)
        if _is_mapping(provider) and _is_removed_dalle_provider(name, provider):
            providers.pop(provider_name, None)
            removed_provider_names.add(name)
            changes.append(f'removed provider "{name}"')
            continue
        if _is_mapping(provider) and provider.get("transport") in REMOVED_TRANSPORTS:
            providers.pop(provider_name, None)
            removed_provider_names.add(name)
            changes.append(f'removed provider "{name}" with retired transport')
            continue
        if _is_mapping(provider):
            if _migrate_seedream_transport(provider, name, changes):
                disabled_seedream_names.add(name)
            _normalize_legacy_fields(provider, name, changes)
            if isinstance(provider.get("models"), list):
                for idx, item in enumerate(provider["models"]):
                    if _is_mapping(item):
                        model_label = f"{name}.models[{idx}]"
                        _migrate_seedream_transport(item, model_label, changes)
                        _normalize_legacy_fields(item, model_label, changes)

    if providers.pop("808-MJ", None) is not None:
        changes.append('removed provider "808-MJ"')

    active_providers = payload.get("active_providers")
    if isinstance(active_providers, list):
        removed_active = [
            name
            for name in active_providers
            if name == "808-MJ" or name in removed_provider_names or name in disabled_seedream_names
        ]
        if removed_active:
            payload["active_providers"] = [
                name for name in active_providers if name not in set(removed_active)
            ]
            for name in removed_active:
                if name == "808-MJ":
                    changes.append('removed "808-MJ" from active_providers')
                elif name in disabled_seedream_names:
                    changes.append(f'disabled "{name}" in active_providers pending synchronous API verification')
                else:
                    changes.append(f'removed "{name}" from active_providers')
    elif "active_providers" in payload:
        raise ValueError('Fmage configuration field "active_providers" must be an array.')
    elif disabled_seedream_names:
        # Match configuredActiveProviders in mcp/server.mjs: legacy active_provider,
        # never every configured provider, determines which entries are enabled.
        legacy_active = payload.get("active_provider")
        selected = legacy_active if isinstance(legacy_active, list) else [legacy_active]
        payload["active_providers"] = [
            name.strip()
            for name in selected
            if isinstance(name, str) and name.strip() and name.strip() not in disabled_seedream_names
        ]
        changes.append(
            "created active_providers from legacy active_provider, excluding unverified Seedream providers"
        )

    active_provider = payload.get("active_provider")
    if isinstance(active_provider, str) and active_provider in removed_provider_names | disabled_seedream_names:
        payload["active_provider"] = None
        changes.append(f'removed "{active_provider}" from active_provider')

    default_provider = payload.get("default_provider")
    if isinstance(default_provider, str) and default_provider in disabled_seedream_names:
        payload["default_provider"] = ""
        changes.append(f'disabled "{default_provider}" in default_provider pending synchronous API verification')

    for name, value in RETRY_DEFAULTS.items():
        if name not in payload:
            payload[name] = value
            changes.append(f"added retry configuration field: {name}")
    for name, value in GENERATION_DEFAULTS.items():
        if name not in payload:
            payload[name] = value
            changes.append(f"added generation configuration field: {name}")

    return changes


def _backup_and_atomic_write(path: Path, payload: dict[str, Any]) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backups_dir = path.parent / "backups"
    backups_dir.mkdir(parents=True, exist_ok=True)
    backup_path = backups_dir / f"providers-migrate-{stamp}.json"
    shutil.copy2(path, backup_path)
    temporary = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    data = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    temporary.write_bytes(data)
    os.replace(temporary, path)
    return backup_path


def _migrate_file_report(path: Path, *, check_only: bool = False) -> tuple[list[str], bool]:
    """Return reported messages and whether any config mutation remains pending."""
    if not path.is_file():
        raise FileNotFoundError(f"Fmage configuration does not exist: {path}")
    payload = json.loads(path.read_text(encoding="utf-8-sig"))
    if not _is_mapping(payload):
        raise ValueError("Fmage configuration must contain a JSON object.")
    original = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    changes = migrate_payload(payload)
    workflow_defaults = json.loads(
        (PLUGIN_ROOT / "config" / "workflows.example.json").read_text(encoding="utf-8")
    )
    for name, value in workflow_defaults.items():
        if name not in payload:
            payload[name] = value
            changes.append(f"added workflow configuration field: {name}")
    pending_mutation = json.dumps(payload, ensure_ascii=False, sort_keys=True) != original
    if not check_only and pending_mutation:
        _backup_and_atomic_write(path, payload)
    return changes, pending_mutation


def migrate_file(path: Path, *, check_only: bool = False) -> list[str]:
    changes, _ = _migrate_file_report(path, check_only=check_only)
    return changes


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", help="Path to the local providers.json")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Report required migrations without writing the file",
    )
    parser.add_argument(
        "--if-exists",
        action="store_true",
        help="Succeed with an informational notice when the target providers.json does not exist yet",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    path = resolve_config_path(args.config)
    if args.if_exists and not path.is_file():
        print(f"Fmage local config not created yet (will initialize on first use): {path}")
        return 0
    changes, pending_mutation = _migrate_file_report(path, check_only=args.check)
    if not changes:
        print(f"Fmage local config is compatible: {path}")
        return 0
    if pending_mutation:
        action = "would migrate" if args.check else "migrated"
        if any("WARNING" in change for change in changes):
            action += " (manual Seedream verification required)"
    else:
        action = "is compatible; legacy Seedream is disabled pending manual verification"
    print(f"Fmage local config {action}: {path}")
    for change in changes:
        print(f"- {change}")
    return 1 if args.check and pending_mutation else 0


if __name__ == "__main__":
    raise SystemExit(main())
