# Contributing

Be kind and specific; everyone here follows the [Code of Conduct](CODE_OF_CONDUCT.md). Questions about running
BadBot go to [docs/troubleshooting.md](docs/troubleshooting.md) first; bugs and feature ideas go to issues.

## Setup

The repository requires Node.js `>=22.19.0` and pnpm `12.14.0` (both declared by `package.json`); the server and CLI use `node:sqlite`.

```sh
pnpm install
pnpm --filter @pibot/server dev:fake   # offline backend on port 8788, data in data-dev
pnpm --filter @pibot/web dev           # Vite frontend in another terminal
```

Open <http://127.0.0.1:5173>; the first visit asks you to set a password. For a real model, configure the provider key locally and run `pnpm build && pnpm start`. Never commit credentials. The deterministic offline model is enabled by `PIBOT_FAKE_MODEL=1`.

## Names

The product is BadBot. The code keeps its original name, `pibot`, in identifiers: the `@pibot/*` packages,
`PIBOT_*` variables, `~/.pibot`, `pibot.db`, the `pibot` service. Renaming those would break existing data
directories and deployments, so pull requests leave them alone; prose and UI text say BadBot.

## Packages and build order

The dependency direction is `protocol -> core -> server -> web` at runtime/build time: protocol defines shared contracts, core implements the agent runtime and persistence, server assembles HTTP/WebSocket and integrations, and web renders the client.

## Required gate

Run this gate before handing off a change:

```sh
pnpm install && pnpm -r --filter @pibot/protocol --filter @pibot/core --filter @pibot/server build && pnpm typecheck && pnpm test
```

Tests must not require network access or API keys. Put real-provider checks in a `*.smoke.ts` test that skips when its environment variable is absent.

The repository uses these test layers:

- Unit: `pnpm test` (core, server, web and other package tests; no network or API key).
- Chaos: `pnpm build && pnpm --filter @pibot/chaos test` (process recovery and failure injection).
- End to end: `pnpm e2e` (builds the app and drives the offline model with Playwright; install its browsers first with `pnpm --filter @pibot/e2e exec playwright install chromium webkit`, which uses the Playwright version the e2e package pins).
- Smoke: `*.smoke.ts` files for real providers or other external services; they must skip when the required environment variable is absent.

Offline scenarios and their trigger keywords are maintained in [`packages/core/src/fake-script.ts`](packages/core/src/fake-script.ts). Add a keyword there only when a test needs a deterministic model response; do not make ordinary unit tests call a real provider.

## Rules

- Use strict TypeScript, no `any`, and no `@ts-ignore`; use `unknown` with narrowing. An `@ts-expect-error` needs a reason comment.
- Open an issue before a large change, and before changing `packages/protocol` (the web <-> server contract) or the database schema: those affect every package.
- Do not copy code from projects whose license does not allow redistribution under Apache-2.0. Apache-2.0 code from other projects keeps its original header and gets a `NOTICE` entry; reimplement ideas when possible.
- Do not add runtime dependencies without explaining why in the pull request. Pin `@earendil-works/*` dependencies exactly.
- Every user-visible web string is Chinese; code, comments, and commit messages are English.
- Preserve protocol frames and HTTP shapes during refactors, and keep the chat focused on answers and results: tool steps stay folded, cards are only for images, approvals, and choices.
- Coding agents also follow [AGENTS.md](AGENTS.md).

## Coding agents and AI assistance

Using Claude Code, Codex, Copilot or similar tools is fine. Say in the pull request which tool you used and for what,
and only submit what you have read and can explain without the tool: reviewers will ask. Trim generated issue and
pull request text to the facts.

## Commits and pull requests

Use small, focused commits with an imperative English subject. By submitting a pull request you agree that your contribution is licensed under Apache-2.0 (section 5 of the license); no separate agreement is needed. Keep one topic per pull request, include the gate result, and explain any behavior-preserving design decision or remaining limitation. Do not add credentials, generated build output, or unrelated formatting changes.
