# 宿主适配与本机刷新

DeepSeek Harness Desktop 是主宿主，功能与验证以它为基准；Codex 为兼容宿主。VS Code 兼容已移除。
维护源只有仓库的 `skills/`、`mcp/`、`scripts/`、`config/` 和 `adapters/`。
Codex 使用原生 `.codex-plugin/plugin.json`。DeepSeek Desktop 用户可用 `github:lhc1119692022/fmage` 直接安装根目录的 Cordis bundle，Host 在读取技能时应用 Desktop 适配。
本机开发刷新仍由 `scripts/harness_plugins.py` 构建独立包。两种入口共用原生技能和适配规则，发布步骤见 [GitHub 发布指南](../docs/desktop-github-release.md)。

| 宿主 | 角色 | 产物 | 本机注册 |
| --- | --- | --- | --- |
| DeepSeek Harness Desktop | 主宿主 | `dsh-fmage-<version>.tgz` Cordis bundle（含设置页） | 仅 `profiles/desktop` 的依赖与 bundles |
| Codex | 兼容 | 原生版本缓存 | `fmage@personal` |

## DeepSeek 设置页

`adapters/deepseek/` 包含五部分：`index.mjs`（Host 半：技能、MCP、运行心跳与配置路由）、
`config-api.mjs`（`providers.json` 的读写、校验、掩码、备份与原子替换）、
`annotation-api.mjs`（标注工作台的文件落盘与回读）、`originals-api.mjs`（输入框原图的旁路缓存）和 `client.js`
（浏览器半，经 `window.__ModuleLoader__.load` 注册，向 `settings.section` 插槽贡献「Fmage 生图」页，
向 `conversation.input.right` 插槽贡献输入栏生图胶囊，
并在右侧栏「开始」页注册一张「Fmage 工作台」卡片、向 `sidebar.right.pane.tab` 注册其正文）。胶囊与设置页共用同一个读取、摘要校验和写入路径，
只写 `default_provider`；没有该插槽的宿主不会挂载它，行为退回配置顺序和显式 `provider` 参数。
包清单声明 `dsh.client.platform = web` 与 `exports["./client"]`，由宿主的 client 模块扫描器加载。
浏览器半只 `require` 宿主共享的 `react` 与 `@deepseek-ai/dsh-client-ui-primitives`，无需构建步骤。

Host 半在 `connection` 服务可用时注册精确路由：`GET/PUT /api/fmage.config`、
`POST /api/fmage.config.reveal` 与 `POST /api/fmage.models`。它们位于 Connection 认证栅栏内，
只有 owner 会话可访问；读取结果只含掩码密钥，完整值仅在用户点击显示时单独返回。模型列表接口
按当前表单的 Base URL / API Key 向上游请求模型清单，未保存的改动也可直接拉取；如果未填写新密钥，
Host 使用已存条目或 `api_key_env` 指向的环境变量，且不会把密钥回传给浏览器。保存要求携带读取时的
文件摘要，避免覆盖其他进程（如 `workflow_image set_default`）的并发修改。`tests/deepseek_config_api.test.mjs`
与 `tests/deepseek_settings_client.test.mjs` 覆盖接口与页面注册；后者需要本机 DSH 源码的 React。

同一组路由里还有 `GET` / `POST /api/fmage.annotation`，服务侧栏标注工作台：保存时只接收一张透明
标注层和它的元数据（模式、画布尺寸、评论），校验 PNG 签名后按 `<id>` 写 `layer.png` 与 `meta.json`。
它优先落在设置里「缓存目录」（`providers.json` 的 `cache_dir`，相对路径按该文件所在目录解析）下的
`annotations/`；没有设置，或该目录无法写入时，落在系统临时目录 `%TEMP%\fmage\annotations/`。
MCP 两处都读。这是缓存而不是长期数据：未使用的层一天后失效并删除，用过的层保留一天便于排查；
下一次保存和下一次 `edit_image` 都会顺带清理，路径全部服务端生成。基准图不复制，仍是输入框里的那张附件。

