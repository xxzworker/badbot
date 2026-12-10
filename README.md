<div align="center">

<img src="docs/design/logo/app-icon.svg" width="96" alt="BadBot" />

# BadBot

**Build your own bot.**

自托管的 AI 助手：装在你自己的服务器上，一直开着，能跑命令、定时干活、上网页查资料，危险的事先问你。浏览器、手机、Telegram、飞书找的都是同一个它。

给想要一个属于自己的助手、数据不想放在别人那里的人。需要一台能跑 Docker 的 Linux 服务器和一个模型 API key（DeepSeek、Kimi、OpenAI、Claude 等都行）。只想先看看？本机就能[试一下](#试一下)，不用服务器也不用 key。

[![License](https://img.shields.io/badge/license-Apache--2.0-3390ec)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.19-4fae4e)](https://nodejs.org)
[![Built on pi](https://img.shields.io/badge/built%20on-pi%201.7.0-8a63e8)](https://github.com/earendil-works/pi)

[部署](#部署到服务器) · [手机上用](#手机上用) · [试一下](#试一下) · [下载 App](#下载-app) · [文档](#文档) · [官网](https://badbot.cc) · [English](README.en.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/chat-modern-dark.jpg" />
  <img src="docs/screenshots/readme/chat-modern-light.jpg" alt="管家每天早上自己检查服务器磁盘，快满了先来问你，再动手处理" />
</picture>

<p align="center"><sub>每天 8 点，管家自己上服务器看磁盘。快满了先问你，你点头它才动手。</sub></p>

## 为什么做这个

大多数 AI 助手住在别人的服务器上：会聊天，但碰不到你的文件和机器，聊天记录和记忆也不在你手里。

BadBot 反过来。它装在你自己的服务器上，一个 Node 进程加一个数据目录。部署一次，电脑浏览器、手机、Telegram、飞书找的都是同一个 bot、同一份记忆。你的电脑关了，它还开着：到点自己去看磁盘、看证书，有事才找你。

能动手就可能闯祸，所以规矩写在代码里，不靠模型自觉：`rm -rf`、`sudo`、`git push` 这类命令默认先弹卡片，你点头才跑；网页密码由它直接填进页面，不经过模型；遇到登录、验证码、付款，浏览器画面交回给你。审批是护栏，不是沙箱：要隔离，就用 Docker 跑，只挂它该碰的目录。

没有订阅，也没有 BadBot 账号。钱只花在你自己的模型 key 上。

## 能做什么

- **一直在线。** 定时任务（一次、每天、工作日），免打扰时段自动顺延，没变化就不吵你。
- **接外部事件。** 监控、CI、家里的自动化发一个 HTTP 请求就能叫醒它干活（[Webhook](docs/deploy.md#外部事件webhook)）。
- **SSH 到你的机器。** 填一次密码装好公钥，之后它直接在那台机器上读写文件、跑命令、跑后台任务。写代码的活交给那台机器上的 Claude Code 或 Codex。
- **服务器上的浏览器。** 替你查资料、填表；遇到登录、验证码、付款，把实时画面交给你操作。
- **哪儿都能找它。** 网页、手机（添加到主屏幕，有推送）、Telegram（含语音）、飞书（文字）、桌面 App。
- **长活放后台。** 你随时插话，它先回你再接着干。
- 长期记忆，聊天记录全文搜索（中文可用）；技能（`SKILL.md`）和 MCP 连接器。
- 模型随你接：DeepSeek、Kimi、智谱、通义、OpenAI、Claude、Gemini、OpenRouter，或任意 OpenAI 兼容接口和本地模型。每个 bot 可以用不同模型，主模型挂了自动切备用。
- 几个 bot 可以拉一个群，被 @ 的必须回。

## 部署到服务器

一台能跑 Docker 的 Linux 机器就够：

```sh
git clone https://github.com/xxzworker/badbot.git && cd badbot
cp .env.example .env
docker compose up -d --build
docker compose exec pibot node packages/server/dist/admin.js set-password
```

默认镜像不带浏览器。要让 bot 上网页、把实时画面交给你，在 `.env` 里加一行 `WITH_BROWSER=1` 再 `docker compose up -d --build`，镜像会大一些。

容器以普通用户运行，只能碰自己的数据卷和你挂进去的目录。服务只监听本机的 `127.0.0.1:8787`，对外要走 HTTPS（手机添加到主屏幕和推送都需要）：

- 有域名：前面放 [Caddy](docs/deploy.md#caddy) 或 [nginx](docs/deploy.md#nginx)，Caddy 会自动申请证书。
- 没有域名：用 [Tailscale](docs/deploy.md#用-tailscale-代替公网-https可选)，装了 Tailscale 的手机和电脑直接打开 `https://badbot.<网络名>.ts.net`。

配好后打开 `https://你的域名`，用刚设的密码登录，在「设置 → 模型与密钥」填上 key，就能开始聊了。

不用 Docker 也行：装 Node.js 22.19+，`corepack enable && pnpm install && pnpm build && pnpm start`，再用 [systemd](docs/deploy.md#systemd) 常驻。备份和恢复用 [`pnpm admin`](docs/deploy.md#管理命令)：

```sh
pnpm admin status                  # 数据目录、密码、登录设备、bot
pnpm admin backup badbot-$(date +%F).tgz
pnpm admin restore badbot-2026-10-29.tgz --force   # 先停服务
```

放到公网之前，先读 [SECURITY.md](SECURITY.md)。

## 手机上用

手机浏览器打开你的 BadBot 地址，登录后「添加到主屏幕」，就是一个能收推送的 App。iPhone 和 Android 都行，不用装包。也可以直接在 Telegram 或飞书里跟它聊。

## 飞书

在「设置 → 消息渠道 → 飞书」填写飞书开放平台应用的 App ID 和 App Secret。应用的「事件与回调」选择「使用长连接接收事件」，添加并发布「接收消息」事件；不需要公网回调地址或 Verification Token。服务端会通过 Open Platform 长连接接收飞书私聊消息，首次连接后按页面显示的配对码绑定主人。

## 试一下

先在本机看看，不用服务器，也不用 key。需要 Node.js 22.19+。

```sh
git clone https://github.com/xxzworker/badbot.git && cd badbot
corepack enable && pnpm install && pnpm build
PIBOT_FAKE_MODEL=1 pnpm start
```

打开 <http://127.0.0.1:8787>，设个密码就能聊。离线演示模型不联网、不要 key，只照剧本走：消息里带「记住」「提醒」「计划」「选一个」「删除」，它会记一条记忆、定个提醒、列计划、弹选项卡片或审批卡片，别的话原样复述。

换真实模型：在「设置 → 模型与密钥」填 key，或者按 [.env.example](.env.example) 配环境变量。key 只存在你的数据目录里，数据目录默认是 `packages/server/data`。

## 下载 App

桌面 App 可以连你的服务器，也可以自带服务端在本机跑（这时电脑关了它也就停了）。安装包在 [Releases](https://github.com/xxzworker/badbot/releases)：macOS（Apple 芯片 / Intel）、Windows、Linux。更新方式见 [docs/desktop.md](docs/desktop.md#更新)。Android 原生壳的安装、构建和限制见 [docs/android.md](docs/android.md)。

## 数据去哪

BadBot 不做遥测，不收集用量，没有 BadBot 账号，也不连任何 BadBot 的服务器。聊天记录、记忆、上传的文件和模型 key 都在数据目录里（`PIBOT_DATA_DIR`，默认 `packages/server/data`，Docker 部署时是数据卷 `/data`）；备份和搬家就是拷这一个目录。

它自己只往外连这几处：

- **模型供应商**：你配置的那家。对话内容要发给它，模型才能回答。
- **搜索引擎**：bot 联网搜索时，搜索词发给你配了 key 的 Tavily 或 Brave；没配就用 DuckDuckGo、Yahoo、百度。
- **Telegram、飞书**：只在你开启对应渠道后才连。
- **GitHub**：只有桌面版会连，检查有没有新版本。

除此之外，bot 按你的要求打开的网页、你添加的 MCP 连接器和 SSH 机器，它也会去连。

## 还做不到的

- 界面只有中文。
- 一个实例只有一个主人，不做多用户。团队可以一人一个实例，见 [docs/deploy-team.md](docs/deploy-team.md)。
- 审批靠识别命令，不是沙箱。刻意绕过的命令拦不住，要隔离就用 Docker。
- Android App 是连你服务器的一层原生外壳，签名密钥还没定，还没正式发布；现在只能从源码构建，见 [docs/android.md](docs/android.md)。手机浏览器打开网页一样能用。
- 飞书只能收发文字。
- macOS 安装包没签名，第一次打开要右键 → 打开。
- npm 包还没发布。

## 两套界面

现代和经典，在「设置 → 通用」切换，深浅色跟随系统。

<table>
  <tr>
    <th width="50%">现代</th>
    <th width="50%">经典</th>
  </tr>
  <tr>
    <td>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/group-modern-dark.jpg" />
        <img src="docs/screenshots/readme/group-modern-light.jpg" alt="现代界面：三个 bot 在群里安排周末出游" />
      </picture>
    </td>
    <td>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/group-classic-dark.jpg" />
        <img src="docs/screenshots/readme/group-classic-light.jpg" alt="经典界面：三个 bot 在群里安排周末出游" />
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/phone-modern-dark.jpg" />
        <img src="docs/screenshots/readme/phone-modern-light.jpg" width="60%" alt="手机上的现代界面" />
      </picture>
    </td>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/phone-classic-dark.jpg" />
        <img src="docs/screenshots/readme/phone-classic-light.jpg" width="60%" alt="手机上的经典界面" />
      </picture>
    </td>
  </tr>
</table>

## 开发

```sh
pnpm install
pnpm --filter @pibot/server dev:fake     # 后端，离线模型，:8788，数据在 data-dev
pnpm --filter @pibot/web dev             # 前端，Vite：http://127.0.0.1:5173
pnpm typecheck && pnpm test              # 不联网、不需要 key
pnpm e2e                                 # Playwright 端到端（真实服务 + 离线模型）
pnpm --filter @pibot/e2e exec playwright install chromium webkit   # 首次运行 E2E
```

```
packages/protocol   界面 <-> 服务端的唯一契约（WebSocket 事件 + HTTP API 类型）
packages/core       会话、pi 适配、工具、群聊、后台任务、收件箱、定时器、记忆、搜索、SQLite 存储
packages/server     Fastify：/api/v1、/ws、托管网页、admin 命令、Telegram / 飞书
packages/web        React + Vite 界面（PWA）
packages/cli        `badbot`：本机一条命令跑起来
packages/desktop    Electron 桌面 App：本机跑服务或连接你的服务器
packages/website    官网 badbot.cc
tests/e2e           Playwright 端到端
tests/chaos         进程恢复和故障注入（pnpm test:chaos）
```

贡献前读 [CONTRIBUTING.md](CONTRIBUTING.md)；给编码 agent 的规则在 [AGENTS.md](AGENTS.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [部署](docs/deploy.md) | Docker、systemd、HTTPS、Tailscale、备份和迁移、SSH 机器、Webhook |
| [团队部署](docs/deploy-team.md) | 一人一个实例 |
| [配置](docs/configuration.md) | 环境变量、数据目录里有什么 |
| [桌面 App](docs/desktop.md) | 本机运行或连接服务器、打包、更新 |
| [远程桌面与浏览器](docs/computer-use.md) | 让 bot 操作别的电脑和网页，什么时候先问你 |
| [扩展](docs/extending.md) | 技能、pi 扩展、MCP、聊天渠道 |
| [排错](docs/troubleshooting.md) | 常见报错和处理办法 |
| [架构](docs/architecture.md) · [界面原则](docs/ui-design.md) | 给想改代码的人 |
| [贡献](CONTRIBUTING.md) · [发版检查](docs/RELEASING.md) | 开发环境、测试、提交规范、发版前的检查 |
| [安全](SECURITY.md) · [更新记录](CHANGELOG.md) | 报告漏洞、版本变化 |

## 许可证

Apache-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)；安装包和镜像里第三方依赖的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
