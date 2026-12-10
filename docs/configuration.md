# 配置参考

服务端读取的配置主要来自环境变量；网页“设置 → 模型与密钥”保存的设置和密钥仍在数据目录中。下面只列出可以由部署者设置的 `PIBOT_*` 变量。BadBot 早期叫 `pibot`，环境变量、数据目录 `~/.pibot`、数据库 `pibot.db` 和 `@pibot/*` 包名沿用这个前缀，改名不影响已有部署。测试变量（`PIBOT_CHAOS_*`、`PIBOT_TEST_*`）和带双下划线的进程间标记不属于配置。

## 环境变量

| 变量 | 作用 | 默认值 | 例子 | 读取源文件 |
| --- | --- | --- | --- | --- |
| `PIBOT_DATA_DIR` | SQLite、会话、附件、密钥和后台任务数据目录 | `./data`，相对 `packages/server`（`pnpm start` 的运行目录），即 `packages/server/data`；CLI 默认改为 `~/.pibot`；Docker 为 `/data` | `PIBOT_DATA_DIR=/var/lib/pibot/data` | `packages/server/src/config.ts`、`packages/cli/src/index.ts` |
| `PIBOT_WORKSPACE` | bot 读写文件和运行命令的工作区 | `$PIBOT_DATA_DIR/workspace` | `PIBOT_WORKSPACE=/srv/pibot-workspace` | `packages/server/src/runtime/storage.ts` |
| `PIBOT_HOST` | HTTP/WebSocket 监听地址 | `127.0.0.1`；Docker 镜像为 `0.0.0.0` | `PIBOT_HOST=127.0.0.1` | `packages/server/src/config.ts`、`Dockerfile` |
| `PIBOT_PORT` | HTTP/WebSocket 监听端口 | `8787` | `PIBOT_PORT=9000` | `packages/server/src/config.ts` |
| `PIBOT_TOKEN` | 可选共享令牌；REST 使用 Bearer，WebSocket 使用 `?token=` | 未设置 | `PIBOT_TOKEN='长随机字符串'` | `packages/server/src/config.ts`、`packages/server/src/server.ts` |
| `PIBOT_MODEL` | 新 bot 使用的默认模型 id | `deepseek-v4.1-flash`（实际 provider 默认值为 `opencode-go/deepseek-v4.1-flash`） | `PIBOT_MODEL=deepseek/deepseek-flash` | `packages/core/src/bot-session.ts` |
| `PIBOT_BUSY_MODE` | bot 忙时如何处理新输入：`steer`、`queue` 或 `interrupt` | `steer` | `PIBOT_BUSY_MODE=queue` | `packages/server/src/config.ts` |
| `PIBOT_SESSION_IDLE_MINUTES` | 空闲会话多久后从会话池释放；设为 `0` 禁用回收 | `30` | `PIBOT_SESSION_IDLE_MINUTES=60` | `packages/server/src/config.ts` |
| `PIBOT_CONTEXT_BUDGET` | 自动压缩前的全局上下文 token 上限；`0` 使用模型完整窗口，非零值至少为 `32000` | `128000` | `PIBOT_CONTEXT_BUDGET=96000` | `packages/server/src/config.ts` |
| `PIBOT_CACHE_RETENTION` | 支持的模型提示缓存保留时长：`short` 或 `long` | `long` | `PIBOT_CACHE_RETENTION=short` | `packages/server/src/config.ts` |
| `PIBOT_TRUST_PROXY` | 信任反向代理转发的客户端 IP/协议头；`1`/`true` 只信任回环代理，也可写逗号分隔 IP/CIDR | 关闭 | `PIBOT_TRUST_PROXY=127.0.0.1,172.16.0.0/12` | `packages/server/src/config.ts` |
| `PIBOT_FAKE_MODEL` | 启用无需 API key 的离线演示模型；不要在生产环境开启 | 关闭 | `PIBOT_FAKE_MODEL=1` | `packages/server/src/runtime/startup.ts` |
| `PIBOT_FETCH_ALLOW_PRIVATE` | 允许 `web_fetch` 访问 localhost、内网和链路本地地址；仅用于明确受信环境 | 关闭 | `PIBOT_FETCH_ALLOW_PRIVATE=1` | `packages/server/src/runtime/startup.ts` |
| `PIBOT_WEB_DIR` | 托管的网页构建产物目录 | `packages/web/dist`（相对服务包路径） | `PIBOT_WEB_DIR=/srv/pibot-web` | `packages/server/src/runtime/startup.ts` |
| `PIBOT_VERSION` | 显示在健康检查和设置页的构建版本；未设置时尝试读取 git commit | 未设置 | `PIBOT_VERSION=2026.11.08` | `packages/server/src/runtime/storage.ts` |
| `PIBOT_LOCAL_LOGIN` | 仅允许回环监听并输出一次性本机登录链接；CLI/桌面端自动设置 | 关闭 | `PIBOT_LOCAL_LOGIN=1` | `packages/server/src/config.ts`、`packages/cli/src/index.ts` |
| `PIBOT_WS_SLOW_CONSUMER_BYTES` | WebSocket 慢消费者缓冲阈值，超过后断开该客户端 | `1048576`（1 MiB） | `PIBOT_WS_SLOW_CONSUMER_BYTES=2097152` | `packages/server/src/ws.ts` |
| `BRAND_NAME` | 网页标题、侧栏、登录/初始化页、通知与 PWA manifest 的品牌名 | `BadBot` | `BRAND_NAME=hawbot` | `packages/server/src/config.ts`、`packages/server/src/branding.ts` |
| `BRAND_SHORT_NAME` | PWA 短名称与窄侧栏显示名 | 同 `BRAND_NAME` | `BRAND_SHORT_NAME=hawbot` | `packages/server/src/config.ts`、`packages/server/src/branding.ts` |
| `BRAND_DESCRIPTION` | 初始化页脚注与 PWA manifest 的品牌描述 | 内置默认文案 | `BRAND_DESCRIPTION=你的私人 AI 助手` | `packages/server/src/config.ts`、`packages/server/src/branding.ts` |
| `MIN_PASSWORD_LENGTH` | 主人密码最小长度（1..128 的整数），同时用于服务端校验、前端提示与 `pnpm admin set-password` | `10` | `MIN_PASSWORD_LENGTH=8` | `packages/server/src/config.ts`、`packages/server/src/routes-auth.ts` |
| `PIBOT_ASSET_TAG` | 可选，供 `pnpm postbuild:assets` 给构建产物附加缓存版本标签（幂等） | 未设置 | `PIBOT_ASSET_TAG=h1` | `scripts/postbuild-assets.mjs` |