MCP 侧在 `edit_image` 发请求前取“最新且未被使用”的那一层自行附加：`openai-images` + 2.5/2.6 走
`--markup`，其它模型走 `--flatten-markup`（本地把层合成进第一张图再发）。因此对话里不再出现任何
路径；评论按 `图像 1： 1. (x: 22.1%, y: 26%) …` 的普通文字插入输入框，由模型自然读入提示词。
用过的层会写 `consumedAt` 退休，失败的请求不动它。

层按原图尺寸绘制，而对话交给模型的往往是宿主规范化后的副本（例如 2368×1776 → 2364×1773）。
两者比例一致（每边误差不超过 1 像素的取整）时，transport 在运行目录里把层按预乘 alpha 重采样到第一张
输入图的尺寸再发送或合成；比例不同仍报错。

### 原图旁路

对话交给工具的是宿主规范化后的副本（不超过 2048×2048、4 MiB，带元数据或超限时重新编码），
输入框里却还是用户选的文件。浏览器半在插件加载后就开始观察输入框：每张图（包括「合成」保存后换进去的
标注图）一出现，就读出字节、算 SHA-256 与 16×16 亮度指纹，以 `application/octet-stream` 流式
`POST /api/fmage.original` 上传（上限 64 MiB；Host 缓冲路由只收 16 MiB，所以这条是 streaming 路由）。
已存的图只发一次 `GET` 查询。上传失败不提示也不重试，附件本身、顺序和对话内容都不变。

存放在 `<cache_dir>/originals/<sha256>/`，没有或不可写时在 `%TEMP%\fmage\originals/`，每张一个目录：
`original.<ext>` 加 `meta.json`（尺寸、格式、指纹、状态与时间）。上传中写 `status: "uploading"`，
完成后原子换成 `ready`。每次上传都会清理：7 天没在输入框出现、也没被编辑用过的删除；总量超过 2 GB
时从最久未用的开始删；1 小时内被编辑用过的不删；10 分钟还没传完的视为中断。

`edit_image` 只在 `openai-images` 渠道上替换，且只看路径在宿主附件库
（`attachments/v1/objects/<xx>/<sha256>`）里的输入。对每张这样的副本，先按指纹与比例挑出候选（像素不少于副本）；
候选还在上传时最多等 5 秒。`scripts/original_restore.py` 把候选按 EXIF 摆正、转 8 位 sRGB、缩到副本尺寸，
逐块比较，误差在 JPEG/WebP 重编码范围内才算同一张图。命中后把原图复制进本次运行的临时目录发送：
无需改动时就是原文件，否则重新编码；超过 16777216 像素（`--markup` 对第一张图的上限）或 50 MiB 时按比例缩小。
任何一步不成立都静默发送副本。结果与清单里的 `original_restored` 记录发出的尺寸和副本尺寸；
这些能力只在 DeepSeek 启动时设置的 `FMAGE_SIDEBAR=1` 下启用，Codex 不支持。有等待中的标注层却没匹配上时记 `annotation_waiting_not_matched`。只是状态字段，不进提示词；它表示缓存里有别的图片的未用标注层，不代表本次请求带了或丢了标注。

「合成」保存的标注图超过宿主 50 MiB 单图上限时，改用 WebP（质量 100）；仍超就按比例缩小到放得下。

工作台顶部一条浮动栏：「标注」进入画笔、箭头、方框、椭圆、文字和橡皮（粗细滑块只在这里出现），
「添加评论」在图上落编号评论，「分层 / 合成」切换上述两种发送方式（非 2.5/2.6 模型只能合成），「保存」写出图层。
画布支持滚轮缩放、空格或中键拖动平移；文字在图上直接输入，可重新编辑、拖动、旋转和缩放；橡皮会把层上对应区域真正擦成透明。
`--check` 另外在隔离 profile 中启动真实 Cordis 服务，要求 client 模块图里有 `dsh-fmage` → `client.js` 这一行，
因此“页面被宿主发现”是每次刷新都会复验的，而不是只看文件是否在包里。

