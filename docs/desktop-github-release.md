# 通过 GitHub 安装和发布 Fmage Desktop

## 用户安装

这些改动合并并推送到仓库后，在 DeepSeek Harness Desktop 的「插件 → 添加插件」输入以下一行，点击安装。

```text
github:lhc1119692022/fmage
```

该写法解析到 GitHub 仓库的默认分支。DSH 使用自己的包管理器获取仓库并加载根目录的插件清单。首次使用时，在「设置 → Fmage 生图」填写自己的平台地址和 API Key。运行时优先使用 Desktop 内置 Python，精简版宿主需提供 Python 3，图片处理功能需要 Pillow。

`@用户名/包名` 是 npm 作用域包名。GitHub 直装使用上面的 `github:` 写法，或完整仓库地址。

## 新版提醒和更新

打开 Fmage 设置页会向 GitHub 查询最新正式 Release，也可点击「检查新版」，或关闭自动检查。常规结果缓存 15 分钟，网络错误缓存 30 秒，查询超时为 5 秒。

看到新版后，等生成任务结束，在「插件」卸载 Fmage，再用同一行安装。保留 `~/.dsh/fmage` 数据目录，可保留平台配置、密钥及生成记录。安装后按宿主提示重新打开 Desktop，以加载界面改动。

此简写采用默认分支。DSH 的 Git 原生更新入口要求固定提交并由插件索引提供新版本信息，当前直接仓库方案采用设置页提醒和手动重装。

## 维护者发布

1. 修改源代码，更新根目录 `package.json` 中的 `version`，使用递增的稳定版本，例如 `0.1.1`。Codex 本地版本标记独立管理。
2. 测试通过后，将本次代码和根目录清单一起提交并推送到默认分支。
3. 在该提交上创建对应标签并推送。

   ```bash
   git tag fmage-v0.1.1
   git push origin fmage-v0.1.1
   ```

4. GitHub Actions 会核对标签与根包版本，测试源码入口和独立安装包，生成 GitHub Release 并上传已验证的 `.tgz` 文件。成功后，Fmage 设置页的检查就能读到该版本。

发布使用仓库内置的 `GITHUB_TOKEN`，在仓库 Actions 设置允许该工作流执行即可。源码通过默认分支提供，Release 提供版本提醒和归档。因此应先推送完整代码，再发布对应标签。始终按递增版本发布，工作流会把最近成功发布的版本设为 GitHub latest。

## 本地验证

```text
python -m unittest discover -s tests -p "test_desktop_*.py"
node --test tests/deepseek_release_check.test.mjs tests/deepseek_config_api.test.mjs tests/deepseek_settings_client.test.mjs
```

需要归档时，在仓库外构建独立包，然后用 `npm pack --ignore-scripts` 生成通用包格式。这里的 `npm pack` 是本地打包步骤。

```text
python scripts/build_desktop_npm.py --version 0.1.1 --out <仓库外空目录>
python scripts/smoke_desktop_npm.py --package <解包后的目录>
```
