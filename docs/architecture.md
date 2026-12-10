# Architecture

BadBot is a self-hosted persistent chat bot split into four packages with one-way dependencies:

```text
protocol  <-  core  <-  server  <-  web
```

Two thin shells start the same server: `packages/cli` (`badbot`, runs it in-process on loopback with a one-time login link) and `packages/desktop` (Electron, runs it as a child process or opens a remote server).

`packages/protocol` defines the UI/server frames, HTTP shapes, and shared views. `packages/core` owns sessions, model/tool execution, persistence repositories, rooms, jobs, memory, and policy; it imports only protocol types. `packages/server` assembles core into Fastify, WebSocket, channels, authentication, and startup; it imports protocol and core. `packages/web` is the React client and imports protocol, while its WebSocket client talks to server at runtime.

## One owner message, end to end

`ChatInput` sends `chat.send` through `wsClient` (`packages/web/src/connection/wsClient.ts`). `packages/server/src/server.ts` dispatches the frame through `packages/server/src/dispatch.ts` to `packages/server/src/chat.ts`, which writes an inbox row before handing the prompt to the session pool. The pool creates a bot session through `packages/server/src/runtime/session-factory.ts`; core's `attachBotSession` in `packages/core/src/session-runtime.ts` connects that session to pi. Core events become `ServerEvents`, `packages/server/src/broadcast.ts` fans them out through `ws.ts`, and the web `chatReducer` applies them to the chat state.

Room messages follow the same event boundary: `server.ts` dispatches `room.send` to `room-handlers.ts`, which answers once the core room runtime has posted the message; the runtime then queues the addressed members and drives each member session in turn, and members hand the conversation on by @-mentioning each other. A routine or wakeup is parsed and scheduled by `runtime/routines.ts`; when it fires, it uses the same session factory and emits ordinary bot events. When a background job finishes, core's job runtime persists the result and the server delivers a follow-up to the bot session or room, then broadcasts the resulting events.

## Persistence

SQLite stores bots, owner settings, authentication sessions, tokens, usage, inbox rows, jobs, rooms, memory, reactions, timers, and search indexes. pi session JSONL files store each bot's model transcript, tool calls, compaction boundaries, and usage. WebSocket clients, live sessions, queues, and connector processes are in-memory; recoverable direct-chat input is written to the SQLite inbox first.

## Startup and shutdown

`packages/server/src/main.ts` is the boot wrapper. `runtime/startup.ts` calls the dependency-injected factories in `runtime/storage.ts`, `runtime/jobs.ts`, `runtime/helpers.ts`, `runtime/assembly.ts`, and `runtime/recovery.ts` to load configuration and secrets, open and migrate SQLite, create repositories and sessions, restore rooms and inbox work, start channels and schedulers, and finally listen. The storage and runtime construction remain in the server package so the four package boundaries stay one-way.

SIGINT and SIGTERM run one shutdown path: stop scheduling and connectors, stop MCP and SSH, dispose sessions, close Fastify/WebSocket resources, and close SQLite. See [CONTRIBUTING.md](../CONTRIBUTING.md) for setup and the development gate, and [extending.md](extending.md) for adding capabilities.