`python scripts/harness_plugins.py --build` 导出 TGZ，默认放在 `%LOCALAPPDATA%/Fmage/packages`。
只打包明确列举的运行文件、示例配置、Skill 和适配器，不包含真实 providers.json、密钥、测试或本机安装记录。
同步目录时，构建清单 `.fmage-build.json` 记录本次拥有的路径；下一次同步会删除上一版拥有、本次已不再打包的文件，
所以移除某个模块（例如退役的传输）后，安装副本里不会留下旧文件。没有该清单的旧安装按 `scripts/*.py` 兜底清理一次。
包仍需要 Node 和带 Pillow 的 Fmage Python 环境；本机优先使用已配置的 FMAGE_PYTHON，
或现有 `~/.codex/runtimes/fmage-3.14/Scripts/python.exe`。不安装全局依赖、不修改 PATH。

DeepSeek 适配的 Harness 最低版本为 `0.2.0-rc.2`，两个 `@deepseek-ai/dsh-*` peer 均声明
`>=0.2.0-rc.2`，不设置未来版本上限。Harness 原生兼容性检查包含预发布版本，因此后续 alpha、
beta、rc、正式版和更高主版本不会仅因版本号被拦截。Cordis 的独立依赖范围保持 `~4.0.4`。
版本放行不代表已验证未来接口兼容；刷新时通过登记运行时的实际加载测试检查当前版本。
适配器使用原生技能服务、`mcp__Fmage__*` 工具名和 Cordis 生命周期。注册七个 Skill，直传、SVG 和 GIF 仅允许显式调用。
Skill 文件变化后失效技能目录缓存；工具进程和插件 JS 由宿主的 HMR 按文件变化重载。
`.fmage-runtime.json` 每五秒记录已加载版本、内容摘要、进程和 MCP 注册数量。
检查要求心跳新鲜且摘要匹配，旧进程或旧版本记录不能作为当前运行成功的证据；记录不进入包。

安装与校验使用本机明确登记的运行时。Electron 安装使用应用随附的 dsh 命令：

```text
"D:/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd" plugin --profile desktop add "<TGZ路径>" --prefer-offline --ignore-scripts
```

本机同步也使用版本化 TGZ，通过包管理器安装为 `profiles/desktop/node_modules/dsh-fmage` 实体目录。
不要使用 `link:` 或 Windows Junction：本机桌面版曾在重启后无法解析链接包，实体目录对照可正常解析。
`%LOCALAPPDATA%/Fmage/deepseek/dsh-fmage` 只作为构建副本，运行路径在 Desktop profile 内。
后续刷新同时更新 TGZ 和实体安装内容，只操作登记的 Desktop profile，不复制到 Web profile 或宿主源码仓库。
不使用其他 npm 安装的全局 dsh CLI，也不终止运行中的图像请求。

### 热插拔更新（宿主运行中）

Desktop 运行中时，直接在它背后替换 `node_modules/dsh-fmage` 会失败：宿主里的 MCP 子进程占着这个目录
（插件的 `cwd` 就是包根目录），Windows 不允许重命名被占用的目录；而且 HMR 只监听 `dsh.profile.bundles`
这类有序列表变化，单纯的依赖清单变化不会触发重新组合，所以外部 pnpm 装完也不会生效。

