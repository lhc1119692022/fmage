---
name: fmage-seedream-layers
description: Explicit-only Fmage Seedream layer decomposition. Use decompose_image once for one source image, returning a base image, transparent PNG layers and positioning metadata. Never select it for ordinary image generation or editing.
---

# Fmage SD分层

## Entry Selection

- Use this skill only when the user explicitly invokes `/Fmage SD分层`, `$fmage-seedream-layers`, or explicitly names the Fmage SD分层 entry for the current request. Select it before interpreting the request. Do not load `fmage` or `fmage-direct`.
- Ordinary image requests, requests for several images, and sidebar reference annotations do not select this entry. Do not use `generate_image`, `edit_image`, their batch tools, `generate_svg`, or `generate_gif` for decomposition. This entry does not call an image-generation skill.
- Selection is request-local, not a persistent setting.

## Tool Call

- Call `decompose_image` once. `images` is required and must contain exactly one original image path or HTTP(S) URL. If no image or several images were supplied, ask for one source image before submitting. Never substitute `use_latest` or submit several jobs.
- `prompt` is optional. Omit it when the user supplies none; never invent a decomposition prompt or require one. When supplied, pass the user's decomposition instructions unchanged, without expansion, translation, markup coordinates, or a preparation tool.
- Omit `provider` unless the user names one. Supported providers are `seedream-ark`, `seedream-apimart`, and `seedream-seedrouter` with Seedream 5.0 Pro; Seedream 5.5 is APIMart-only. Preserve the configured model ID. A custom alias or Ark `ep-...` endpoint may declare `model_family=seedream-5.0-pro|seedream-5.5` in configuration; never infer Pro from a Lite/Flash substring or silently change providers/models.
- Ark and APIMart reference inputs are converted to Data URI by the transport. SeedRouter accepts HTTP(S) URLs only: a local path or Data URI is an error. Do not upload local images to an external host or switch providers to bypass it; ask for a URL or explicit provider choice.
- Defaults are 2K, PNG, and watermark=false. The tool fixes decomposition output to PNG without watermarks. Do not pass `output_format`, `background`, `quality`, independent `markup`, or any ordinary image-batch parameter.
- Decomposition accepts resolution tiers only and preserves the source ratio. Pass an explicit delivery tier as `resolution` with `resolution_user_requested: true`; otherwise omit it for 2K. Pass unsupported higher tiers unchanged so the tool maps downward and reports it. Do not turn a tier or ratio into exact pixels. Explicit pixel sizes and aspect overrides are unsupported for decomposition: explain this before submitting rather than inventing a conversion.
- `max_images` is APIMart Seedream 5.5-only: an integer from 2 to 100, including the base image; omit it for the default 30. Seedream 5.0 Pro does not accept this control. Do not reinterpret the value as a generation batch count.
- `text_recognition` is optional and APIMart Seedream 5.5-only; pass it only when the user requests or disables OCR. OCR metadata is not guaranteed. Omit both 5.5-only controls on other providers/models.
- Pass a save directory only when the user explicitly selects one, using `output_dir` and `output_dir_user_requested: true`. Never derive it from the input image path or workspace.

## Waiting and Recovery

- A returned local `task_id` is already submitted. Follow the returned `next_action` with `get_image_task_status(task_id: ..., wait_seconds: 40)`, keeping only one waiter active. If `terminal` is false, repeat only that status query. Never call `decompose_image` again to wait.
- To recover a known remote task, call `get_image_task_status` with its complete `remote_task_id` and explicit owning `provider`; do not pass a local `task_id` too. Recover only the existing task. A failed or uncertain submission is not permission to resubmit, change parameters, or switch providers.

## Delivery

- Reply in Chinese unless asked otherwise. Deliver the returned base image and transparent layers as one decomposition result, not as ordinary generated alternatives or a contact sheet.
- Preserve each layer's alpha channel. Never flatten layers onto an opaque background, re-encode them as JPEG, discard transparency, or merge them with the base for delivery. Ordinary Seedream generation's opaque-background rule does not apply to decomposition layers.
- Show the returned base and useful layer previews using their saved paths or `display_images`. Provide links to the complete layer files and manifest. Keep `bbox`, `z_index`, `name`, and `description` associated with the correct layer; report metadata exactly as returned, without inventing positions or OCR. Report provider/model and returned dimensions where available.
- If the tool rejects the provider, source, or parameters, report the error and stop. Do not silently fall back to generation/editing or repeat a billable submission.
