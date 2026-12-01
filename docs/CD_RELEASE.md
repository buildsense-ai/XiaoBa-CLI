# 桌面端 CD 发布说明

这条 CD 只负责桌面端安装包发布。

## 触发规则

- 推送匹配 `v*` 的 tag 会触发 GitHub Actions 发布流程
- 可以在 `main` 手动运行 Desktop Release CD，重试最新且尚未公开的稳定 tag
- 当前 workflow 文件为 `.github/workflows/release.yml`

## 版本规则

- 发布时版本号以 tag 为准，例如 `v0.1.2` 会注入为 `0.1.2`
- 如果没有 tag，默认版本来自 `package.json`
- Dashboard 显示、CLI 版本、Release 版本名都会跟随这一套规则

## 标准发布步骤

1. 确认代码已经合入并推送到远端分支
2. 如需更新默认版本，先修改 `package.json` 里的 `version`
3. 确认 CatsCompany 的兼容清单中声明的每个配套协议都已包含在当前待发布 commit 中，并且配套客户端/服务端的上线顺序已经完成
4. 创建发布 tag，例如：

```bash
git tag v0.1.2
git push origin v0.1.2
```

5. 等待 GitHub Actions 完成各平台构建和 Release 发布

## Workflow 会做什么

1. 在 macOS、Windows、Linux 三个平台分别执行 `npm ci`
2. 在 `release-preflight` 中读取 CatsCompany 的跨仓兼容清单，检查被 tag 的准确 commit 是否包含所有最低客户端协议 commit
3. 运行 `node scripts/inject-version.js`
4. 构建三端 Electron 安装包
5. 上传各平台产物为 workflow artifacts
6. 上传并确认 CDN 不可变产物
7. 创建 draft GitHub Release，并挂载三端安装包
8. 最后发布更新元数据，核对 CDN 内容后再公开 GitHub Release

## TOS 上传失败时从本机补传

适用于四个桌面平台和 Worker 已完成构建、`release` job 在上传阶段失败或取消，且该版本还未公开的情况。原运行必须使用本节对应的 workflow，且 Actions 制品仍在保留期内。

1. 记下原运行的 Run ID。等待其结束，或取消卡住的运行并确认已停止。如果同一 tag 还有其他发布运行，等它停止后再补传。
2. 在 Linux 或 Windows WSL 中准备 GNU coreutils、`gh`、`jq` 和 AWS CLI v2。用有权重跑 Actions 的账号登录 `gh`，在 AWS CLI 中配置有香港源桶对象读取和写入权限的 TOS profile。可在当前终端设置 `HTTPS_PROXY`，使用该终端能连到的本机代理。
3. 在仓库目录运行以下命令。将 `tos-release`、`v1.2.3` 和 `123456789` 换成实际 profile、版本和 Run ID。

   ```bash
   AWS_PROFILE=tos-release bash scripts/upload-desktop-release-payloads.sh --from-run v1.2.3 123456789
   ```

4. 执行补传成功后打印的 `gh run rerun --repo buildsense-ai/XiaoBa-CLI --job ...`。它续跑原 `release` job，继续使用原运行的构建制品。

本机脚本从原运行下载桌面安装包和 blockmap，上传到香港 `github-hk` 桶。对象大小、SHA-256 元数据和 Cache-Control 全部一致时跳过上传。Actions 续跑时执行同一检查，然后确认广州复制、发布私有 Worker 制品、下载校验公开桌面包、切换四个更新清单并公开 GitHub Release。

## 产物说明

- macOS：供手动安装的 `.dmg`，以及供自动更新使用的 `.zip`（x64、arm64 各一套）
- Windows：`.exe`
- Linux：`.AppImage` 和 `.deb`

## 注意事项

- 构建阶段的 `electron-builder` 已固定为 `--publish never`，不会在单个平台构建时提前发布
- 真正的 GitHub Release 只会在最后一个 `release` job 中统一创建
- `release-prod` 必须配置两项 TOS 凭据；缺失时发布会硬失败
- macOS 构建后必须验证清单、DMG、ZIP 的大小和 SHA-512；当前沿用未签名分发和用户手动确认安装的方式
- 发布完成后会逐字节比对 CDN 元数据，并流式核对远端 DMG、ZIP 的 SHA-512；HTTP 200 本身不算发布成功
- GitHub Release 在远端验证完成前保持 draft，避免留下“Release 已公开但自动更新未完成”的半发布状态
- 如果 tag 打错了，先删除远端 tag，再重新打正确的 tag
- `scripts/release.sh` 是旧流程遗留，不作为当前标准发布入口
- 如果 CatsCompany 分支还没有兼容清单，preflight 会输出明确的 rollout skip；一旦清单存在，缺少配套 commit 会直接阻断发布，不能用 warning 放行
