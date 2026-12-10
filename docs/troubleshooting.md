# 排错

下面引号里的提示都是 BadBot 实际输出的文字，可以直接搜。先看浏览器提示，再看服务日志（`pnpm start` 直接打在终端；systemd 用 `journalctl -u pibot -e`，Docker 用 `docker compose logs --tail=200 pibot`）。

## 安装和启动

1. **现象：**`pnpm: command not found`。**原因：**没装 pnpm。**怎么办：**运行 `corepack enable`（Node.js 自带），它会按 `package.json` 里写的版本提供 pnpm；提示找不到 corepack 时（Node 25 起不再自带），先 `npm install -g corepack`。

2. **现象：**“BadBot 需要 Node.js … 或更新版本，当前是 …”。**原因：**BadBot 要 Node.js 22.19.0 以上，发行版自带的 Node 往往是更早的 22.x。**怎么办：**从 [nodejs.org](https://nodejs.org) 或 nvm、fnm 装 22.19 以上的版本，再重新 `pnpm install`。

3. **现象：**“端口 … 已被占用，可能已经有一个 BadBot 在运行”。**原因：**8787 上已经有程序在监听，常见的是之前启动的 BadBot 还没停。**怎么办：**打开 <http://127.0.0.1:8787> 看看是不是它；要同时再跑一个，换端口和数据目录：`PIBOT_PORT=8790 PIBOT_DATA_DIR=./data-2 pnpm start`。

4. **现象：**`Cannot find module '…/dist/main.js'`，或日志里有“web UI not built; serving the API only (run pnpm build)”、打开网页只看到 `Route GET:/ not found`。**原因：**还没构建，或 `git pull` 之后没重新构建。**怎么办：**在仓库根目录运行 `pnpm install && pnpm build`，再启动。

5. **现象：**忘了密码。**怎么办：**在服务器上运行 `pnpm admin set-password`（Docker 里是 `docker compose exec pibot node packages/server/dist/admin.js set-password`），会登出所有浏览器。

6. **现象：**“还没有模型密钥”，或“… 未配置 API 密钥，请到「设置 → 模型与密钥」填写”。**原因：**默认模型那一家没有密钥。**怎么办：**在「设置 → 模型与密钥」填一家的密钥并点“测试”，再把默认模型换成它。只想先看看界面，用 `PIBOT_FAKE_MODEL=1 pnpm start` 启动离线演示模型。

## 运行中

1. **现象：**“数据目录 `…` 已被占用：pid …，地址 …”。**原因：**同一个数据目录已有健康实例，或旧实例仍在运行。**怎么办：**打开提示的地址；确认旧进程已停止后再启动。只有确认进程不存在且心跳已过期时才删除残留的 `pibot.lock`。

2. **现象：**“数据库来自更新版本的 BadBot（迁移 N），当前版本只认识到 M”。**原因：**正在用旧版本启动已经升级过的数据库。**怎么办：**升级 BadBot 到能识别迁移 N 的版本，或停止服务后用升级前备份执行 `admin restore`；迁移保护不会允许强行降级。

3. **现象：**启动时报“database integrity check failed for …”或“无法打开数据库 …”。**原因：**数据库文件结构损坏、磁盘故障或不完整复制。**怎么办：**停止服务，保留原目录，先用最近的异机备份恢复；不要直接删除 `pibot.db`。迁移前快照只用于迁移回退，不是完整备份。

4. **现象：**“请在服务器本机打开此页面完成设置”。**原因：**首次 setup 只接受回环请求，公网反向代理不能直接完成初始设置。**怎么办：**在服务器本机打开，或使用 `ssh -L 8787:127.0.0.1:8787 host` 建立隧道后打开 `/setup`；也可运行 `admin set-password`。

5. **现象：**登录后立即掉线、重复回到登录页。**原因：**HTTPS 代理没有传 `X-Forwarded-Proto: https`，或设置了代理头却没有正确配置 `PIBOT_TRUST_PROXY`。**怎么办：**确认代理转发 `X-Forwarded-Proto`、`X-Forwarded-For`，同机代理设 `PIBOT_TRUST_PROXY=1`，Docker 使用 compose 中的代理 CIDR。

6. **现象：**“CSRF 校验失败，请刷新页面后重试”。**原因：**页面使用了旧会话、跨站请求或代理改写/丢失了 cookie。**怎么办：**刷新页面并重新登录；确认只从配置的 HTTPS 域名访问，不要缓存旧的多标签页会话。

7. **现象：**“尝试过于频繁，请稍后再试”。**原因：**登录限流器在短时间内收到过多失败尝试。**怎么办：**等待限流窗口结束，检查代理是否把所有用户错误地汇聚成同一个客户端 IP；不要通过公网暴露服务端口。

8. **现象：**“没有这个模型服务商”。**原因：**模型 id 的 provider 拼写不在 pi 的目录里。**怎么办：**确认 `PIBOT_MODEL` 使用 `provider/model` 格式，或在设置页选择已就绪的模型。

9. **现象：**“连接失败：…”、“密钥无效或没有权限：…”。**原因：**供应商接口不可达、密钥错误、账户无权限，或自定义接口地址不正确。**怎么办：**在设置页点“测试”，检查服务器的 DNS/HTTPS 出站访问、密钥权限和 OpenAI 兼容路径；不要把密钥写入聊天或提交到 git。

10. **现象：**“离线演示模型未启用，请设置 `PIBOT_FAKE_MODEL=1`”。**原因：**bot 或测试数据选择了 fake 模型，但服务没有启用离线模型。**怎么办：**本机演示时设置该变量并重启；生产环境改选真实模型并配置密钥。

11. **现象：**“服务器上没有找到 ffmpeg，请主人先安装 ffmpeg（包含 ffprobe）再让我看视频”。**原因：**`watch_video` 需要 `ffmpeg` 和 `ffprobe`，镜像默认不安装。**怎么办：**Docker 构建时加 `--build-arg WITH_FFMPEG=1`，或在直接运行的主机安装系统包；其他聊天功能不受影响。

12. **现象：**“语音转文字未配置接口地址”或“声音转写失败：…”（后面跟着接口返回的 HTTP 状态）。**原因：**没有在设置页配置 OpenAI 兼容的 `/audio/transcriptions` 地址，或接口返回错误。**怎么办：**在“设置 → 模型与密钥 → 语音转文字”填写 base URL（可选 API key 和模型，默认 `whisper-1`），再测试；音频还必须不超过 25 MB。

13. **现象：**“拒绝访问内网地址（仅允许公网 http/https）”。**原因：**`web_fetch` 默认阻止 localhost、RFC1918、链路本地和重定向到这些地址。**怎么办：**确认目标确实是公网地址；只有在明确受信的内网部署中才设置 `PIBOT_FETCH_ALLOW_PRIVATE=1`，并限制 bot 的 shell/网络权限。

14. **现象：**“不支持这种文件”或“文件不能超过 10 MB”。**原因：**扩展名不在允许列表，或上传超过文件大小限制（视频另有 20 MB 限制）。**怎么办：**使用支持的扩展名和合法 UTF-8 文本，压缩/拆分文件后重新上传；不要只改文件名伪装格式。

15. **现象：**“拒绝恢复：检测到服务仍在运行，请先停止 BadBot”或“数据目录不为空；如确认覆盖现有数据，请使用 restore <file.tgz> --force”。**原因：**restore 会覆盖 SQLite、会话和密钥，服务运行时会造成并发写入；非空目录必须明确确认。**怎么办：**先停止 systemd/Docker 服务，确认锁已释放，再运行 `admin restore backup.tgz --force`；被替换的数据会移到数据目录下的 `pre-restore-<时间>/`，工作区、任务日志和 `backups/` 不会被动。

## 仍无法解决时

收集版本、部署方式、`/healthz` 输出和最近的日志尾部，先删除密钥、cookie、令牌和用户消息内容。安全漏洞不要公开提交 issue，按 [SECURITY.md](../SECURITY.md) 的方式报告。
