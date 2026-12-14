# Fmage：DeepSeek Harness Desktop 图片插件

Fmage 是面向 DeepSeek Harness Desktop 的图片生成与编辑插件，提供八个原生技能
（生图、直传生图、SD 分层、SVG、GIF、配置、RunningHub 工作流、图片退步）和十一个 `mcp__Fmage__*` 工具。
DeepSeek Desktop 是主要宿主，功能与验证都以它为基准；Codex 继续作为兼容宿主，
构建与安装见 [宿主适配](adapters/README.md)。

## Desktop 用户安装

在「插件 → 添加插件」输入包名，点击「安装」：

```text
dsh-fmage
```

也可以改用 GitHub 仓库直接安装：

```text
github:lhc1119692022/fmage
```

运行时优先使用 Desktop 自带的 Python。精简版或自定义宿主需要提供 Python 3，图片处理功能还需要 Pillow，可以通过 `FMAGE_PYTHON` 指定解释器。安装完成后，在「设置 → Fmage 生图」填写自己的平台地址和 API Key。

打开 Fmage 设置页时默认检查 GitHub 最新正式 Release，也可手动检查或关闭自动检查。常规结果缓存 15 分钟，网络失败缓存 30 秒。发现新版后，等正在生成的任务结束，再到「插件」卸载旧版、按原方式重装。保留 Fmage 数据目录即可保留提供商配置、密钥和生成记录。维护者发布流程见 [发布指南](docs/desktop-github-release.md)。

## 开发者本地安装与刷新（Windows / macOS）

```text
python scripts/refresh_local_runtime.py                    # 按本机已装宿主刷新（Windows 偏向 DeepSeek Desktop，macOS 偏向 Codex）
python scripts/refresh_local_runtime.py --host codex       # 仅刷新 Codex（macOS 常用）
python scripts/refresh_local_runtime.py --host deepseek    # 仅刷新 DeepSeek Desktop（Windows 常用）
python scripts/refresh_local_runtime.py --check            # 只读校验安装、包内容、隔离加载及离线 dry-run
```

更新采用**版本隔离 + 先验证后切换 + 退出后清理**机制：
- 每次刷新都会先将运行脚本写入 Fmage 自管的独立版本目录（Windows `%LOCALAPPDATA%/Fmage/runtimes/<release>`，
  macOS `~/Library/Application Support/Fmage/runtimes/<release>`，可用 `FMAGE_RUNTIME_ROOT` 覆盖），
  并在切换宿主注册前，使用当前机器解析到的 Node、Python 和工作目录完成离线文生图与本地参考图编辑 `dry-run` 自检（含空格与中文路径，不消耗额度）。
- 自检失败时自动保留上一版；自检通过后才切换新版本。升级前已打开的聊天进程持有旧版本租约，即使 Codex 清理旧版插件缓存目录，旧聊天仍可继续生图与改图，等旧进程退出后再回收旧目录。
- Node、Python、Codex CLI 与数据目录均按当前宿主与平台解析，支持 `FMAGE_NODE`、`FMAGE_PYTHON`、`FMAGE_CODEX_CLI`、`FMAGE_CONFIG` 覆盖。
- DeepSeek Desktop 安装只写入 `~/.dsh/profiles/desktop`。Desktop 运行中时，刷新会先检查是否有进行中的生图/工作流请求（避免中断在途任务），空闲时再走宿主热插拔：先卸载插件释放目录，再用登记的运行时安装，最后重新选入组合包并由心跳确认新版本生效。

## 数据位置

配置与生成记录按宿主分开，每个宿主只读自己目录下的那一份。MCP 服务端没有默认路径：数据目录由
启动它的宿主通过 `FMAGE_DATA_HOME` 指定。

- DeepSeek Desktop：适配器注入 `<DSH_HOME|~/.dsh>/fmage`；`outputs/`、`cache/`、`workflow-tasks/` 也在该目录下。
- Codex：刷新时把 `env.FMAGE_DATA_HOME = <CODEX_HOME|~/.codex>/fmage` 写进本地已装插件的 MCP 注册项。
- `FMAGE_CONFIG` 可指向任意一份文件，覆盖数据目录（本机需要多处复用时用它）。

数据目录里没有 `providers.json` 时，首次调用就在那里生成 starter 配置；插件没有任何“去别处找配置”的代码路径。

## 设置页面：Fmage 生图

在 Desktop 的「设置」左侧导航中打开「Fmage 生图」，即可可视化编辑 `providers.json`：

- 提供商：添加、删除、启用/关闭，拖动调整回退顺序或星标设默认；新增提供商卡片直接在列表**最顶部**创建并自动展开。
  卡片默认折叠，只显示名称、默认标记与模型摘要；展开后只需填写一次名称、Base URL 与 API Key（标签都在输入框前面），下方「模型列表」支持为同一平台配置一个或多个模型，每个模型可独立选择 `transport`、`stream=true`（同步 SSE 心跳开关，与 `async_mode`/`midjourney` 自动互斥）、启用状态和默认星标，其余协议字段保存时原样保留。
  新建提供商不带空白模型块；只有存在模型时才显示模型块。需要手工填写时点「添加模型」再加一个空块，未填写的空块保存时自动丢弃；最后一个模型也可以移除，但保存时每个提供商至少要有一个模型。
