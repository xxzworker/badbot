<div align="center">

<img src="docs/design/logo/app-icon.svg" width="96" alt="BadBot" />

# BadBot

**Build your own bot.**

A self-hosted AI assistant: it lives on your own server, stays on, runs commands, does scheduled work and browses the web, and asks before doing anything dangerous. Your browser, phone, Telegram and Feishu all reach the same one.

For people who want an assistant of their own, with their data kept off someone else's servers. You need a Linux server that runs Docker and a model API key (DeepSeek, Kimi, OpenAI, Claude and others all work). Just want a look? [Try it](#try-it) on your own computer, no server or key needed.

[![License](https://img.shields.io/badge/license-Apache--2.0-3390ec)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.19-4fae4e)](https://nodejs.org)
[![Built on pi](https://img.shields.io/badge/built%20on-pi%201.7.0-8a63e8)](https://github.com/earendil-works/pi)

[Deploy](#deploy-to-a-server) · [On your phone](#on-your-phone) · [Try it](#try-it) · [Download the app](#download-the-app) · [Docs](#docs) · [Website](https://badbot.cc) · [中文](README.md)

</div>

> Note: The interface is in Chinese only for now.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/chat-modern-dark.jpg" />
  <img src="docs/screenshots/readme/chat-modern-light.jpg" alt="The butler bot checks the server disk on its own every morning and asks you before cleaning up when it gets full" />
</picture>

<p align="center"><sub>Every day at 8:00, the butler bot checks your server's disk. When it's nearly full, it asks first and acts only when you say yes.</sub></p>

## Why build this

Most AI assistants live on someone else's server. They can chat, but they can't touch your files or machines, and you don't own the history or memory.

BadBot flips that. It runs on your own server: one Node process and one data directory. Deploy it once, and your desktop browser, phone, Telegram, and Feishu all talk to the same bot with the same memory. When your computer is off, it stays running—checking disks or certificates on schedule, and only reaching out when something needs attention.

When a bot can act, it can break things, so the rules are written in code rather than left to the model's judgment. Commands like `rm -rf`, `sudo`, and `git push` bring up an approval card by default and wait for you to confirm. Website passwords are filled straight into the page without going through the model. If it hits a login, CAPTCHA, or payment screen, the live browser view is handed back to you. Approvals are a guardrail, not a sandbox—if you want isolation, run it in Docker and only mount the directories it should touch.

No subscriptions, no BadBot account. You only pay for your own model keys.

## What it does

- **Always on.** Scheduled tasks (one-off, daily, weekdays) hold off during quiet hours and stay silent if nothing changed.
- **External events.** Monitoring, CI, or home automation can wake it up with an HTTP request ([Webhook](docs/deploy.md#外部事件webhook), Chinese).
- **SSH to your machines.** Enter a password once to install a public key; after that, it reads and writes files, runs commands, and manages background jobs straight on that machine. Leave coding work to Claude Code or Codex on that host.
- **A browser on the server.** Looks up pages and fills out forms for you; when it hits a login, CAPTCHA, or payment screen, it hands the live view over to you.
- **Reach it anywhere.** Web UI, phone (add to home screen, with push notifications), Telegram (including voice), Feishu (text), and the desktop app.
- **Long tasks in the background.** Cut in anytime—it answers you first, then goes back to work.
- Long-term memory, full-text chat search (works with Chinese), skills (`SKILL.md`), and MCP connectors.
- Bring your own models: DeepSeek, Kimi, Zhipu, Qwen, OpenAI, Claude, Gemini, OpenRouter, or any OpenAI-compatible API or local model. Each bot can use a different model, with automatic fallback if the primary goes down.
- Put several bots in a group chat; any bot you @mention has to reply.

## Deploy to a server

Any Linux machine that can run Docker is enough:

```sh
git clone https://github.com/xxzworker/badbot.git && cd badbot
cp .env.example .env
docker compose up -d --build
docker compose exec pibot node packages/server/dist/admin.js set-password
```

The default image has no browser. To let the bot use web pages and hand you a live screen, add `WITH_BROWSER=1` to `.env` and run `docker compose up -d --build` again; the image gets larger.

The container runs as a non-root user and can only touch its own data volume and the directories you mount. The server only listens locally on `127.0.0.1:8787`; external access requires HTTPS (needed for adding to your phone's home screen and push notifications):

- With a domain: put [Caddy](docs/deploy.md#caddy) or [nginx](docs/deploy.md#nginx) in front; Caddy obtains certificates automatically.
- Without a domain: use [Tailscale](docs/deploy.md#用-tailscale-代替公网-https可选), then open `https://badbot.<tailnet>.ts.net` on any phone or computer running Tailscale.

Once that is set up, open `https://your-domain`, sign in with the password you just set, and add your key under 「设置 → 模型与密钥」 (Settings → Models & keys) to start chatting.

No Docker? Install Node.js 22.19+, run `corepack enable && pnpm install && pnpm build && pnpm start`, and keep it running with [systemd](docs/deploy.md#systemd). Back up and restore with [`pnpm admin`](docs/deploy.md#管理命令):

```sh
pnpm admin status                  # Data directory, password, signed-in devices, bots
pnpm admin backup badbot-$(date +%F).tgz
pnpm admin restore badbot-2026-10-29.tgz --force   # Stop the server first
```

Read [SECURITY.md](SECURITY.md) before exposing it to the public internet.

## On your phone

Open your BadBot URL in a mobile browser, log in, and use **添加到主屏幕** (Add to Home Screen) to get an app with push notifications. Works on both iPhone and Android—no package install needed. You can also chat with it directly in Telegram or Feishu.

## Try it

Try it locally first—no server and no API key required. Requires Node.js 22.19+.

```sh
git clone https://github.com/xxzworker/badbot.git && cd badbot
corepack enable && pnpm install && pnpm build
PIBOT_FAKE_MODEL=1 pnpm start
```

Open <http://127.0.0.1:8787>, set a password, and start chatting. The offline demo model makes no network calls and needs no key. It only follows a script, triggered by the Chinese words 「记住」 (remember), 「提醒」 (remind), 「计划」 (plan), 「选一个」 (pick one), or 「删除」 (delete) in a message—saving a memory, setting a reminder, laying out a plan, showing a choice card, or showing an approval card. Anything else is echoed back as-is.

To switch to a real model, enter your key under **设置 → 模型与密钥** (Settings → Models & Keys), or configure environment variables following [.env.example](.env.example). Keys are stored only in your data directory, which defaults to `packages/server/data`.

## Download the app

The desktop app can connect to your server, or run the server bundled locally (in which case it stops when your computer is turned off). Installers are on [Releases](https://github.com/xxzworker/badbot/releases) for macOS (Apple Silicon / Intel), Windows, and Linux. See [docs/desktop.md](docs/desktop.md#更新) (Chinese) for how updates work.

## Where your data goes

BadBot has no telemetry, no usage tracking, no BadBot account, and never talks to any BadBot server. Chat history, memory, uploaded files and model keys all live in the data directory (`PIBOT_DATA_DIR`; `packages/server/data` by default, the `/data` volume under Docker). Backing up or moving means copying that one directory.

On its own it only connects to:

- **Your model provider**: the one you configured. Conversations are sent to it so the model can answer.
- **Search engines**: when a bot searches the web, the query goes to Tavily or Brave if you added a key for them; otherwise to DuckDuckGo, Yahoo and Baidu.
- **Telegram and Feishu**: only after you turn on that channel.
- **GitHub**: only the desktop app, to check for new versions.

Beyond that, it connects to the web pages you ask a bot to open, and to the MCP connectors and SSH machines you add.

## What it can't do yet

- The interface is Chinese-only.
- One owner per instance; no multi-user support. Teams can run one instance per person—see [docs/deploy-team.md](docs/deploy-team.md) (Chinese).
- Command approval works by inspecting commands, not sandboxing. Commands written to bypass it won't be caught; use Docker if you need isolation.
- The Android app (a thin native shell around your server's web UI) isn't released yet: its signing key isn't settled, so for now you build it from source—see [docs/android.md](docs/android.md) (Chinese). The web app works in any phone browser.
- Feishu only supports text messages.
- The macOS installer is unsigned; on first launch, right-click → Open.
- The npm package isn't published yet.

## Two UI styles

**现代** (Modern) and **经典** (Classic)—switch between them under **设置 → 通用** (Settings → General). Light and dark modes follow your system setting.

<table>
  <tr>
    <th width="50%">Modern</th>
    <th width="50%">Classic</th>
  </tr>
  <tr>
    <td>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/group-modern-dark.jpg" />
        <img src="docs/screenshots/readme/group-modern-light.jpg" alt="Modern UI: three bots planning a weekend trip in a group chat" />
      </picture>
    </td>
    <td>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/group-classic-dark.jpg" />
        <img src="docs/screenshots/readme/group-classic-light.jpg" alt="Classic UI: three bots planning a weekend trip in a group chat" />
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/phone-modern-dark.jpg" />
        <img src="docs/screenshots/readme/phone-modern-light.jpg" width="60%" alt="Modern UI on a phone" />
      </picture>
    </td>
    <td align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/phone-classic-dark.jpg" />
        <img src="docs/screenshots/readme/phone-classic-light.jpg" width="60%" alt="Classic UI on a phone" />
      </picture>
    </td>
  </tr>
</table>

## Development

```sh
pnpm install
pnpm --filter @pibot/server dev:fake     # Backend, offline model, :8788, data in data-dev
pnpm --filter @pibot/web dev             # Frontend, Vite: http://127.0.0.1:5173
pnpm typecheck && pnpm test              # Offline, no API key needed
pnpm e2e                                 # Playwright E2E (real server + offline model)
pnpm --filter @pibot/e2e exec playwright install chromium webkit   # First time running E2E
```

```
packages/protocol   Single UI <-> server contract (WebSocket events + HTTP API types)
packages/core       Sessions, pi adapter, tools, group chat, background tasks, inbox, timers, memory, search, SQLite storage
packages/server     Fastify: /api/v1, /ws, serves the web UI, admin commands, Telegram / Feishu
packages/web        React + Vite UI (PWA)
packages/cli        `badbot`: start locally with one command
packages/desktop    Electron desktop app: run the server locally or connect to yours
packages/website    Website at badbot.cc
tests/e2e           Playwright end-to-end tests
tests/chaos         Process recovery and fault injection (pnpm test:chaos)
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) before contributing; rules for coding agents are in [AGENTS.md](AGENTS.md).

## Docs

| Doc | Topics |
|---|---|
| [Deployment](docs/deploy.md) (Chinese) | Docker, systemd, HTTPS, Tailscale, backup & migration, SSH machines, webhooks |
| [Team deployment](docs/deploy-team.md) (Chinese) | One instance per person |
| [Configuration](docs/configuration.md) (Chinese) | Environment variables, what lives in the data directory |
| [Desktop app](docs/desktop.md) (Chinese) | Running locally or connecting to a server, packaging, updates |
| [Remote desktop & browser](docs/computer-use.md) (Chinese) | Letting the bot control other computers and web pages, when it asks first |
| [Extending](docs/extending.md) (Chinese) | Skills, pi extensions, MCP, chat channels |
| [Troubleshooting](docs/troubleshooting.md) (Chinese) | Common errors and fixes |
| [Architecture](docs/architecture.md) · [UI design](docs/ui-design.md) | For anyone modifying the code |
| [Contributing](CONTRIBUTING.md) · [Release checklist](docs/RELEASING.md) (Chinese) | Dev setup, tests, commit conventions, pre-release checks |
| [Security](SECURITY.md) · [Changelog](CHANGELOG.md) (Chinese) | Reporting vulnerabilities, release history |

## License

Apache-2.0—see [LICENSE](LICENSE) and [NOTICE](NOTICE). Licenses for third-party dependencies bundled in the installers and container image are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
