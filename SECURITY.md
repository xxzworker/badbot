# Security

BadBot is a single-owner, self-hosted assistant. Its bots can read and write files in their workspace, run shell
commands, reach the web, and connect to SSH machines and MCP servers you add. Treat a BadBot login like a shell
login on that server.

## Running it safely

- Keep the port on `127.0.0.1` and put HTTPS in front of it (Caddy or nginx, see [docs/deploy.md](docs/deploy.md)).
  Set `PIBOT_TRUST_PROXY` only for the proxy you run.
- Use a long owner password. Review logged-in devices and API tokens in 设置 → 登录与安全.
- Optional two-step verification protects password logins only. The loopback local-login link, API tokens and
  `POST /auth/password` are unchanged; if the authenticator is lost, run `pnpm admin disable-2fa` on the server.
- Mount only the directories a bot should touch as its workspace. Dangerous commands ask for approval; do not
  approve what you have not read.
- The bot runs commands as the same system user as BadBot. Anything BadBot can read, including its keys, is readable by
  the bot too. The approval gate is a guardrail against mistakes, not a sandbox; deliberately constructed commands
  can bypass text matching. For isolation, use Docker, mount only the directories the bot needs, and do not mount the
  data directory inside the workspace. When handling untrusted content (web pages, email, or files from others), use
  `approvalMode: "every"` or disable shell access. Mentions of credential filenames such as `secrets.json` trigger a
  card even when the file belongs to a project; this is intentional. The gate is text-based and cannot detect a path
  computed at run time, such as code that assembles the file name from pieces. Dangerous-command
  matching uses a deliberately coarse normalizer: it splits on `;`, `&&`, `||`, `|`, newlines, `$(`, and backticks,
  strips common wrappers and assignments, and does not implement full shell quoting, expansion, alias, function, or
  substitution semantics. Commands using those shell features may therefore evade the guard.
- Never set `PIBOT_FAKE_MODEL=1` on a server reachable by others.
- Back up the data directory (`pnpm admin backup`); it holds the database, model keys, and SSH keys.

## Supported versions

Only the latest release and the `main` branch get security fixes. Upgrade before reporting, and include the version
or commit you tested.

## Reporting a vulnerability

Please report security problems privately through GitHub's "Report a vulnerability" (Security → Advisories) on
this repository instead of opening a public issue. Include the version or commit, the steps to reproduce, which
boundary below is crossed, and what an attacker gains. You will get an answer within a week; fixes are released
before details are published. There is no bug bounty.

## What counts as a vulnerability

BadBot has one trusted person, the owner. The boundaries it promises to hold are:

- Nobody without the owner password, a session cookie or an API token can use the web UI, the API or the WebSocket.
- A message from an unapproved Telegram or Feishu chat cannot reach a bot.
- A command the gate classifies as dangerous does not run until the owner approves its card.
- Passwords the owner types into a browser sign-in card go into the page, not to the model.
- `web_fetch` does not reach loopback, private or link-local addresses unless `PIBOT_FETCH_ALLOW_PRIVATE=1` is set.

These are usually not vulnerabilities on their own:

- Prompt injection that makes a bot do something it was already allowed to do, without bypassing one of the
  boundaries above. Commands built to slip past the text-based gate are a known limit (see above); a report is still
  welcome as a normal issue.
- Anything the owner can do by design: running shell commands, approving a card, adding an MCP server, SSH machine or
  skill, or mounting a directory as the workspace.
- Several people sharing one owner login and expecting to be isolated from each other.
- Deployments that ignore this document, such as exposing the port without HTTPS or setting `PIBOT_FAKE_MODEL=1` on
  a public server.
- Dependency or scanner findings without a working reproduction against BadBot.