- API Key 后的云朵图标按钮（「拉取上游模型」）会按当前 Base URL 和 API Key 请求上游模型列表，结果显示在模型列表上方；
  点击某个模型芯片即可一键添加或移除（并按模型 ID 自动预选对应 `transport`），输入框本身仍可手动编辑。上游不可用或返回 404 时会明确提示，不会阻塞手工填写。
  Base URL 或密钥缺失时不会再发出上游请求，而是就地提示先补齐这两项。
- 凭据变更后自动清理：新建提供商、改过 API Key 或 Base URL 时，拉取上游模型和直接点「保存」都会先按各 `transport` 的上游列表核对，移除上游已不存在的模型后再保存，并提示被移除的模型。
  上游列表请求失败、返回空列表或达到 500 条上限时不作清理；Midjourney 没有可核对的模型列表，始终保留。凭据未改动时保存不会请求上游。
- API Key 默认以首尾字符加星号显示，点击输入框内的眼睛图标才向本机 Host 读取并显示完整值；留空不改动即保留原密钥。
- 工作流：RunningHub 连接只保留 API Key 可编辑，不显示名称，Base URL 固定为国际站
  `https://www.runninghub.ai`；工作流配置只有工作流 ID、输出节点、实例类型、输入映射和默认工作流。
- 顶部状态栏：单行显示当前生效的 `providers.json` 路径与复制按钮（被 `FMAGE_CONFIG` 覆盖时带标记），右侧紧接版本状态与「检查更新」按钮。
- 设置：一个标签内分五组。
  - 界面：「在输入栏显示生图胶囊」开关（`show_provider_pill`）。
  - 目录：`output_dir` 与 `cache_dir`，留空使用默认位置。
  - 重试：`retry_on_failure` 开关与 `retry_count`（额外尝试次数，0–10），规则见下一节。
  - 生成：`complexity`（关闭/低/中/高，只对 gpt-image-2.6 生效）与 `google_search`（开关，统一控制 Nano Banana 系列在 `gemini-generate-content` 下是否启用 Google Search 联网搜索），规则见下文两节。
  - 配置副本与本机应用：明确区分「导出副本」（仅下载脱敏或完整 JSON 副本，不改动本机生效配置）与「应用到本机」（选择外部 `providers.json` 副本，先预览差异再按合并/替换模式写入本机生效配置；合并模式默认保留现有服务、密钥与工作流，写入前自动备份原文件）。
- 默认提供商：提供商卡右侧的星标设为默认；卡片左侧默认显示拖动手柄，拖动只改变回退顺序。
- 输入栏胶囊：平铺展示所有已启用提供商下已启用的模型（`提供商 · 模型`），点选即同时写入 `default_provider` 与 `default_model`，与设置页和右侧标注工作台共用同一份配置；
  `default_provider` / `default_model` 失效时自动回退到第一个已启用提供商的首个已启用模型。
  切换后下一次生图请求即按新的默认提供商与模型路由；失败结果同样带 `provider`、`provider_model`，
  不会沿用上一次调用的提供商。没有 DSH 界面的宿主（Codex）不显示胶囊，仍按配置顺序及显式 `provider` / `model` 参数工作。

### 生成失败重试

`providers.json` 顶层提供两个字段，控制一次生图失败后是否重新提交，以及最多重新提交几次：

```json
{
  "retry_on_failure": false,
  "retry_count": 2
}
```

`retry_on_failure` 是开关，默认 `false`；`retry_count` 是额外尝试次数（0–10），默认 `2`。
这两项也能在设置页「设置」标签的「重试」分组里修改，保存后下一次生图请求即生效。
每次重试都会启动一次**全新的上游请求**，不会轮询或复用已经失败的请求结果。重试只针对限流、
并发不足、网关 5xx、超时和网络中断等临时失败；鉴权、参数校验等永久失败会立即返回。
已经拿到远端任务 ID 的失败、以及结果未知的提交（`submission_uncertain`）不会重试，
以免重复生成或重复计费。重试间隔按次数递增（约 1 秒、2 秒…），让出并发槽位。
成功后的结果会带 `generation_attempts` 和重试警告；失败时报错会注明总尝试次数。
`get_provider_status` 的 `generation_retry` 字段显示当前生效值。

### 生成复杂度（gpt-image-2.6）

`providers.json` 顶层的 `complexity` 是全局开关，取值 `false`（默认）、`"low"`、`"medium"`、`"high"`：

```json
{
  "complexity": false
}
```

