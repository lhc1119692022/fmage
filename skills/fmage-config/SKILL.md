---
name: fmage-config
description: Locate, show, open, create, or edit the local Fmage providers.json. Use when explicitly invoked alone, when the user asks where the config is, or when updating active providers, transports, models, provider names, or provider keys.
---

# Fmage Config

- Reply in Chinese unless the user asks otherwise.
- If invoked with no extra request, do only the default action.

## Default action

Resolve the effective `providers.json` path and immediately reply with a clickable local file link plus the raw path. Do not say the skill is loaded.

Path resolution:
1. Use non-empty `FMAGE_CONFIG` exactly.
2. Otherwise the current host owns the file: `~/.dsh/fmage/providers.json` under DeepSeek Harness,
   `~/.codex/fmage/providers.json` under Codex.
3. Never read, copy, or report another host's file. A missing file is created at step 2's path on
   first use.

Output:
```text
providers.json: [providers.json](ABSOLUTE_PATH_WITH_FORWARD_SLASHES)
路径: ABSOLUTE_NATIVE_PATH
```

If `FMAGE_CONFIG` was used, add one short note that it overrides the default.

## Edit rules

- Workflow configuration shares this file: `workflow_connections.runninghub` only needs
  api_key/api_key_env; the settings page keeps base_url fixed at `https://www.runninghub.ai` and
  does not expose its name. `workflows` holds named `workflow_id`, connection, input mappings,
  required output_node_ids and optional instance_type; `active_workflow` selects the default.
  Preserve these sections during provider edits. Public and private workflows both use
  `workflow_id` and the ComfyUI workflow API; the app ID from `/ai-detail/{id}` is a different
  resource and is not a workflow ID. Never print connection keys.
  See config/workflows.example.json for a keyless example.

- Before editing, inspect the file and preserve existing providers.
- If missing and creation is requested, copy from plugin `config/providers.example.json`.
- Edit non-secret fields normally: active providers, transport, base_url, model, response_format
  (legacy DALL-E only), async_mode, auth_scheme, generation_config_format, image_field, model_family, timeout, and provider names.
- Supported protocols are openai-images, gemini-generate-content, midjourney,
  seedream-ark, seedream-apimart, and seedream-seedrouter.
  Choose the protocol from the provider's API contract, never its name or hostname.
  Old channel transport names and transport_profile are migration inputs only; do not create them.
- Midjourney uses its independent midjourney transport with one shared protocol contract. Configure
  only base_url, api_key, and model. The model is an opaque server-side identifier: write whatever
  ID the relay exposes and let it pass through unchanged, without a local allowlist or model routing.
  Every ID uses /v1/midjourney/generations, /v1/tasks/{task_id}, and the same reference/output rules;
  the relay selects the upstream. Do not add async_mode, size, resolution, quality, raw, or
  response_format to MJ configuration. MJ controls stay in prompt and pixels come from the backend.
  No post-generation actions.
- Seedream has three independent transport contracts: seedream-ark (Volcengine Ark),
  seedream-apimart (APIMart), and seedream-seedrouter (SeedRouter). Seedream 5.0 Pro is
  supported on all three; 5.5 is APIMart-only. Preserve the actual `model` string exactly,
  including a manually entered alias or Ark `ep-...` endpoint. Optional provider-level
  `model_family` is only `seedream-5.0-pro` or `seedream-5.5`; it declares capabilities for
  custom aliases/endpoints without replacing the wire model. Omit it for recognized model IDs.
  Recognition must be strict: Lite/Flash are not Pro merely because their IDs contain Seedream.
  The Desktop settings page allows both manual Model entry and this optional identity field.
- Seedream defaults to 2K, PNG, watermark=false and opaque background. An explicit transparent
  request passes `background=transparent`; the tool adapts JPEG to PNG and lets the platform
  validate its model-specific alpha-reference requirements. Only explicit pixel dimensions
  select exact size; otherwise retain tier plus aspect ratio. Unsupported higher tiers map down. Ark/APIMart references are
  converted to Data URI; SeedRouter accepts only HTTP(S) references, so local input is an
  error, never permission to upload it elsewhere. Seedream sidebar pen/box/text annotations
  use the existing flatten path, not independent GPT markup or a native point/bbox API.
- Decomposition is only the explicit **Fmage SD分层** (`fmage-seedream-layers`) entry with `decompose_image`,
  not ordinary image generation or sidebar annotation layers. It returns a base image and
  transparent PNG layers with bbox/z_index/name/description; preserve layer alpha. APIMart
  5.5 alone supports optional max_images (2-100, default 30) and text_recognition. These are
  request controls, not provider defaults to add during configuration. Never submit an image
  or decomposition request from this configuration skill.
- For OpenAI Images async submission and /images/tasks/{task_id} polling, set async_mode=true.
  Any provider/model may use this protocol. image_field accepts auto, image, or image[].
- `response_format` is a legacy DALL-E response control (`url` or `b64_json`). GPT Image models
  always return `b64_json` and reject this field on generation and edits; never send it for
  `gpt-image-*` models. Async task-status reads use `response_format=b64_json` independently.
- Gemini uses x-goog-api-key by default; set auth_scheme=bearer when required by the API.
  Explicit /v1 and /v1beta base paths are preserved; unversioned URLs default to /v1beta.
  generation_config_format defaults to image-config (generationConfig.imageConfig).
  Set response-format for APIs using generationConfig.responseFormat.image, as in the supplied v1 documentation.
- Nano Banana supports only Pro, 2, and 2.1. Aliases share capabilities across transports:
  nano-banana-pro and gemini-3-pro-image[-preview]; nano-banana-2 and
  gemini-3.1-flash-image[-preview]; nano-banana-2.1 and gemini-nano-banana-2.1.
  Always preserve the configured wire model ID. Pro supports 1K/2K/4K; 2 adds 512px;
  2.1 supports 1K/2K/4K and minimal/medium/high thinking (default medium).
- Top-level retry_on_failure (boolean, default false) and retry_count (integer 0-10, default 2)
  control retries after a transient generation failure. Every retry submits a fresh request; it never
  polls the failed request. Rate limits, concurrency limits, gateway 5xx, timeouts and network errors
  are retried; auth and validation errors are not. Failures that already own a remote task or have
  unknown submission state are never retried. Preserve both fields during unrelated edits.
  The Desktop settings page offers the same two fields on its 重试 tab.
- Top-level complexity is a global switch: false (default) or "low", "medium", "high". Fmage sends it
  only to openai-images providers with a gpt-image-2.6 series model, on generation and edits; it is
  never sent to gpt-image-2.5 or earlier and never comes from a tool argument. false omits the field,
  so the API default (high) applies. The Desktop settings page offers it on its 生成 tab.
- Omit timeout to use runtime defaults. Explicit positive values are preserved and request-level
  values override provider values. Migration removes the former forced 600 value; it never adds
  a timeout. Explicit budgets cover download, submission, polling and delivery together.
  Status queries retain a 30-second cap; foreground batch/workflow waits retain their 40-second window.
- Preserve api_key/api_key_env. Do not configure removed prompt-preparation fields.
  Provider errors stop the attempt; never strip fields or change multipart fields and resubmit.
- Never print existing API keys or ask the user to paste keys into chat; tell them to edit keys directly in `providers.json`.