因此宿主运行时的安装走宿主自己的重载语义：先从 `dsh.profile.bundles` 移除 `dsh-fmage`，宿主随即卸载插件、
释放目录（插件的 disposer 会删除 `.fmage-runtime.json`，这就是卸载完成的握手信号）；再用登记的运行时执行
`dsh plugin add`；最后把 `dsh-fmage` 放回列表，宿主重新组合并加载新版本。
脚本等待新版本心跳出现才报告 `hot`，因此“安装成功”与“运行中已生效”一致。
这里的“生效”只覆盖 Host 半（技能、MCP、设置路由）。`client.js` 属于浏览器半，Electron 不使用 Web 的
`/plugins/events` SSE 热换路径；client 图在应用启动时快照，必须完全退出并重开桌面应用后渲染进程才会
重新加载新的客户端模块，仅刷新页面不会更新。
卸载后 45 秒内没等到卸载信号、或重装后 60 秒内没等到新版本，都会明确失败而不是假装成功；
`finally` 会恢复 bundle 选择，安装失败时旧版本继续可用。宿主未加载该插件时退回原有的 CLI 安装路径。

`dsh plugin` 只把参数转发给 pnpm，不会选入组合包，所以选择状态由脚本自己维护。
刷新过程中 Fmage 的 MCP 工具会短暂下线；不要在生图请求进行时执行刷新。

从 Electron 改为源码启动时，显式登记现有源码目录，再执行正常刷新：

```text
python scripts/harness_plugins.py --register-deepseek-source "D:/deepseek-harness"
python scripts/refresh_local_runtime.py
python scripts/refresh_local_runtime.py --check
```

只同步或检查 DeepSeek 时，可运行 `python scripts/harness_plugins.py`
和 `python scripts/harness_plugins.py --check`；这条独立入口不依赖 Codex 重装辅助脚本。

登记会备份并更新本机 `harness-installations.json`，保留 profile 与产物路径；
源码路径只保存在本机记录，不进入插件包。源码安装在该仓库目录中通过 `node --import tsx/esm`
运行安装入口 `scripts/deepseek_source_cli.mjs`，调用源码 `apps/cli/src/bin.ts` 的 `runCli`，
传入 `plugin --profile desktop add <TGZ> --prefer-offline --ignore-scripts`。
入口使用 CLI 原生的 `packageManager` 参数指定源码 `node_modules/pnpm/bin/pnpm.cjs`；
运行前校验它与仓库 `packageManager` 固定版本一致，避免全局 pnpm 版本与缓存格式差异。
CLI 自身的参数解析、profile 文件锁和兼容性检查保持生效。
Electron 与源码模式均优先使用本地缓存（`--prefer-offline`）；缺少已有依赖的 registry 元数据时允许 pnpm 查询，以完成其供应链检查。
不禁用策略检查、不自动重试失败的安装，也不执行依赖生命周期脚本。
与源码启动脚本使用相同的 CLI 和 tsx 依赖。`DSH_HOME` 按登记的 profile 明确设置，
避免调用者的环境变量将安装写入另一个 profile。
必须预先具备该源码的依赖与构建结果；脚本不会切换全局 CLI、构建宿主或绕过宿主兼容性检查。
旧 Electron 登记继续受支持；路径缺失时明确报错，不按相似目录名称自动切换运行时。

`%LOCALAPPDATA%/Fmage/harness-installations.json` 记录本机源仓库、两个目标目录和导出目录。
完成首次配置后，现有 `refresh_local_runtime.py` 先刷新 Codex 版本与配置，再同步 Desktop 产物。
`--check` 验证源文件和压缩包一致性、DeepSeek 实体目录及 TGZ 依赖，
并使用登记运行时的原生加载器在临时 profile 中启动真实 Cordis 服务，核对七个 Skill 和十个对外列出的 MCP 工具。
宿主提供版本检查器时，同一测试还验证最低版本边界、后续预发布版本和跨主版本的放行规则，不添加兼容性豁免。
源码模式使用 CLI 的 `apps/cli/package.json` 作为依赖解析入口；Electron 模式使用随附 CLI 的入口。
该测试不使用解析器替换或服务 mock，不加载用户会话，不调用付费模型，也不会写入实际桌面的运行记录。
当前桌面进程的状态另外通过运行心跳报告；版本不一致明确报告需要重载。