- `false` 时请求里不带该字段，由 API 按默认值（high）规划。
- 设为档位后，只有 `openai-images` 且模型属于 gpt-image-2.6 系列的提供商会在生成与编辑请求里带上它；
  2.5 及更早版本、Gemini 和 Midjourney 一律不发送。
- 它不是工具参数，对话里的要求不会改变它；在设置页「设置」标签的「生成」分组或直接编辑文件修改。
- `get_provider_status` 的 `complexity` 字段显示 `setting`（配置值）和 `applied`（对所选提供商实际发送的值，不发送时为 `null`）。

### Google 搜索增强（Nano Banana 系列）

`providers.json` 顶层的 `google_search` 是全局开关，取值 `false`（默认）或 `true`：

```json
{
  "google_search": false
}
```

- 仅对 `gemini-generate-content` 下的 Nano Banana 系列模型生效；在设置页「设置」标签的「生成」分组或直接编辑文件修改，不是工具参数。
- 开启后，Nano Banana 2 / 2.1 / 3 会附带 `tools: [{"googleSearch": {"searchTypes": {"webSearch": {}, "imageSearch": {}}}}]`（网页 + 图片搜索）；Nano Banana Pro 附带 `tools: [{"googleSearch": {}}]`（网页搜索）。
- `get_provider_status` 的 `google_search` 字段显示 `setting` 和 `applied`。

保存前校验字段；文件在页面打开后被其他程序修改时会拒绝保存，并给出「重新读取并覆盖」，
不会被一次冲突卡死。每次保存先在配置目录
`backups/` 下备份原文件，再原子替换。页面接口 `/api/fmage.config`、`/api/fmage.config.reveal` 和
`/api/fmage.models` 位于 Desktop 的连接认证之内，仅本机所有者会话可访问。

配置改动**下一次请求即生效，不需要重启 DSH**：MCP 服务端每次工具调用都重新读取 `providers.json`
（服务端与工作流各自按调用读取，没有进程内缓存），所以页面保存或手工编辑后，下一次生图就会用新值。
原子替换保证读取方要么看到旧文件、要么看到完整的新文件。需要重启的只有：改 `FMAGE_CONFIG` 路径、
改 `api_key_env` 指向的环境变量，或改插件代码本身。手工把 JSON 改坏时，下一次请求会直接报解析错误，
不会静默沿用旧配置。

## Codex 兼容：个性化指令

在 Codex / ChatGPT 应用中使用时，禁用原生生图 skill 并向个性化指令中添加下面的内容。

### Image Generation And Editing

- For raster image generation, image editing, color correction, color optimization, retouching, background changes, style transfer, or any other task that produces or edits an image, use the Fmage plugin.
- Load and follow the `fmage:fmage` skill, then call `mcp__Fmage.generate_image`, `mcp__Fmage.edit_image`, `mcp__Fmage.generate_image_batch`, or `mcp__Fmage.edit_image_batch` as appropriate.
- Do not use Codex native `image_generation_call`, the `~/.codex/generated_images` output path, or a disabled generic image generation skill for these tasks.
- Do not use Shell/Python/PIL/ImageMagick scripts as a fallback for image generation or image editing unless the user explicitly asks for deterministic local pixel processing.
- If Fmage tools are not visible, first run proper tool discovery and `get_provider_status`. If the tools still cannot be called, report the blocker instead of silently switching to another image tool or local script.
- After any Fmage image call fails or returns partial results, stop and report the failure. Do not retry, change parameters, query providers to find an alternative, or switch providers unless the user explicitly asks or approves it. The only exception is Fmage's own `retry_on_failure`/`retry_count` configuration, which resubmits a fresh request internally before returning a failure.
- Treat Fmage `1k`/`2k`/`3k`/`4k` values as resolution tiers. For `openai-images`, the normalized `requested_size` is authoritative; when actual dimensions match it and no size warning is present, do not describe the output as undersized or compare it with `4096x4096`.
- Pixel dimensions outrank ratios: a stated `1920x1080` is sent as pixels rather than re-derived from a tier. A generate request defaults to the `2k` tier at the chosen aspect, while an edit with no explicit canvas keeps the reference's own pixels normalized to a legal size. `quality` never moves the tier. When a generate request names no canvas, `requested_size` is `auto` and the provider's returned dimensions stand as delivered.

## Image Entry Points

The plugin exposes seven independent skills while sharing one MCP server and one provider/transport layer:

- `Fmage 配置` (`fmage-config`) manages local provider configuration.
- `Fmage 图像生成` (`fmage`) is the default image entry and keeps the original understanding-and-expansion behavior.
- `Fmage 直传生图` (`fmage-direct`) is explicit-only. Invoke `/Fmage 直传生图` or `$fmage-direct` before the image request to preserve the prompt without expansion, translation, polishing, or paraphrase.
- `Fmage SVG` (`fmage-svg`) and `Fmage GIF` (`fmage-gif`) are explicit-only entries for the `generate_svg` and `generate_gif` tools. See "SVG and GIF output" below.
- `Fmage 图片退步` (`fmage-image-regression`) runs the fixed local regression pipeline.
- `Fmage 工作流` (`fmage-workflow`) runs configured RunningHub workflows.

