# AGENTS.md — rules for contributors and coding agents

BadBot is a self-hosted persistent chat bot built on the pi agent kernel (`@earendil-works/pi-coding-agent`). Read
`packages/protocol/src/index.ts` (the UI <-> server contract), [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Hard rules

1. TypeScript uses strict mode; do not use `any`. Narrow `unknown` values instead. Do not use `@ts-ignore`; every `@ts-expect-error` needs a reason comment.
2. Keep changes within the scope of your task. Open an issue before changing `packages/protocol` (the web <-> server contract) or the database schema.
3. Do not copy code from projects whose licenses do not permit redistribution. Preserve required license headers and update `NOTICE` when reusing Apache-2.0 code.
4. Do not add runtime dependencies without documenting the reason. Pin exact versions for `@earendil-works/*` packages.
5. Tests must not need network access or API keys. Put tests that need a real key in a `*.smoke.ts` file and skip them when the key is absent.
6. Every user-visible string in the web UI is Chinese; code, comments, and commit messages are English.
7. Make small, focused commits. Do not push or merge without explicit approval.
8. Do not run destructive commands outside the worktree. Never recursively remove a directory you did not create.

## Product rules

- Every word on screen is UI. Before adding copy or chrome, ask what can be removed; show advanced options only when they matter.
- The chat shows answers and results, not machinery: tool steps stay folded, and cards are only for images, approvals, and ask-user choices.
- Keep code simple: reuse what exists, keep one source of truth, and avoid speculative options. When a review finds code that cannot work or is not needed, remove it instead of building more around it.

## Done means

- Run the relevant install, typecheck, build, and test checks for the packages you changed.
- Report the files changed, verification commands and results, anything not run, decisions made by assumption, and new dependencies.
