# DeepSeek Harness 桌面版适配

工具名使用 mcp__Fmage__ 前缀，例如 mcp__Fmage__generate_image、mcp__Fmage__edit_image。
只使用当前请求选择的入口；/fmage-direct 或用户明确说“Fmage 直传生图”才选择直传；/fmage-svg、/fmage-gif 或用户明确说“Fmage SVG”“Fmage GIF”才使用 generate_svg、generate_gif。/fmage-seedream-layers 或用户明确选择“Fmage SD分层”才使用 decompose_image，不要为该入口加载普通生图或直传技能。普通生图使用 fmage。命令的展示名称以当前宿主的技能菜单为准。
附件使用宿主给出的可读取本地路径；若只有附件标识，先用宿主的附件能力解析路径，不得把标识当作文件路径。输出使用工具返回的图片和文件链接；不能预览时交付实际保存路径。
提供商配置位于 DeepSeek 自己的数据目录（默认 `~/.dsh/fmage/providers.json`）；`FMAGE_CONFIG` 可指定其他文件。