The selected image entry is request-local and must be chosen before prompt interpretation or attachment inspection. Image task results use neutral fields such as `prompt_submitted`, `prompts_submitted`, and `prompt_mode`; legacy `revised_*` fields remain readable for older manifests.

New image records and tool results put `provider`, `provider_transport`, `provider_model`, and `prompt_mode` first, in that order when present. Other fields keep their relative order; compact tool results still omit transport details. Existing saved records are not rewritten.

## Local Runtime Refresh

`python scripts/refresh_local_runtime.py` refreshes the DeepSeek Desktop package first-class
alongside the Codex plugin cache. Both use host-private locations, never `~/.agents/skills`.
`--check` is read-only. Codex keeps skill and MCP catalogs per task, so start a new Codex task
after a refresh; this does not resubmit any image request.
See [host adapters](adapters/README.md).

Providers select a protocol: `openai-images`, `seedream`, `gemini-generate-content`,
or `midjourney`. The canonical `seedream` transport uses an OpenAI-compatible
`/v1/images/generations` JSON request and `/v1/images/edits` multipart request,
without a GPT model-ID gate. The old `seedream-ark` and `seedream-compat` choices
are retired from new configuration; a provider's name or hostname does not select
its transport. There are no channel-specific execution profiles or model allowlists
for OpenAI Images. For a relay that actually implements asynchronous images,
`async_mode=true` submits with `?async=true` and polls `/images/tasks/{task_id}`;
this is relay-specific, not evidence that the official Ark API supports the same
contract. Configure `image_field` as `auto`, `image`, or `image[]` to match edits.
`response_format` is a legacy DALL-E field and is never sent to GPT Image models; they always
return base64 image data. Task-status reads use `response_format=b64_json` independently.
Gemini supports explicit auth_scheme values x-goog-api-key (default) and bearer.
Explicit /v1 and /v1beta paths are preserved; an unversioned base URL uses /v1beta.
generation_config_format selects image-config (default, imageConfig) or response-format
(responseFormat.image, used by the supplied v1 documentation). The example 2.1 provider uses the latter.

Midjourney uses one independent adapter and one shared protocol contract that does not depend on
the model ID. Configure provider KC-MJ with transport=midjourney,
base_url=https://newapi.prompt-hubs.com, and the model ID taken from the relay's own model list
(for example mj-v8.2). Keep the API key in the local providers.json. The configured model
ID is an opaque server identifier: it is sent unchanged, without a local model allowlist or
model-dependent routing. Switching to another server-side ID does not change the client contract.
The relay selects the upstream. All requests submit JSON to
/v1/midjourney/generations and query /v1/tasks/{task_id}; no automatic model fallback occurs.
Generation controls remain in prompt, including --ar, --raw, --stylize, --q and unknown flags.
Existing --ar wins over natural-language ratios. No size, quality, resolution, n, or raw JSON
controls are added. MJ has native pixel dimensions, not configurable 2K/4K tiers. Reference
generation adds only image/images, preserving URL/data-URL/local-file input order (5 maximum).
Local files become data URLs; edit and generate use the same generation endpoint.
Post-generation actions are not implemented.

Midjourney saves every returned single-image slot (normally 4), records an optional grid
separately, and exposes count mismatches. Pending/query/download failures keep remote-task.json
without resubmitting. Explicit get_image_task_status(provider, remote_task_id) retrieves the
same task. Saved task identity retains the original model across model switches and requires
the original service and credential. Retrieval is not a new generation request.

### Seedream 5.5 image transport

Choose `seedream` for a **verified OpenAI-compatible relay**: JSON `POST
/v1/images/generations` for generation, multipart `POST /v1/images/edits` for
reference editing. The configured model ID is sent unchanged; no `gpt-image-*`
name gate applies. The retired `seedream-ark` and `seedream-compat` protocols are
not selectable for new providers. Preserve old provider URLs, keys, and models
until their request/response contract is explicitly verified; a `/v1` URL alone
does not prove compatibility. This change does not turn an Ark `/api/v3` endpoint
into an OpenAI-compatible endpoint.

