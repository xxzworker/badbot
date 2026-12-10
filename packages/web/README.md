# @pibot/web

BadBot 的 Web 前端。基于 React 18 与 Vite 构建，符合 `@pibot/protocol` WebSocket 双向通信协议与现代 AI Agent 对话界面规范。

## 启动与调试

### 1. 如何连接本地开发后端（离线模式）

开发阶段无需配置第三方大模型 API Key，直接启动后端离线演示模式（`@pibot/server dev:fake`），内置离线确定性模型支持问答、工具调用、计划更新、审批与后台任务。

1. **启动后端服务**（通过 web package 快捷指令或直接启动）：
   ```bash
   pnpm --filter @pibot/web mock
   # 等价于 pnpm --filter @pibot/server dev:fake
   ```
2. **启动前端开发服务器**：
   ```bash
   pnpm --filter @pibot/web dev
   ```
   Vite 开发服务器默认将 `/ws` 和 `/api` 代理至离线后端 `http://127.0.0.1:8788`，浏览器访问 `http://127.0.0.1:5173` 即可进行开发。开发服务器只监听本机：经它转发的请求在服务端看来都来自本机，开放到局域网会让同一网络里的人抢先完成首次设置。

### 2. 如何连接真实服务端

真实服务端（`@pibot/server`）默认监听在 `ws://localhost:8787`。

在启动前端开发服务器时，通过环境变量 `PIBOT_API_TARGET` 和 `PIBOT_WS_TARGET` 指定目标地址即可：
```bash
PIBOT_API_TARGET=http://localhost:8787 PIBOT_WS_TARGET=ws://localhost:8787 pnpm --filter @pibot/web dev
```
此时 Vite 开发服务器会把 `/api` 请求和 `/ws` 的 WebSocket 连接转发至真实的 `localhost:8787` 服务端。

若要在局域网或外部测试，亦可传入远程服务地址，例如：
```bash
PIBOT_API_TARGET=http://192.168.1.100:8787 PIBOT_WS_TARGET=ws://192.168.1.100:8787 pnpm --filter @pibot/web dev
```

### 3. 会话与鉴权机制

BadBot 采用单用户 Cookie 会话鉴权（`pibot_session` HttpOnly Cookie）。在浏览器登录后，HTTP 请求携带 Cookie 与 CSRF Token，WebSocket 握手升级阶段自动携带同一 Cookie 完成鉴权。

## 常用命令

- `pnpm --filter @pibot/web dev`: 启动 Vite 本地开发服务
- `pnpm --filter @pibot/web build`: 生产编译并打包产物（产物位于 `dist/`，开发夹具会被自动摇树剔除）
- `pnpm --filter @pibot/web typecheck`: TypeScript 类型严格检查
- `pnpm --filter @pibot/web test`: 运行 Vitest 单元测试
- `pnpm --filter @pibot/web mock`: 启动后端离线演示服务（dev:fake）

### 开发场景夹具（`?scenario=`）

`src/dev/scenarios.ts` 里的夹具只在两处可用：Vite 开发服务器，和用 `PIBOT_DEV_SCENARIOS=1` 构建的包。普通 `pnpm build`（上线、Docker、体积预算）不含它们，`?scenario=` 会被忽略。e2e 需要它们，所以根目录的 `pnpm e2e` 用 `PIBOT_DEV_SCENARIOS=1 pnpm build` 构建；单独跑 e2e 时也要先这样构建。