模型服务商的 API key（如 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`）不是 `PIBOT_*` 变量；推荐在网页设置页填写，让服务保存到 `secrets.json`，或通过不会提交到仓库的 `.env` 注入。可用 provider 和密钥变量见部署文档的[密钥列表](deploy.md#环境变量)。

## 数据目录布局

以下路径相对于 `PIBOT_DATA_DIR`；不存在的目录会在首次使用时创建。

| 路径 | 内容 | 是否包含在 `admin backup` |
| --- | --- | --- |
| `pibot.db` | SQLite 数据库：账号、设置、bot、房间、用量和令牌哈希 | 是（在线快照） |
| `secrets.json` | provider API key、VAPID 等密钥，权限应为 `0600` | 是 |
| `sessions/` | 当前对话 JSONL 会话 | 是 |
| `archive/` | 重置或删除 bot 后归档的会话 | 是 |
| `media/` | 上传文件和生成的媒体 | 是 |
| `ssh/` | SSH 私钥、主机密钥和 known_hosts，目录 `0700`、文件 `0600` | 是 |
| `bots/` | 每个 bot 的状态（技能选择） | 是 |
| `subagents/` | 后台子任务的会话，可续跑 | 是 |
| `agent/` | pi 内核自己的配置目录 | 是 |
| `rooms/` | 共享会话之前的群成员会话 | 是 |
| `asks.json` | 还在等另一个 bot 回答的提问 | 是 |
| `branding/` | 可选自定义品牌图标：`icon.svg`、`icon-192.png`、`icon-512.png`、`icon-maskable-512.png`、`apple-touch-icon.png`；缺失项自动回退到仓库内置图标，URL 自动附带内容哈希 `?v=<hash>` 避免浏览器缓存旧图标 | 否 |
| `workspace/` | 默认 bot 工作区；可由 `PIBOT_WORKSPACE` 移到目录外 | 否 |
| `jobs/` | 后台任务日志 | 否 |
| `backups/` | 网页每日备份生成的 `.tgz` 文件（保留最近五份）和迁移前数据库快照（保留三份） | 否（备份文件本身）；`admin restore` 不会动它 |
| `pibot.lock` | 运行中的 pid、主机名、URL、启动时间和心跳；每 30 秒更新 | 否 |
| `browser-profile/` | 浏览器工具的登录状态：重启后保留；不进备份，恢复也不动它，换机器后需要重新登录 | 否 |
| `pre-restore-<时间>/` | `admin restore` 移开的被替换数据，确认无误后手动删除 | 否 |

桌面端还会在自己的用户数据目录写 `server.log` 和最多一个 `.1` 轮转文件；systemd 的服务日志通常由 journald 管理。完整灾难恢复请备份整个数据目录，并把备份复制到另一台机器或其他存储。

## 示例

```sh
PIBOT_DATA_DIR=/var/lib/pibot/data \
PIBOT_WORKSPACE=/srv/pibot-workspace \
PIBOT_HOST=127.0.0.1 \
PIBOT_PORT=8787 \
PIBOT_TRUST_PROXY=127.0.0.1 \
node packages/server/dist/main.js
```

生产部署还需要 HTTPS 反向代理；WebSocket 的 `/ws` 必须转发 Upgrade/Connection 头。参见[部署文档](deploy.md)和[安全说明](../SECURITY.md)。

## 品牌定制与多处部署共用同一份代码

多处部署（例如本机 BadBot、自有品牌站点、VPS 实例）无需维护本地定制分支，可以直接共用同一份 `main` 代码，彼此只差 `.env` 与数据目录：

1. 在各自机器的 `.env` 中配置 `BRAND_NAME`、`BRAND_SHORT_NAME`、`BRAND_DESCRIPTION`、`MIN_PASSWORD_LENGTH` 和 `PIBOT_DATA_DIR`。
2. 如需替换图标，把对应文件放进 `$PIBOT_DATA_DIR/branding/`（支持 `icon.svg`、`icon-192.png`、`icon-512.png`、`icon-maskable-512.png`、`apple-touch-icon.png`）。服务端启动及请求 `/api/v1/branding`、`/api/v1/branding/:file`、`/manifest.webmanifest`、`/sw.js` 与 `index.html` 时会自动使用这些文件并附带内容哈希参数 `?v=<hash>`；未放置的文件自动回退仓库默认图标。
3. 发布更新只需在目标机器上拉取同一分支后执行：

```sh
git pull
pnpm install
pnpm -r build
pnpm postbuild:assets        # 可选：加 --tag h1 或设 PIBOT_ASSET_TAG=h1，重复执行幂等
pnpm restart
```