For Seedream generation and editing, the transport always sends exact
`WIDTHxHEIGHT` pixel dimensions derived from the [official size rules and size table](https://docs.volcengine.com/docs/zh/ark/image-generation-api.md)
rather than bare tier strings such as `"2K"`. Native tiers are `1K`, `1.5K`, and
`2K` (default `2K`); unsupported higher tiers map down to `2K` and tiers below
`1K` map up to `1K`, each with a warning. Combined with the requested `aspect`
(or a ratio stated in the prompt, the primary reference image's shape on edits,
or `1:1` by default), standard ratios resolve directly to the official table
(for example `2K` + `1:1` → `2048x2048`, `2K` + `3:4` → `1776x2368`, `2K` +
`16:9` → `2816x1584`), while other ratios scale proportionally to the tier's
target pixel area (ratios outside `1:16..16:1` are clamped with a warning). An
explicit `WIDTHxHEIGHT` request is validated against total pixel area
`921600..8294400` for Seedream 5.5, `921600..4624220` for 5.0 Pro and
unrecognized endpoint IDs, and aspect ratio `1:16..16:1`, **without** GPT
pixel-multiple or edge restrictions. An invalid explicit size is reverse-mapped
before submission instead of failing: a ratio from the official size table maps to
that table's nearest entry (for example `512x512` → `1024x1024`, `640x360` →
`1424x800`), and any other ratio is scaled into the legal range; the result carries
a warning. Zero dimensions are still rejected. Layer decomposition (`decompose_image`)
continues to use official tiers (`1K`, `1.5K`, `2K`, `auto`). The transport does
not rewrite prompts.

`quality`, `moderation`, `complexity`, and `output_compression` are not native
Seedream request fields and are omitted. Explicit `quality` requests receive an
omission warning rather than silently changing fidelity or canvas. For a
transparent image, request `background=transparent` with `output_format=png`;
**actual alpha support on a particular relay must be checked from the returned
PNG**. Neither GIF, SVG, nor independent GPT `markup` is inferred from bypassing
the model-ID gate. Sidebar pen/box/text annotations use the existing flattened
reference path, not GPT `markup`.

An optional `async_mode=true` uses this relay's `?async=true` submission and
`/images/tasks/{task_id}` polling only if that relay supports it. This is not an
official Ark asynchronous API guarantee. Never automatically resubmit a paid
request with uncertain submission state. `output_format` selects image encoding;
`response_format` controls result carriage only when the selected relay supports
it.

808-SD relay probe (2026-11-17, `seedream-5.5`): an explicit `2048x2048`
request completed through `?async=true`, returning a task ID and a result after
25 status queries (about 154 seconds). Although the request contained
`background=transparent` and `output_format=png`, the original returned PNG was
RGB with no Alpha channel. A separate native `size="2K"` task was accepted but
failed upstream with HTTP 400; native tier support on this relay is not verified.
A synchronous `1024x1024` transparency request exhausted its 300-second test
budget without delivering an image. These observations do not establish that
all relays ignore transparency, nor do they identify the field responsible for
the upstream 400. No `quality` field was sent in these probes.

The explicit **Fmage SD分层** entry (`fmage-seedream-layers`) calls `decompose_image`
once with exactly one PNG/JPEG source. It returns the base, original transparent PNG layers,
and optional z_index/name/description/bounding_box/OCR metadata in the manifest. No contact sheet
or forced opaque layer conversion is performed. Decomposition accepts tiers only, preserves
source ratios and does not replace the latest ordinary edit input. Identified 5.5 models offer
max_images 2..100 (default 30 including the base) and optional text_recognition where the
selected synchronous endpoint supports them; Pro has a maximum of 17 outputs and no
adjustable count/OCR controls. Actual output count may be smaller.

Seedream does not automatically resubmit when a request may have been accepted.
If the selected relay offers asynchronous task retrieval, retain its task ID and
poll that same task; do not create a replacement generation. API keys and input
image bytes are excluded from manifests/checkpoints.

