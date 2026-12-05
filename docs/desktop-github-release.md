# 安装和发布 Fmage Desktop

## 用户安装

首次发布后，在 DeepSeek Harness Desktop 的「插件 → 添加插件」输入包名并安装：

```text
dsh-fmage
```

也可以使用 GitHub 仓库直接安装：

```text
github:lhc1119692022/fmage
```

安装完成后，在「设置 → Fmage 生图」填写自己的平台地址和 API Key。运行时优先使用 Desktop 内置 Python；精简版宿主需要提供 Python 3，图片处理功能还需要 Pillow。

## 新版提醒和更新

打开 Fmage 设置页会向 GitHub 查询最新正式 Release，也可点击「检查新版」，或关闭自动检查。常规结果缓存 15 分钟，网络错误缓存 30 秒，查询超时为 5 秒。

看到新版后，等生成任务结束，在「插件」卸载 Fmage，再按原来的安装方式重装。保留 `~/.dsh/fmage` 数据目录，可保留平台配置、密钥及生成记录。安装后按宿主提示重新打开 Desktop，以加载界面改动。

## 维护者发布

发布由推送 `fmage-vX.Y.Z` 标签触发。工作流会先测试源码入口和独立安装包，然后同时发布 npm 包和 GitHub Release。

### 第一次：配置 npm 受信任发布者

npm 要求发布账号启用双重认证。先在 https://www.npmjs.com/settings/lhc1119692022/tfa 启用验证器 App 或安全密钥，并保存恢复代码。

需要 npm CLI 11.15.0 或更高版本。登录 npm 后，在仓库根目录执行：

```bash
npm login --auth-type=web
npm trust github dsh-fmage --file publish-desktop-npm.yml --repo lhc1119692022/fmage --env npm-publish --allow-publish -y
```

也可以在 npmjs.com 的包设置里手动填写 Trusted Publisher：发布者选 GitHub Actions，组织或用户填 `lhc1119692022`，仓库填 `fmage`，工作流文件名填 `publish-desktop-npm.yml`，环境填 `npm-publish`。如果页面提供“允许的操作”，要勾选允许 `npm publish`（当前 npm 默认可能只允许 staged publish）。

首次使用 `npm trust github` 时如果包还不存在，npm 会把它登记为待首次发布的受信任发布者。配置完成后不需要在仓库保存任何 npm token。

### 之后：提交并打版本标签

1. 修改代码，把根目录 `package.json` 的 `version` 更新为递增的稳定版本，例如 `0.1.1`。Codex 本地版本标记独立管理。
2. 测试通过后提交并推送到默认分支。
3. 在同一个提交上创建并推送标签：

   ```bash
   git tag fmage-v0.1.1
   git push origin fmage-v0.1.1
   ```

4. GitHub Actions 会核对标签与根包版本，测试、打包并验证 `.tgz`，然后发布 npm 包、创建 GitHub Release。成功后可在 npm 查看 `https://www.npmjs.com/package/dsh-fmage`，Fmage 设置页也会读到新的 GitHub Release。

源码通过默认分支提供，Release 提供版本提醒和归档。请始终按递增版本发布，工作流会把最近成功发布的版本设为 GitHub latest。

## 本地验证

```text
python -m unittest discover -s tests -p "test_desktop_*.py"
node --test tests/deepseek_release_check.test.mjs tests/deepseek_config_api.test.mjs tests/deepseek_settings_client.test.mjs
```

需要归档时，在仓库外构建独立包，然后生成通用包格式：

```text
python scripts/build_desktop_npm.py --version 0.1.1 --out <仓库外空目录>
python scripts/smoke_desktop_npm.py --package <解包后的目录>
```
