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
- Edit non-secret fields normally: active providers, default_provider, default_model, transport,
  base_url, model, models, response_format (legacy DALL-E only), async_mode, stream, auth_scheme,
  generation_config_format, image_field, timeout, and provider names.
- A single provider may either configure one model directly (`transport`, `model`, optional `stream`)
  or configure an aggregator `models` array sharing one `base_url` and `api_key`, where each item
  specifies `{ "model", "transport", "enabled": true, "stream": false }` (plus optional per-model
  protocol overrides such as `async_mode`, `auth_scheme`, `image_field`, `timeout`). Top-level
  `default_provider` and `default_model` select the active default pair; legacy single-model entries
  remain fully valid.
- Supported protocols for new providers are `openai-images`, `seedream`,
  `gemini-generate-content`, and `midjourney`. The canonical `seedream` transport
  requires a verified OpenAI-compatible `/v1` relay: JSON `/v1/images/generations`,
  multipart `/v1/images/edits`. Retired `seedream-ark` and `seedream-compat` are
  removed from new-provider choices; legacy APIMart/SeedRouter contracts are not
  interchangeable merely because their URLs end in `/v1`. Never silently change
  a provider's base URL, model, or credential when changing transport. Check the
  relay's request and response contract first. Optional `async_mode=true` uses
  relay-specific `?async=true` and `/images/tasks/{task_id}` polling only after
  verified support; it is not a guarantee about the official Ark API.
  Old channel transport names and `transport_profile` are migration inputs only.
- Midjourney uses its independent midjourney transport with one shared protocol contract. Configure
  only base_url, api_key, and model. The model is an opaque server-side identifier: write whatever
  ID the relay exposes and let it pass through unchanged, without a local allowlist or model routing.
  Every ID uses /v1/midjourney/generations, /v1/tasks/{task_id}, and the same reference/output rules;
  the relay selects the upstream. Do not add async_mode, size, resolution, quality, raw, or
  response_format to MJ configuration. MJ controls stay in prompt and pixels come from the backend.
  No post-generation actions.
- The `seedream` transport preserves the configured model ID and does not use
  `gpt-image-*` model-ID gates or configurable `model_family`. This does not
  imply GPT-only GIF, SVG, or independent `markup` support. Its image request
  omits nonnative `quality`, `moderation`, `complexity`, and `output_compression`
  (explicit quality produces an omission warning). Seedream defaults to `2K` and
  PNG, and ordinary generation/editing always sends exact `WIDTHxHEIGHT` pixels
  mapped from the official Ark size table (`1K`, `1.5K`, `2K`; unsupported tiers
  map into `1K`..`2K` with a note). Exact `WIDTHxHEIGHT` requires total area
  921600..8294400 pixels (Seedream 5.5) or 921600..4624220 (5.0 Pro and opaque IDs)
  and aspect ratio 1:16..16:1; invalid explicit sizes or out-of-range ratios are
  mapped to legal values before submission with a note. GPT edge and pixel-multiple
  constraints do not apply. Layer decomposition (`decompose_image`) uses official
  tiers (`1K`, `1.5K`, `2K`, `auto`).
  Transparent generation requires `background=transparent` and PNG, and the
  returned file must be checked for actual alpha support by the selected relay.
  Sidebar pen/box/text annotations use reference flattening, not GPT `markup`.
- Layer decomposition is outside this transport migration. Do not infer that
  ordinary `seedream` generation or reference editing supports layer splitting;
  never submit image or decomposition requests from this configuration skill.
- For OpenAI Images async submission and /images/tasks/{task_id} polling, set async_mode=true.
  Any provider/model may use this protocol. image_field accepts auto, image, or image[].
- Optional provider-level `stream` (boolean, default false) enables synchronous SSE streaming
  for providers/relays that emit SSE heartbeats to prevent idle gateway disconnects:
  `openai-images` and `seedream` send `stream=true` (JSON body or multipart field `true`) with
  `Accept: text/event-stream, application/json`; `gemini-generate-content` uses
  `:streamGenerateContent?alt=sse`. `stream=true` is mutually exclusive with `async_mode=true`
  and unsupported on `midjourney`. Regardless of `stream`, synchronous transports always accept
  SSE responses (ignoring comment/ping heartbeats and partial previews) as well as standard JSON.
- `response_format` is a legacy DALL-E response control (`url` or `b64_json`). GPT Image models
  always return `b64_json` and reject this field on generation and edits; never send it for
  `gpt-image-*` models. Async task-status reads use `response_format=b64_json` independently.
- Gemini uses x-goog-api-key by default; set auth_scheme=bearer when required by the API.
  Explicit /v1 and /v1beta base paths are preserved; unversioned URLs default to /v1beta.
  generation_config_format defaults to image-config (generationConfig.imageConfig).
  Set response-format for APIs using generationConfig.responseFormat.image, as in the supplied v1 documentation.
- Nano Banana supports Pro, 2, 2.1, and 3. Aliases share capabilities across transports:
  nano-banana-pro and gemini-3-pro-image[-preview]; nano-banana-2 and
  gemini-3.1-flash-image[-preview]; nano-banana-2.1 and gemini-nano-banana-2.1;
  nano-banana-3 and gemini-nano-banana-3. Always preserve the configured wire model ID.
  Pro supports 1K/2K/4K; 2 adds 512px; 2.1 supports 1K/2K/4K and minimal/medium/high thinking (default medium);
  3 supports 1K/2K/4K/8K, minimal/medium/high thinking (default medium), native `background` (`imageConfig.background`),
  explicit PNG/JPEG output MIME type (`responseFormat.image.mimeType`, defaulting to lossless `IMAGE_PNG` on `/v1beta`),
  and binary PNG hard mask editing (`BASE_IMAGE` + `MASK`), requiring `/v1beta` and `generation_config_format="image-config"`
  on `gemini-generate-content` (and supporting `background="transparent"` plus official 1K–8K sizing on `openai-images`).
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
- Top-level google_search is a global boolean switch: false (default) or true. When true, Fmage
  enables Google Search grounding for Nano Banana series models on gemini-generate-content
  (web + image search for Nano Banana 2, 2.1, and 3; web search for Nano Banana Pro) and never takes
  it from tool arguments. The Desktop settings page offers it on its 生成 group.
- Omit timeout to use runtime defaults. Explicit positive values are preserved and request-level
  values override provider values. Migration removes the former forced 600 value; it never adds
  a timeout. Explicit budgets cover download, submission, polling and delivery together.
  Status queries retain a 30-second cap; foreground batch/workflow waits retain their 40-second window.
- Preserve api_key/api_key_env. Do not configure removed prompt-preparation fields.
  Provider errors stop the attempt; never strip fields or change multipart fields and resubmit.
- Never print existing API keys or ask the user to paste keys into chat; tell them to edit keys directly in `providers.json`.
