# 扩展 BadBot

BadBot 不上不下地卡在 pi 和自己之间：模型循环、工具调度、会话文件都交给 pi，BadBot 只做常驻、多助手、频道、记忆、任务这些它没有的东西。所以“加功能”只有四个入口，按你要改的东西选；前两个不用写代码。

## 零、教它一套做法 → 技能

多步骤、会重复用的做法写成技能：在工作区放 `skills/<名字>/SKILL.md`（[Agent Skills](https://agentskills.io) 格式：开头的 `name` 和 `description`，正文写步骤）。提示里平时只占一行名字和描述，任务对得上时助手才去读全文，所以技能多了也不费 token。助手自己也会把反复做的事写成技能；在「设置 → 长期记忆」里能看到和删除。

自带的技能在 `packages/core/skills/`（写代码交给 Claude Code / Codex、定时任务、排查 BadBot 自己的问题等），可以照着写。

## 一、改模型看到什么 → pi 扩展

BadBot 和 pi 之间唯一的缝是 `packages/core/src/bot-session.ts` 里的 `extensionFactories`。往数组里加一个 `InlineExtension` 就能插手上下文、系统提示、工具列表和会话事件，pi 本身一行都不用改。

现在注册了六个（都在 `packages/core/src/` 下，可以当模板抄）：

| 扩展 | 文件 | 干什么 |
|---|---|---|
| 上下文裁剪 | `context-pruning.ts` | 请求前把旧的网页快照、超长的工具输出换成一句带路径的说明 |
| 工具检索 | `tools/tool-search.ts` | 延迟工具：先用 `tool_search` 找，找到才进这一轮的声明 |
| 记忆提示 | `memory/prompt-extension.ts` | 把记忆笔记和待办拼进系统提示的易变段 |
| 记忆刷新 | `memory/prompt-extension.ts` | 别的会话写了记忆时，下一轮把变化补进来，系统提示本身保持可缓存 |
| 运行环境 | `runtime-context.ts` | 开着哪些能力（联网、文件与命令、连接器等）变了时，在这一轮前加一条隐藏说明 |
| 未完成工作 | `open-work.ts` | 让模型知道自己还有没做完的事 |

最小骨架：

```ts
import type { ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";

const factory: ExtensionFactory = (pi) => {
  pi.on("context", (event) => {
    // 返回 { messages } 表示替换这一轮的上下文，返回 undefined 表示不动
    return undefined;
  });
};

export const MY_EXTENSION: InlineExtension = { name: "pibot-my-extension", factory, hidden: true };
```

注意三点：

- `noExtensions: true` 关掉的是 pi 自己去扫用户目录的扩展，内置的必须显式写进 `extensionFactories`，不写就不生效。
- 扩展只该改“喂给模型的那份”，会话文件是唯一事实来源，别去改磁盘上的原文，否则历史和 `session_search` 会跟着变形。
- 请求前改上下文时，只改“最后一条用户消息之前”的部分，当前这一轮的前缀保持逐字节一致，否则 provider 的 prompt cache 会失效，省下来的钱又还回去。

pi 1.7.0 可用的钩子很多（`context`、`before_provider_request`、`session_before_compact`、`tool_call`、`turn_end` 等，完整清单见 `@earendil-works/pi-coding-agent` 的 `index.d.ts`）。BadBot 目前只用了 `context` 少数几个，想加行为先在这里找，不要绕过去直接改 pi。

## 二、加外部工具 → MCP

需要调外部服务（数据库、浏览器、公司内部 API）时不要写进 BadBot 的代码：在「设置 → 连接器」里一键添加常用的（浏览器、GitHub、Git、Notion、Slack、飞书文档、Sentry、Context7），或配一个任意 MCP server，它的工具就会出现在模型手里，和内置工具一样被调用、审批、记录。这是唯一推荐的外部工具入口。

想把一个连接器加进常用列表：在 `packages/server/src/routes-mcp.ts` 的 `mcpPresets()` 里加一项，固定 npm 版本，只读的工具列进 `tools` 并设 `trusted: true`，会改东西的留给逐次确认。

内置工具（`packages/core/src/tools/`、`exec/`、`remote/`、`jobs/`）只放“和 BadBot 自身状态绑在一起”的东西，比如计划、提醒、后台任务、记忆。

## 三、加一个聊天入口 → 频道

目前有 Telegram 和飞书实现（`packages/server/src/channels/telegram.ts`、`packages/server/src/channels/feishu.ts`）。新增 Slack 等入口时，照现有频道适配器接入 inbound/outbound，并在 `packages/server/src/server.ts` 装配。

频道还没有统一的 `Channel` 接口和注册表；如果继续增加频道，优先抽出这层，避免在 server 里重复装配。现有 Telegram 和飞书先保持独立，不为抽象而重写。

## 依赖与升级

- pi 的版本锁在 `packages/core/package.json`（当前 `@earendil-works/pi-coding-agent` 1.7.0、`pi-ai` 1.7.0、`pi-agent-core` 1.7.0）。BadBot 直接引用它的类型（`InlineExtension`、`ContextEvent`、`ToolDefinition`），升级是小版本也可能破的事。
- 升级时按顺序跑：`pnpm build`（类型先炸）→ `pnpm test`（core 里的假 provider 会跑完整的扩展链路，不需要网络和密钥）→ 手动发一条消息看上下文和工具是否还正常。
- 升级后重点看两处：`extensionFactories` 里的六个扩展是否还编译得过，`session-runtime.ts` 的事件映射是否还能对上 `AgentSessionEvent`。