Source for 5.5 dimensions and transparency: [official Seedream 5.5 guide](https://docs.volcengine.com/docs/ark/seedream-5-5?lang=zh).

Nano Banana capabilities are shared across protocols and preserve the configured model ID:

| Family | Accepted model IDs | Resolution tiers | Thinking |
| --- | --- | --- | --- |
| Pro | nano-banana-pro, gemini-3-pro-image, gemini-3-pro-image-preview | 1K, 2K, 4K | No exposed control |
| 2 | nano-banana-2, gemini-3.1-flash-image, gemini-3.1-flash-image-preview | 512px, 1K, 2K, 4K | minimal (default), high |
| 2.1 | gemini-nano-banana-2.1, nano-banana-2.1 | 1K, 2K, 4K | minimal, medium (default), high |
| 3 | gemini-nano-banana-3, nano-banana-3 | 1K, 2K, 4K, 8K | minimal, medium (default), high |

The capability table follows the supplied Nano Banana documentation. Other Nano Banana families
are not supported. Alias recognition does not rewrite the model sent to a relay.

Nano Banana 3 notes (`gemini-generate-content` `/v1beta` + `image-config`, and `openai-images` relays):
- **8K and pixel-area sizing**: `8K` is sent only when explicitly requested (`resolution_user_requested=true`), and requires `/v1beta` + `generation_config_format="image-config"` on `gemini-generate-content`. Explicit pixel `size` maps tiers by pixel area (`sqrt(w*h)`), matching the official Nano Banana 3 dimension table across all 14 aspect ratios (including `1:4`, `4:1`, `1:8`, `8:1`).
- **Native background (`imageConfig.background`)**: Sent for Nano Banana 3 when `background` is supplied (`AUTO`/`OPAQUE`/`TRANSPARENT`; `background="transparent"` + `output_format="jpeg"` maps to `png` with a warning). On Pro / 2 / 2.1, `background` is omitted without failing. On `openai-images`, Nano Banana 3 also allows `background="transparent"` and official 1K–8K dimensions.
- **Output format (`responseFormat.image.mimeType`)**: On `gemini-generate-content` (`/v1beta`), Nano Banana 3 explicitly sends `generationConfig.responseFormat.image.mimeType` (`IMAGE_PNG` by default so opaque outputs request lossless PNG rather than NB3's default JPEG; `IMAGE_JPEG` when explicitly requested; `webp` is rejected because Gemini supports only PNG and JPEG). Pro / 2 / 2.1 do not inject `responseFormat.image.mimeType`. If a third-party relay strips `responseFormat` and still returns JPEG bytes, Fmage preserves the returned bytes without fake local re-encoding and emits a format-mismatch warning.
- **Thought-part filtering**: `gemini-generate-content` skips intermediate `part.thought == true` images when extracting outputs.
- **Hard mask editing (`BASE_IMAGE` + `MASK`)**: Available on `gemini-generate-content` (`/v1beta`, `image-config`) via `edit_image(mask=...)` or the Desktop sidebar's **硬蒙版 (Mask)** mode. Accepts a lossless binary PNG matching the EXIF-oriented first image (white `>127` tells the model to edit, black `<=127` to preserve; inputs above the 2K patch budget are downscaled together automatically). Fmage saves the provider's image bytes unchanged, including any edits outside the mask. It does not composite, resize or re-encode the result. Stratified `SVG_LAYERING` and `UPSCALE` are not wired into `generate_svg` / `edit_image` in this release.

Omitted timeout values use runtime defaults. Explicit positive request timeouts override provider
settings without a minimum floor. Explicit budgets are shared by reference download, submission,
polling and delivery; the helper allows a further 60 seconds for cleanup only when a budget exists.
Refresh removes the former forced timeout value 600 and never inserts a replacement.
Remote provider status requests retain a 30-second cap and batch/workflow foreground waits retain a 40-second window.

For image batches, `return_when: "completed"` means wait up to that 40-second window.
It may return `status: "running"`, `terminal: false`, the existing `task_id`, and an explicit
`next_action` calling `get_image_task_status` with that ID and `wait_seconds: 40`.
Follow this action with one waiter at a time; never repeat the image submission or replace it
with single-image calls to wait, since those create new billable requests. Increasing `timeout`
only changes the provider request budget. Local status calls default to a 40-second wait;
`wait_seconds: 0` reads immediately. These calls never submit generation.
`running_count` counts unsettled jobs and `pending_count` counts transport-returned pending jobs.
An unfinished batch remains `running` even if some images are ready. A terminal failed,
partial, or pending result ends this attempt; report it without automatic resubmission.
Here `terminal` describes the local batch lifecycle, not proof that an upstream pending task stopped.

Async tasks are queried immediately. No provider error resubmits generation or strips request fields.
Submission connection loss before a task ID is received records submission_uncertain and remote_status=unknown.
Once the existing full task ID is known, get_image_task_status with provider and remote_task_id
retrieves it using GET only; it never generates again. Local tasks still use task_id.
A keyless dry_run validates routing without contacting a provider.

GPT Image family checks use shared keyword patterns in
`config/gpt-image-model-families.json` for MCP and both OpenAI Images transports.
They accept provider namespaces, channel labels, case differences, and hyphen/underscore/space
variants, including `openai/gpt-image-2.5-sunburst`, while preserving the configured model ID
in the request. The GPT Image family defaults to `quality=high` across legacy, current,
and future numeric versions; the default does not depend on a `gpt-image-2` prefix.
An explicit supported quality selection is preserved. Extended `xhigh`/`max` quality is
confirmed for the 2.5 and 2.6 series (Sunburst and Flare, including dated snapshots) using
`openai-images`; other versions remain usable with base tiers and map extended requests to
`high` with a warning until support is confirmed.
Version boundaries distinguish 2.5 from 2.50 and 2.6 from 2.60; this is family recognition,
not typo correction or automatic provider/model switching.

### Markup annotations (gpt-image-2.5 / 2.6)

The hosts are separate. DeepSeek Desktop sets `FMAGE_SIDEBAR=1` for its annotation workbench below,
and its skill rules live in `adapters/deepseek/skill-annotations/`.

Codex has no `markup` argument. Its registration sets `FMAGE_CODEX_SESSIONS` instead: when the user
marks an image with Codex's own markup tool, `edit_image` finds the marked preview in the session
log and compares it with the original to recover a transparent layer. That layer goes out as
`markup`, or composited on other models. It needs no model call, and the prompt is sent unchanged.
A batch from one message, such as "give me 4 options", sends that one layer with every job. Marks on
a later image are refused before any provider request; move the marked image first. Codex comments arrive as prompt text and need none of this. Codex's own tool refuses images above 20
megapixels, so shrink those first.

GPT Image 2.5 and 2.6 accept a separate transparent PNG as the `markup` field of
`/images/edits`. The target image is sent untouched and the annotations arrive as their own
layer, so the model removes the marks instead of reproducing them. `edit_image` exposes this
as `markup` (a local path); `generate_image` and both batch tools do not accept it.

- The layer and the first input image must share one canvas. Fmage plans the reference fit once
  and applies it to both: an extension leaves the layer's added bars transparent, and a crop
  cuts both files with the same box.
- Rejected before any provider request: models outside 2.5/2.6, transports other than
  `openai-images`, `output_format` gif or svg, `primary_image_index` other than 0, a layer that
  is not a transparent PNG, mismatched dimensions, and the 16,777,216-pixel / 50 MB caps.
- Omitting `markup` appends no flag and writes no multipart part, so a flattened edit cannot
  carry a stray empty layer.

The Desktop sidebar adds an annotation workbench. It registers as a card on the right sidebar's
start page, not as a composer button, so the input rows stay as they were. It works on an image
that is already in the composer: drag its thumbnail in (or pick it from the list), draw with the
floating toolbar, and save.

Saving writes one transparent layer and nothing else — no copy of the image, no path in the
conversation:

- The layer lands in `<cache_dir>/annotations/<id>/` when the settings name a cache folder, and in
  the system temp folder (`%TEMP%\fmage\annotations` on Windows) when they don't or that folder
  cannot be written. A `meta.json` beside it records the mode, the canvas, and the comments.
- An unused layer stops attaching and is deleted after a day; a used one is deleted a day after
  its request. Both the next save and the next `edit_image` sweep expired entries.
- `edit_image` looks for the newest unused layer drawn on its first input image (by SHA-256, or
  for ordinary marks only, by a coarse luma fingerprint for a resized copy) and attaches it by itself: `--markup` on a
  2.5/2.6 `openai-images` provider, `--mask` (lossless binary PNG hard mask as `BASE_IMAGE` + `MASK`)
  on a `gemini-generate-content` `/v1beta` Nano Banana 3 provider when saved in **硬蒙版 (Mask)** mode,
  or a local composite (`--flatten-markup`) on any other model.
  A layer saved for another picture is left alone, and `annotation_waiting_not_matched` then only
  reports that such a layer exists. A used layer is retired; a failed request leaves it in place.
- Hard masks are matched **before** any similarity-based original recovery. Desktop computes the
  normalized attachment digest from the verified upload when the mask is saved. Only the original
  bytes or that exact Desktop attachment qualify; neither a similar picture nor the same aspect
  ratio is enough. After changing the selection, choose **完成** and then **保存**. Clearing the
  selection and saving withdraws the pending mask. Re-uploading the same image starts a new task.
- Having no layer is not an error: a swapped flatten, a comments-only save, and an edit after the
  layer was used all run without one.
- Comments are inserted into the composer as ordinary prose in the shape the user would type,
  `图像 1： 1. (x: 22.1%, y: 26%) …`, so they reach the prompt without a machine path.
- The annotated image has to be the first attachment, because that is the image the API treats as
  the edit target; the panel refuses to save a markup layer otherwise and points at "flatten".

Nothing is added to the draft except that comment block, and the panel never edits an attachment
in place. A flatten composite over the host's 50 MiB per-image limit is saved as WebP (quality
100), then scaled down if it is still too large.

The conversation hands tools a normalized copy of each attachment (at most 2048×2048 and 4 MiB).
On `openai-images` providers `edit_image` sends the original instead: the sidebar uploads every
composer picture to `<cache_dir>/originals/` (or `%TEMP%\fmage\originals`), and the edit swaps a
host copy for the stored original only when its pixels match block by block. The original is
oriented, converted to 8-bit sRGB, and kept within 16,777,216 pixels and 50 MiB. Any miss sends the
copy as before; the result's `original_restored` field records what was sent. Stored originals are
dropped after 7 days unused or when they pass 2 GB. Pictures already in a conversation before the
Desktop app restarts with this build have no stored original.

### SVG and GIF output

`generate_svg` and `generate_gif` are separate tools so the standard `generate_image`,
`edit_image`, and batch tools never produce these formats; they reject `output_format` svg/gif
outright. Both tools produce one result (n=1) and require the selected provider to use
`openai-images` with a gpt-image-2.6 model. They have no size, background, or compression
parameters. Low quality still needs `quality_user_requested=true`.

- SVG: generation-only, with no reference-image parameters. The returned payload is saved as
  UTF-8 XML in a `.svg` file.
- GIF: without references it uses `/images/generations`. With `images` (reference paths or URLs)
  or `use_latest=true` it uses `/images/edits`, the same multipart route as `edit_image`. The
  OpenAI guide says the edits endpoint does not output GIF, but the edit API reference lists
  `gif` and community tests report it works, so Fmage sends it and reports any upstream error.
- GIF: defaults to 16 frames at 80 ms per frame. `frame_count` accepts 2–16 (the current API
  limit; older docs said 64). `duration_seconds`
  is converted at 12 fps, and a conversion above 16 or below 2 frames is an error. Passing both
  `frame_count` and `duration_seconds` is also an error. `frame_duration_ms` accepts 20–2000 and
  is rounded to 10 ms. Frame size is always `auto`, which keeps the request within the API's
  8,294,400-pixel total budget.
- Results skip local size and dimension checks and are returned as a file path with a markdown
  preview, not as embedded MCP image content. They never replace `latest.json`, so `use_latest`
  edits keep pointing at the last raster image.

The plugin card supports at most three `interface.defaultPrompt` entries. Those card actions are separate from the seven skill entry points above, which are declared by each skill's `agents/openai.yaml`. To prevent a missing Fmage MCP catalog from silently falling back to native image generation, keep the generic image skill disabled and disable the host feature as well:

```text
codex features disable image_generation
```
# RunningHub 图片工作流

使用快捷命令 **Fmage 工作流**（`$fmage-workflow`）。默认配置“SeedVR2 放大”，分辨率档位为4（4K），
附上图片并选择命令即可直接运行，无需额外提示词或确认；未指定参数使用配置中的默认值。
明确要求列出、配置或查询任务时仅执行该操作；缺少必需图片时才询问图片。
在本机 providers.json 的 `workflow_connections.runninghub.api_key` 填入密钥即可；
设置页的 RunningHub 连接不显示名称，只保留 API Key 可编辑，Base URL 固定使用国际站
`https://www.runninghub.ai`。不必把密钥发送到聊天。配置示例见 `config/workflows.example.json`，
首次刷新自动补充缺失字段。

- “用SeedVR2放大这张图，6K”：仅本次使用 resolution_k=6，未指定时使用配置默认值4。
- “列出工作流”：显示名称和输入参数。
- “把默认工作流改为某名称”：更新 `active_workflow`。
- “运行这个公共工作流 <链接>”：使用它的 `workflow_id` 和 API 节点映射，不要用 `/ai-detail/`
  的 app ID。若页面只给 app ID，需要找到对应的 workflow ID，或导出该工作流的 API JSON。
- “继续获取任务 request_id 的图片”：恢复结果查询，不重新提交付费任务。

每个工作流保存 `workflow_id`、输入节点映射和 `output_node_ids`。公共工作流和私有工作流走同一个
ComfyUI 工作流接口 `/task/openapi/create`：公共工作流使用作者发布的 `workflow_id`，私有工作流使用
自己创建或复制后调整的 `workflow_id`。插件不按归属做限制，由 RunningHub 校验该 ID 是否可访问。

平台发布公共工作流时可能要求先创建 app，但 **app ID 和 workflow ID 是两个资源**。app 只暴露作者
挑选的少量输入；要获得工作流级的节点控制，必须使用 workflow ID 和 API 格式的 `nodeInfoList`。

多个工作流时，每次只执行一条。用户明确命名时按名称选择；未命名时使用 `active_workflow`。
插件本身不做语义匹配：模型根据 `list` 返回的名称和输入选择；无法唯一对应时会先询问或列出，
不会自动猜测，不会按内容给工作流排名，也不会在失败后切换到另一个工作流。

多个工作流共用 connection。同一节点结构且只替换 ID 时可以直接修改。输入支持 PNG/JPEG/WebP
（每张最多 30 MB）；输出支持 PNG/JPEG/WebP（每张最多 100 MB），按配置节点收取全部图片并保留原始字节。
`output_node_ids` 为必填，插件只下载这些节点返回的图片，避免把预览图一起取回。
输出使用本次 output_dir、全局 output_dir 或配置目录下 outputs/workflows，图片直接保存到该目录，
使用任务编号、图片序号和随机后缀避免重名，不再创建任务子文件夹。已保存的历史路径保持有效。
status 调用内部每10秒查询一次，等待窗口约40秒，省去对话中的单独 sleep 命令。
PNG 结果同时返回宽高和格式，避免再执行命令读取尺寸。
任务记录位于配置目录 workflow-tasks，不保存密钥。返回本地文件路径供对话预览和打开。
提交遇到不确定网络错误不会自动重发；先在 RunningHub 任务记录中核对任务 ID。
下载失败保留已保存图片和任务 ID，经用户确认后重取结果。结果链接失效或平台清理结果后，
不能保证恢复，所以成功后应及时下载。当前只接收图片输出；
视频、音频、加密工作流密码、webhook 和输出重定向暂不支持。
测试使用模拟 API，不代表已对账号权限、模型环境和真实 CDN 完成验证。
