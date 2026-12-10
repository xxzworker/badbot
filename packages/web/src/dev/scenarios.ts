import type { BotView } from "@pibot/protocol";
import { readInitialBranding } from "../branding/BrandingContext.js";
import { initialChatState } from "../state/chatReducer.js";
import { withHistorySecretRequests } from "../state/reducers/cards.js";
import type { ChatMessage, ChatState } from "../types.js";

export const SAMPLE_SVG =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="600" height="340" viewBox="0 0 600 340">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" style="stop-color:#3b82f6" />
      <stop offset="100%" style="stop-color:#8b5cf6" />
    </linearGradient>
  </defs>
  <rect width="600" height="340" rx="16" fill="url(#g)" />
  <circle cx="300" cy="150" r="50" fill="rgba(255,255,255,0.2)" />
          <text x="300" y="160" font-family="system-ui, sans-serif" font-size="26" font-weight="bold" fill="#ffffff" text-anchor="middle">${readInitialBranding().name} AI Studio</text>
  <text x="300" y="195" font-family="system-ui, sans-serif" font-size="14" fill="rgba(255,255,255,0.85)" text-anchor="middle">Generated Concept Diagram</text>
</svg>
`);

function samplePortrait(
  background: string,
  accent: string,
  label: string,
  textColor = "#ffffff",
  figureFill = "rgba(255,255,255,0.22)",
): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="960" viewBox="0 0 540 960">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${background}"/><stop offset="1" stop-color="${accent}"/></linearGradient></defs>` +
      `<rect width="540" height="960" fill="url(#g)"/>` +
      `<rect x="18" y="18" width="504" height="924" rx="20" fill="none" stroke="rgba(255,255,255,0.35)" stroke-width="4"/>` +
      `<polygon points="270,56 308,136 232,136" fill="${figureFill}"/>` +
      `<circle cx="270" cy="210" r="76" fill="${figureFill}"/>` +
      `<path d="M150 580c18-170 222-170 240 0l-28 240H178z" fill="${figureFill}"/>` +
      `<rect x="195" y="820" width="58" height="72" rx="14" fill="${figureFill}"/>` +
      `<rect x="287" y="820" width="58" height="72" rx="14" fill="${figureFill}"/>` +
      `<text x="270" y="96" fill="${textColor}" font-family="system-ui,sans-serif" font-size="22" font-weight="600" text-anchor="middle">TOP</text>` +
      `<text x="270" y="924" fill="${textColor}" font-family="system-ui,sans-serif" font-size="30" font-weight="600" text-anchor="middle">${label}</text>` +
      `</svg>`,
  )}`;
}

function sampleTurnaroundSheet(): string {
  const view = (x: number, label: string, back = false) =>
    `<g transform="translate(${x},0)">` +
    `<rect x="16" y="42" width="268" height="456" rx="18" fill="rgba(255,255,255,0.55)" stroke="#cbd5e1" stroke-width="2"/>` +
    `<circle cx="150" cy="138" r="46" fill="${back ? "#334155" : "#475569"}"/>` +
    `<path d="M88 214c12-18 112-18 124 0l18 158H70z" fill="${back ? "#1e293b" : "#3b82f6"}"/>` +
    `<rect x="108" y="372" width="32" height="72" rx="10" fill="#1e293b"/>` +
    `<rect x="160" y="372" width="32" height="72" rx="10" fill="#1e293b"/>` +
    `<text x="150" y="482" fill="#0f172a" font-family="system-ui,sans-serif" font-size="26" font-weight="600" text-anchor="middle">${label}</text>` +
    `</g>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">` +
      `<rect width="960" height="540" fill="#f8fafc"/>` +
      `<line x1="24" y1="205" x2="936" y2="205" stroke="#e2e8f0" stroke-dasharray="6 6" stroke-width="2"/>` +
      `<line x1="24" y1="372" x2="936" y2="372" stroke="#e2e8f0" stroke-dasharray="6 6" stroke-width="2"/>` +
      view(18, "正面") +
      view(330, "侧面") +
      view(642, "背面", true) +
      `</svg>`,
  )}`;
}

const SAMPLE_PORTRAITS = [
  { url: samplePortrait("#172554", "#2563eb", "立绘 A · 春"), name: "林夏-春装-1.svg" },
  { url: samplePortrait("#3f1d4d", "#c026d3", "立绘 B · 夏"), name: "林夏-春装-2.svg" },
  { url: samplePortrait("#fef3c7", "#fde68a", "立绘 C · 浅底", "#1e293b", "rgba(30,41,59,0.22)"), name: "林夏-春装-3.svg" },
  { url: samplePortrait("#064e3b", "#0d9488", "立绘 D · 冬"), name: "林夏-春装-4.svg" },
];
const SAMPLE_TURNAROUND_SHEET = sampleTurnaroundSheet();

function textDataUrl(mimeType: string, content: string): string {
  return `data:${mimeType};charset=utf-8,${encodeURIComponent(content)}`;
}

/** Deterministic 2-page PDF 1.4 with exact xref offsets for offline preview and E2E tests. */
function samplePdfDataUrl(): string {
  const page1Stream = [
    "BT",
    "/F1 20 Tf 56 756 Td (PiBot File Preview Architecture Review) Tj",
    "/F1 11 Tf 0 -28 Td (Document ID: ARCH-2026-12 | Status: Approved | Pages: 2) Tj",
    "0 -26 Td (1. Unified Viewer Shell) Tj",
    "0 -18 Td (All file types open inside a calm, consistent viewer frame without leaving chat.) Tj",
    "0 -18 Td (Header displays the file name, kind and size metadata, and relevant actions.) Tj",
    "0 -26 Td (2. Native PDF Presentation) Tj",
    "0 -18 Td (Browser PDF toolbars are suppressed via #toolbar=0&navpanes=0&view=FitH.) Tj",
    "0 -18 Td (Mobile and unsupported environments render a clean download fallback card.) Tj",
    "ET",
  ].join("\n");
  const page2Stream = [
    "BT",
    "/F1 18 Tf 56 756 Td (Page 2 - Verification Matrix) Tj",
    "/F1 11 Tf 0 -28 Td (- Desktop Classic & Modern: inline PDF pages without Chrome grey chrome.) Tj",
    "0 -18 Td (- Phone 390px & Mobile WebKit: clean fallback card with direct download.) Tj",
    "0 -18 Td (- Large Text & Code: line numbers aligned with horizontal scrolling.) Tj",
    "ET",
  ].join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `6 0 obj\n<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

  return `data:application/pdf;base64,${btoa(pdf)}`;
}

const SAMPLE_FILE_MARKDOWN = `# 发布说明 v1.8.0

本次更新统一了聊天里的文件预览体验，覆盖 Markdown、代码、纯文本、PDF 与图片。

## 核心改动

- 统一暗色浏览外壳与顶部操作栏（复制、下载、关闭）
- PDF 隐藏浏览器自带灰色工具栏，移动端展示清晰下载卡片
- 超大文本自动限制渲染行数，支持 \`Esc\` 与点击遮罩关闭

\`\`\`typescript
export function formatPreviewLabel(kind: string, sizeLabel?: string): string {
  return sizeLabel ? \`\${kind} · \${sizeLabel}\` : kind;
}
\`\`\`

| 文件类型 | 预览方式 | 复制内容 |
| --- | --- | --- |
| PDF | 内嵌页面 / 下载卡片 | 否 |
| Markdown | 对话排版样式 | 是 |
| 代码 / 日志 | 行号 + 横向滚动 | 是 |
`;

const SAMPLE_FILE_CODE = `// worker.ts — compression rollout coordinator
import { createHash } from "node:crypto";

export interface RolloutJob {
  id: string;
  targetHost: string;
  artifactDigest: string;
  concurrency: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export async function dispatchRollout(job: RolloutJob): Promise<{ ok: boolean; durationMs: number }> {
  const startedAt = Date.now();
  const auditCommand = \`ssh -o ConnectTimeout=5 deploy@\${job.targetHost} "pibot-agent rollout --id=\${job.id} --digest=\${job.artifactDigest} --concurrency=\${job.concurrency} --verify-checksums --atomic-switch"\`;
  if (!auditCommand.includes(job.id)) {
    throw new Error("Invalid rollout command");
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const checksum = createHash("sha256").update(\`\${job.id}:\${attempt}\`).digest("hex");
    if (checksum.length === 64) {
      return {
        ok: true,
        durationMs: Math.min(DEFAULT_TIMEOUT_MS, Date.now() - startedAt),
      };
    }
  }

  return { ok: false, durationMs: Date.now() - startedAt };
}
`;

const SAMPLE_DEPLOY_LOG = [
  "[08:00:01] rollout: starting deployment to prod-node-01",
  "[08:00:02] build: verified checksum sha256:9f86d081884c7d659a2feaa0c55ad015",
  "[08:00:04] healthz: GET /healthz -> 200 OK (12ms)",
  "[08:00:05] rollout: traffic switched cleanly, 0 dropped connections",
].join("\n");

export function getScenarioInitialState(
  scenario: string | null
): { state: ChatState; scenarioName: string | null } {
  if (!scenario) {
    return { state: initialChatState, scenarioName: null };
  }

  const baseBots: BotView[] = [
    {
      id: "bot-guanjia",
      name: "管家 Bot",
      state: "idle",
      activeJobs: 1,
      nextWakeupAt: Date.now() + 1800000,
    },
    {
      id: "bot-coder",
      name: "代码工人 Bot",
      state: "idle",
      activeJobs: 0,
      nextWakeupAt: Date.now() + 3600000,
    },
  ];

  const now = Date.now();

  if (scenario === "showcase") {
    // An everyday morning for README screenshots: a routine check, a proactive report, a follow-up.
    const min = 60_000;
    // Times read like a real morning whenever the screenshot is taken.
    const at = (daysAgo: number, hour: number, minute: number): number => {
      const date = new Date(now);
      date.setDate(date.getDate() - daysAgo);
      date.setHours(hour, minute, 0, 0);
      return date.getTime();
    };
    const bots: BotView[] = [
      { id: "butler", name: "管家", avatar: "mascot:hex", state: "idle", activeJobs: 0, nextWakeupAt: at(-1, 8, 0), lastMessageAt: at(0, 8, 13) },
      { id: "scholar", name: "研究员", avatar: "mascot:grape", state: "idle", activeJobs: 0, lastMessageAt: at(1, 22, 10) },
      { id: "ops", name: "运维", avatar: "mascot:mint", state: "idle", activeJobs: 0, lastMessageAt: at(3, 19, 5) },
    ];
    const tool = (id: string, messageId: string, summary: string, output: string, at: number) => ({
      id,
      botId: "butler",
      messageId,
      name: "bash",
      class: "activity" as const,
      summary,
      status: "ok" as const,
      output,
      startedAt: at,
      endedAt: at + 2000,
    });
    return {
      scenarioName: scenario,
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots,
        rooms: [
          {
            id: "weekend",
            name: "周末出游",
            memberIds: ["butler", "scholar", "ops"],
            adminId: "butler",
            speakingBotIds: [],
            queue: [],
            paused: false,
            lastMessageAt: at(0, 7, 30),
          },
        ],
        activeBotId: "butler",
        connection: "connected",
        previews: {
          "bot:scholar": { text: "三篇论文的结论整理好了，分歧主要在样本量。", time: at(1, 22, 10) },
          "bot:ops": { text: "证书还有 21 天到期，我会在到期前一周续上。", time: at(3, 19, 5) },
          "room:weekend": { text: "管家：周日 9 点出发，行程发群里了。", time: at(0, 7, 34) },
        },
        conversations: {
          "bot:butler": {
            messages: [
              {
                id: "show-u-1",
                botId: "butler",
                role: "user",
                text: "帮我看一下昨晚 CI 报的 auth 并发问题，修完跑通单测告诉我；另外每天早上 8 点记得做服务器健康巡检",
                origin: "human",
                createdAt: at(1, 21, 40),
              },
              {
                id: "show-a-1",
                botId: "butler",
                role: "assistant",
                text: "好的，已设定每天 08:00 自动执行服务器巡检，平时静默不打扰。本地 auth 模块已定位：refreshSession() 缺乏互斥保护，正在应用原子锁并运行回归测试。",
                createdAt: at(1, 21, 41),
              },
              {
                id: "show-a-2",
                botId: "butler",
                role: "assistant",
                text: "⏰ 早上好。08:00 晨间定时主动巡检汇报：\n1. 本地开发：48/48 项单测全部跑通，已自动提交分支 fix/auth-race。\n2. SSH 运维：直连 nas-prod 巡检正常，磁盘使用率 58%，所有容器健康运行。",
                origin: "wakeup",
                createdAt: at(0, 8, 0),
              },
              {
                id: "show-u-2",
                botId: "butler",
                role: "user",
                text: "太棒了，提个 PR 把本次改动的校验记录发我",
                origin: "human",
                createdAt: at(0, 8, 12),
              },
              {
                id: "show-a-3",
                botId: "butler",
                role: "assistant",
                text: "已创建 Pull Request #142 (修复会话并发竞态)。修改涉及 2 个文件，本地构建通过，随时可合入主干。",
                attachments: [{ kind: "file", url: "#", name: "PR-142-修复校验报告.md", size: 4_320 }],
                createdAt: at(0, 8, 13),
              },
            ],
            tools: {
              "show-t-1": tool("show-t-1", "show-a-1", "bash: pnpm test tests/auth.test.ts", "FAIL (2 failed, 46 passed)\nConcurrency race in refreshSession()", at(1, 21, 40) + 30_000),
              "show-t-2": tool("show-t-2", "show-a-2", "ssh: root@nas-prod 'df -h && docker ps'", "/dev/sda1 200G 116G 58% /\nAll 6 containers healthy", at(0, 7, 59)),
              "show-t-3": tool("show-t-3", "show-a-3", "bash: git push origin fix/auth-race", "Branch 'fix/auth-race' set up to track remote.\nPR #142 created.", at(0, 8, 12) + 30_000),
            },
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
          "room:weekend": {
            messages: [
              { id: "room-u-1", botId: "", roomId: "weekend", role: "user", text: "周末想去郊外爬山，@所有人 帮我看看哪天合适", origin: "human", createdAt: at(0, 7, 26) },
              { id: "room-a-1", botId: "scholar", roomId: "weekend", role: "assistant", text: "查了天气：周六下午有雷阵雨，周日全天多云、18–24°C，周日更稳。", createdAt: at(0, 7, 28) },
              { id: "room-a-2", botId: "ops", roomId: "weekend", role: "assistant", text: "周日早上 8 点前出城不堵，回程建议 4 点前走。", createdAt: at(0, 7, 30) },
              { id: "room-a-3", botId: "butler", roomId: "weekend", role: "assistant", text: "那就定周日 9 点出发。行程和装备清单整理好了，周六晚上 9 点我再提醒你一次。", attachments: [{ kind: "file", url: "#", name: "周日爬山行程.md", size: 2_180 }], createdAt: at(0, 7, 34) },
            ],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "image-grid") {
    const messageId = "image-grid-message";
    const portraitsToolId = "image-grid-tool-portraits";
    const sheetToolId = "image-grid-tool-sheet";
    return {
      scenarioName: scenario,
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "image-grid-user",
                botId: "bot-guanjia",
                role: "user",
                text: "先画四张 9:16 全身立绘，再画一张 16:9 角色三视图设定表",
                origin: "human",
                createdAt: now - 60000,
              },
              {
                id: messageId,
                botId: "bot-guanjia",
                role: "assistant",
                text: "四张 9:16 角色立绘和一张 16:9 三视图设定表已经生成。",
                attachments: [
                  ...SAMPLE_PORTRAITS.map((item) => ({
                    kind: "image" as const,
                    url: item.url,
                    name: item.name,
                    mimeType: "image/svg+xml",
                    generated: {
                      toolCallId: portraitsToolId,
                      prompt: "角色全身立绘四张（9:16）",
                    },
                  })),
                  {
                    kind: "image" as const,
                    url: SAMPLE_TURNAROUND_SHEET,
                    name: "林夏-三视图.svg",
                    mimeType: "image/svg+xml",
                    generated: {
                      toolCallId: sheetToolId,
                      prompt: "角色三视图设定表（正面 / 侧面 / 背面，16:9）",
                    },
                  },
                ],
                createdAt: now - 30000,
              },
            ],
            tools: {
              [portraitsToolId]: {
                id: portraitsToolId,
                botId: "bot-guanjia",
                messageId,
                name: "generate_image",
                class: "card",
                summary: "生图：角色全身立绘四张（9:16）",
                status: "ok",
                output: "",
                startedAt: now - 45000,
                endedAt: now - 38000,
              },
              [sheetToolId]: {
                id: sheetToolId,
                botId: "bot-guanjia",
                messageId,
                name: "generate_image",
                class: "card",
                summary: "生图：角色三视图设定表（正面 / 侧面 / 背面，16:9）",
                status: "ok",
                output: "",
                startedAt: now - 37000,
                endedAt: now - 30000,
              },
            },
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "image-pending") {
    const messageId = "image-pending-message";
    const tool = (id: string, summary: string, count: number, aspect: string, startedAt: number) => ({
      id,
      botId: "bot-guanjia",
      messageId,
      name: "generate_image",
      class: "card" as const,
      summary,
      status: "running" as const,
      startedAt,
      pictures: { count, aspect },
    });
    return {
      scenarioName: scenario,
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              { id: "image-pending-user", botId: "bot-guanjia", role: "user", text: "林夏四套春装，再来一张三视图", origin: "human", createdAt: now - 30000 },
              { id: messageId, botId: "bot-guanjia", role: "assistant", text: "", createdAt: now - 25000 },
            ],
            tools: {
              "image-pending-spring": tool("image-pending-spring", "生图：林夏春装四套（9:16）", 4, "9:16", now - 23000),
              "image-pending-sheet": tool("image-pending-sheet", "生图：林夏三视图设定表（16:9）", 1, "16:9", now - 4000),
            },
            streamingMessageId: messageId,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "empty-sidebar") {
    return {
      scenarioName: "empty-sidebar",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: [],
        activeBotId: null,
        connection: "connected",
        conversations: {},
      },
    };
  }

  if (scenario === "empty") {
    return {
      scenarioName: "empty",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "streaming") {
    return {
      scenarioName: "streaming",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: [
          { ...baseBots[0]!, state: "running" },
          baseBots[1]!,
        ],
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "msg-u-1",
                botId: "bot-guanjia",
                role: "user",
                text: "请帮我检查项目协议并优化构建流程",
                origin: "human",
                createdAt: now - 5000,
              },
              {
                id: "msg-stream-1",
                botId: "bot-guanjia",
                role: "assistant",
                text: "正在检查项目协议...",
                createdAt: now - 3000,
              },
            ],
            tools: {
              "tool-read": {
                id: "tool-read",
                botId: "bot-guanjia",
                messageId: "msg-stream-1",
                name: "read",
                class: "activity",
                summary: "read packages/protocol/src/index.ts",
                status: "running",
                startedAt: now - 2000,
              },
            },
            streamingMessageId: "msg-stream-1",
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
        jobs: {
          "bot-guanjia": {
            "job-shell-1": {
              id: "job-shell-1",
              botId: "bot-guanjia",
              kind: "shell",
              title: "后台代码质量检查",
              status: "running",
              progress: "执行第 18/50 项安全校验...",
              startedAt: now - 80000,
            },
          },
        },
      },
    };
  }

  if (scenario === "tools-folded" || scenario === "tools-expanded" || scenario === "silent-turn") {
    return {
      scenarioName: scenario,
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        showSilentHistory: { "bot-guanjia": scenario === "silent-turn" },
        silentTurns: {
          "bot-guanjia": [
            { botId: "bot-guanjia", reason: "wakeup", at: now - 3600000 },
            { botId: "bot-guanjia", reason: "wakeup", at: now - 1800000 },
            { botId: "bot-guanjia", reason: "job", at: now - 600000 },
          ],
        },
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "msg-u-1",
                botId: "bot-guanjia",
                role: "user",
                text: "请帮我检查项目协议并优化构建流程",
                origin: "human",
                createdAt: now - 60000,
              },
              {
                id: "msg-a-1",
                botId: "bot-guanjia",
                role: "assistant",
                text:
                  "收到指令，我已为您完成项目状态检查与代码变更：\n\n" +
                  "```typescript\n" +
                  "// packages/protocol/src/index.ts\n" +
                  "export const WS_PATH = '/ws';\n" +
                  "export function toolClassOf(name: string): ToolClass {\n" +
                  "  return TOOL_CLASS_BY_NAME[name] ?? 'activity';\n" +
                  "}\n" +
                  "```\n\n" +
                  "生成的系统架构图已附在下方，请查阅。",
                attachments: [
                  {
                    kind: "image",
                    url: SAMPLE_SVG,
                    name: "diagram.svg",
                    mimeType: "image/svg+xml",
                  },
                ],
                createdAt: now - 50000,
              },
            ],
            tools: {
              "tool-read": {
                id: "tool-read",
                botId: "bot-guanjia",
                messageId: "msg-a-1",
                name: "read",
                class: "activity",
                summary: "read packages/protocol/src/index.ts",
                status: "ok",
                output: "// packages/protocol/src/index.ts (140 lines)\nexport type ToolClass = 'deliverable' | 'card' | 'silent' | 'activity';",
                startedAt: now - 58000,
                endedAt: now - 57000,
              },
              "tool-bash": {
                id: "tool-bash",
                botId: "bot-guanjia",
                messageId: "msg-a-1",
                name: "bash",
                class: "activity",
                summary: "bash: git status -s",
                status: "ok",
                output: "M packages/web/src/App.tsx\n?? packages/web/src/components/ChatArea.tsx",
                startedAt: now - 56000,
                endedAt: now - 55000,
              },
              "tool-grep": {
                id: "tool-grep",
                botId: "bot-guanjia",
                messageId: "msg-a-1",
                name: "grep",
                class: "activity",
                summary: "grep: 'WS_PATH' packages/protocol",
                status: "ok",
                output: "packages/protocol/src/index.ts:121:export const WS_PATH = \"/ws\";",
                startedAt: now - 54000,
                endedAt: now - 53000,
              },
              "tool-edit": {
                id: "tool-edit",
                botId: "bot-guanjia",
                messageId: "msg-a-1",
                name: "edit",
                class: "deliverable",
                summary: "edit: packages/web/src/components/ChatArea.tsx",
                status: "ok",
                output: "@@ -12,4 +12,6 @@\n+ import { ToolCallGroup } from \"./ToolCallGroup\";\n+ import { ToolDeliverable } from \"./ToolDeliverable\";",
                startedAt: now - 52000,
                endedAt: now - 51000,
              },
              "tool-write": {
                id: "tool-write",
                botId: "bot-guanjia",
                messageId: "msg-a-1",
                name: "write",
                class: "deliverable",
                summary: "write: packages/web/src/styles/custom.css",
                status: "ok",
                output: "/* custom styles */\n:root { --custom: 1; }",
                startedAt: now - 51000,
                endedAt: now - 50500,
              },
              "tool-img": {
                id: "tool-img",
                botId: "bot-guanjia",
                messageId: "msg-a-1",
                name: "generate_image",
                class: "card",
                summary: "生图：现代极简风格工作台概念图",
                status: "ok",
                output: "图片已成功生成并作为附件送达。",
                startedAt: now - 50000,
                endedAt: now - 48000,
              },
            },
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
        jobs: {
          "bot-guanjia": {
            "job-shell-1": {
              id: "job-shell-1",
              botId: "bot-guanjia",
              kind: "shell",
              title: "后台代码质量检查",
              status: "running",
              progress: "执行第 18/50 项安全校验...",
              startedAt: now - 80000,
            },
            "job-sync-2": {
              id: "job-sync-2",
              botId: "bot-guanjia",
              kind: "agent",
              title: "远程工作区分支同步",
              status: "succeeded",
              progress: "已同步分支 feat/web-ui 到主机 dev-node",
              startedAt: now - 120000,
              endedAt: now - 30000,
            },
          },
        },
      },
    };
  }

  if (scenario === "approval") {
    return {
      scenarioName: "approval",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: [
          { ...baseBots[0]!, state: "waiting_approval" },
          baseBots[1]!,
        ],
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "msg-u-1",
                botId: "bot-guanjia",
                role: "user",
                text: "清理过期的构建缓存并重置环境",
                origin: "human",
                createdAt: now - 10000,
              },
              {
                id: "msg-a-1",
                botId: "bot-guanjia",
                role: "assistant",
                text: "正在分析指令依赖... 发现涉及文件系统根部清理操作，依照安全规则已触发审批保护。",
                createdAt: now - 8000,
              },
            ],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
        approvals: {
          "appr-1": {
            approvalId: "appr-1",
            botId: "bot-guanjia",
            command: "rm -rf /var/cache/pibot/build && git reset --hard HEAD",
            reason: "清理编译缓存并重置冲突代码",
          },
        },
      },
    };
  }

  // secret-pending: the card is open; secret-saved: the owner saved it; secret-reloaded: a tab
  // opened after the request went out, so the card comes from the history page's running call.
  if (scenario === "secret-pending" || scenario === "secret-saved" || scenario === "secret-reloaded") {
    const saved = scenario === "secret-saved";
    const state: ChatState = {
      ...initialChatState,
      bootstrapped: true,
      bots: [{ ...baseBots[0]!, state: saved ? "idle" : "running" }, baseBots[1]!],
      activeBotId: "bot-guanjia",
      connection: "connected",
      conversations: {
        "bot:bot-guanjia": {
          messages: [
            { id: "msg-u-1", botId: "bot-guanjia", role: "user", text: "把旧的测试仓库删掉", origin: "human", createdAt: now - 10000 },
            { id: "msg-a-1", botId: "bot-guanjia", role: "assistant", text: "删仓库需要有 delete_repo 权限的令牌。", createdAt: now - 8000 },
          ],
          tools: {
            "call-secret": {
              id: "call-secret",
              botId: "bot-guanjia",
              messageId: "msg-a-1",
              name: "request_secret",
              class: "card",
              summary: "请求密钥：GITHUB_TOKEN_DELETE_REPO",
              status: saved ? "ok" : "running",
              ...(saved ? { output: "已提供", endedAt: now - 2000 } : {}),
              startedAt: now - 7000,
            },
          },
          streamingMessageId: null,
          draft: "",
          historyLoaded: true,
          hasMoreHistory: false,
          loadingEarlier: false,
        },
      },
      secretRequests:
        scenario === "secret-reloaded"
          ? {}
          : {
              "call-secret": {
                secretId: "call-secret",
                botId: "bot-guanjia",
                keyName: "GITHUB_TOKEN_DELETE_REPO",
                reason: "删除 GitHub 仓库需要带 delete_repo 权限的令牌",
                ...(saved ? { decision: "provided" as const } : {}),
              },
            },
    };
    const tools = Object.values(state.conversations["bot:bot-guanjia"]!.tools);
    return { scenarioName: scenario, state: withHistorySecretRequests(state, tools) };
  }

  if (scenario === "cards") {
    // Every card a turn can open at once: approval, ask_user and a secret input.
    const base = getScenarioInitialState("approval").state;
    return {
      scenarioName: "cards",
      state: {
        ...base,
        asks: {
          "ask-1": { askId: "ask-1", botId: "bot-guanjia", question: "缓存清理完后要不要顺便重新构建？", options: ["现在构建", "明早再说", "不用了"] },
        },
        secretRequests: {
          "secret-1": { secretId: "secret-1", botId: "bot-guanjia", keyName: "GITHUB_TOKEN", reason: "推送修复分支需要 GitHub 令牌" },
        },
      },
    };
  }

  if (scenario === "code-blocks") {
    // One bot reply per code shape: labelled, unlabelled, one very long line, multi-line, inside a list.
    const base = getScenarioInitialState("approval").state;
    const fence = "```";
    const replies = [
      `带语言标签：\n\n${fence}ts\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n${fence}`,
      `不带语言，行内对照 \`npm run build\`：\n\n${fence}\ncd /srv/pibot && pnpm install\npnpm build\n${fence}`,
      `超长单行：\n\n${fence}bash\ncurl -fsSL "https://example.com/api/v1/releases/latest?channel=stable&platform=darwin-arm64&include=checksums,signatures,notes" -H "Authorization: Bearer $TOKEN" | jq '.assets[] | select(.name | endswith(".dmg")) | .browser_download_url'\n${fence}`,
      `多行，中间有空行：\n\n${fence}python\nimport json\n\n\ndef load(path):\n    with open(path) as f:\n        return json.load(f)\n\n\nprint(load("config.json"))\n${fence}`,
      `嵌套在列表里：\n\n1. 先装依赖：\n   ${fence}bash\n   pnpm install\n   ${fence}\n2. 再改配置：\n\n    ${fence}json\n    {\n      "port": 8080,\n\n      "host": "0.0.0.0"\n    }\n    ${fence}\n\n3. 最后重启服务。`,
    ];
    return {
      scenarioName: "code-blocks",
      state: {
        ...base,
        approvals: {},
        bots: [{ ...baseBots[0]!, state: "idle" }, baseBots[1]!],
        conversations: {
          "bot:bot-guanjia": {
            ...base.conversations["bot:bot-guanjia"]!,
            messages: [
              { id: "code-u", botId: "bot-guanjia", role: "user", text: "把这几段代码发我看看", origin: "human", createdAt: now - 60_000 },
              ...replies.map((text, index) => ({ id: `code-a-${index}`, botId: "bot-guanjia", role: "assistant" as const, text, createdAt: now - 50_000 + index * 1000 })),
            ],
          },
        },
      },
    };
  }

  if (scenario === "file-cards") {
    // All file kinds in one thread: image, PDF, Markdown, code, plain/long-name logs, and unsupported binaries.
    const base = getScenarioInitialState("approval").state;
    return {
      scenarioName: "file-cards",
      state: {
        ...base,
        approvals: {},
        bots: [{ ...baseBots[0]!, state: "idle" }, baseBots[1]!],
        conversations: {
          "bot:bot-guanjia": {
            ...base.conversations["bot:bot-guanjia"]!,
            messages: [
              { id: "file-u", botId: "bot-guanjia", role: "user", text: "把部署日志和评审资料都发我", origin: "human", createdAt: now - 60_000 },
              {
                id: "file-a",
                botId: "bot-guanjia",
                role: "assistant",
                text: "部署完成，线上已经在跑新版本。架构图、评审 PDF、发布说明、脚本和离线包都附在下方。",
                attachments: [
                  { kind: "image", url: SAMPLE_SVG, name: "架构示意图.svg", mimeType: "image/svg+xml" },
                  { kind: "file", url: samplePdfDataUrl(), name: "architecture-review.pdf", mimeType: "application/pdf", size: 245_760 },
                  { kind: "file", url: textDataUrl("text/markdown", SAMPLE_FILE_MARKDOWN), name: "release-notes.md", mimeType: "text/markdown", size: 4_320 },
                  { kind: "file", url: textDataUrl("text/typescript", SAMPLE_FILE_CODE), name: "worker.ts", mimeType: "text/typescript", size: 3_180 },
                  { kind: "file", url: textDataUrl("text/plain", SAMPLE_DEPLOY_LOG), name: "deploy.log", mimeType: "text/plain", size: 1_024 },
                  { kind: "file", url: textDataUrl("text/plain", SAMPLE_DEPLOY_LOG), name: "compression-worker-rollout-2026-11-14T08-00-00Z-registry.example.com-pibot.log", mimeType: "text/plain", size: 48_210 },
                  { kind: "file", url: "data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==", name: "project-spec.docx", size: 128_400 },
                  { kind: "file", url: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==", name: "release-bundle.zip", size: 2_411_724 },
                ],
                createdAt: now - 50_000,
              },
            ],
          },
        },
      },
    };
  }

  if (scenario === "300-messages") {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 300; i++) {
      const isUser = i % 2 === 1;
      messages.push({
        id: `msg-${i}`,
        botId: "bot-guanjia",
        role: isUser ? "user" : "assistant",
        text: isUser
          ? `第 ${i} 条用户提问：请说明系统的运行状态与当前性能指标。`
          : `第 ${i} 条助手回复：当前系统各项服务运行正常。\n\n包含两个段落，这是第二段说明。`,
        ...(isUser ? { origin: "human" as const } : {}),
        createdAt: now - (301 - i) * 1000,
      });
    }
    return {
      scenarioName: "300-messages",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages,
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "reconnect") {
    return {
      scenarioName: "reconnect",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "reconnecting",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "msg-1",
                botId: "bot-guanjia",
                role: "user",
                text: "网络波动测试",
                origin: "human",
                createdAt: now - 5000,
              },
              {
                id: "msg-2",
                botId: "bot-guanjia",
                role: "assistant",
                text: "正在处理中，等待连接恢复...",
                createdAt: now - 3000,
              },
            ],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "row-states") {
    return {
      scenarioName: "row-states",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "msg-u-1",
                botId: "bot-guanjia",
                role: "user",
                text: "让代码工人看一下构建脚本，顺便把结果带回来。",
                origin: "human",
                createdAt: now - 60000,
              },
              {
                id: "msg-a-1",
                botId: "bot-guanjia",
                role: "assistant",
                text: "好的，我把这件事转给代码工人。",
                createdAt: now - 55000,
              },
              {
                id: "msg-bot-u",
                botId: "bot-guanjia",
                role: "user",
                origin: "bot",
                fromBotId: "bot-coder",
                text: "收到，构建脚本我会检查，稍后把结论发回来。",
                createdAt: now - 50000,
              },
              {
                id: "msg-bot-a",
                botId: "bot-guanjia",
                role: "assistant",
                origin: "bot",
                fromBotId: "bot-coder",
                text: "检查完了：构建脚本没有问题，只补了一个缓存目录。",
                createdAt: now - 45000,
              },
              {
                id: "msg-event",
                botId: "bot-guanjia",
                role: "system",
                text: "收到外部事件：仓库 main 分支有新提交",
                createdAt: now - 40000,
              },
              {
                id: "msg-fallback",
                botId: "bot-guanjia",
                role: "system",
                text: "主模型响应超时，已自动切换到备用模型重试。",
                createdAt: now - 35000,
              },
              {
                id: "msg-stop",
                botId: "bot-guanjia",
                role: "system",
                text: "已停止",
                createdAt: now - 30000,
              },
              {
                id: "msg-error",
                botId: "bot-guanjia",
                role: "system",
                text: "出错了：图片服务未配置",
                createdAt: now - 25000,
              },
              {
                id: "msg-steps",
                botId: "bot-guanjia",
                role: "assistant",
                text: "这次步骤用完了。可以让我继续吗？",
                createdAt: now - 20000,
              },
              {
                id: "msg-compact",
                botId: "bot-guanjia",
                role: "system",
                text: "上下文已压缩，保留最近 20 条消息",
                createdAt: now - 15000,
              },
            ],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "bot-thread") {
    return {
      scenarioName: "bot-thread",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              {
                id: "msg-u-1",
                botId: "bot-guanjia",
                role: "user",
                text: "让代码工人看一下构建脚本。",
                origin: "human",
                createdAt: now - 80000,
              },
              {
                id: "msg-a-1",
                botId: "bot-guanjia",
                role: "assistant",
                text: "好的，我去问代码工人。",
                createdAt: now - 75000,
              },
              {
                id: "ask-out:a1",
                botId: "bot-guanjia",
                role: "assistant",
                origin: "bot",
                fromBotId: "bot-coder",
                text: "请检查一下构建脚本里的缓存目录。",
                createdAt: now - 70000,
              },
              {
                id: "msg-ask-1",
                botId: "bot-guanjia",
                role: "user",
                origin: "bot",
                fromBotId: "bot-coder",
                text: "[ASK] 代码工人 Bot 回复了你的问题「请检查一下构建脚本里的缓存目录。」：\n检查完了：构建脚本没有问题，只补了一个缓存目录。",
                createdAt: now - 60000,
              },
              {
                id: "msg-a-2",
                botId: "bot-guanjia",
                role: "assistant",
                text: "他检查完了，没有问题。",
                createdAt: now - 55000,
              },
              {
                id: "msg-in-1",
                botId: "bot-guanjia",
                role: "user",
                origin: "bot",
                fromBotId: "bot-coder",
                text: "[来自 代码工人 Bot 的消息]\n另外，测试也绿了。",
                createdAt: now - 40000,
              },
              {
                id: "msg-a-3",
                botId: "bot-guanjia",
                role: "assistant",
                text: "收到，测试绿了。",
                createdAt: now - 35000,
              },
            ],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
      },
    };
  }

  if (scenario === "error") {
    return {
      scenarioName: "error",
      state: initialChatState,
    };
  }

  // Background-job notes as a narrow screen gets them: a finished job's line ends on the last log
  // line, often one long path or URL with nowhere to break, and a running job's title is a command.
  if (scenario === "job-notices") {
    const longCommand =
      "cd /srv/pibot/releases/2026-11-11T14-05-00Z/packages/server&&pnpm--filter=@pibot/server--workspace-root=/srv/pibot/releases/current build";
    const lastLogLine = "/srv/pibot/releases/2026-11-11T14-05-00Z/packages/web/dist/assets/index-BvQS6iYk.js";
    return {
      scenarioName: "job-notices",
      state: {
        ...initialChatState,
        bootstrapped: true,
        bots: baseBots,
        activeBotId: "bot-guanjia",
        connection: "connected",
        conversations: {
          "bot:bot-guanjia": {
            messages: [
              { id: "jn-1", botId: "bot-guanjia", role: "user", text: "后台把前端构建一下", createdAt: now - 300000 },
              {
                id: "jn-2",
                botId: "bot-guanjia",
                role: "assistant",
                origin: "job",
                text: `后台任务「pnpm --filter @pibot/web build」已完成（成功，用时 3 分钟）：${lastLogLine}`,
                createdAt: now - 120000,
              },
              {
                id: "jn-3",
                botId: "bot-guanjia",
                role: "system",
                text: `后台任务「${longCommand}」的结果没能送达：ENOENT:${lastLogLine}`,
                createdAt: now - 60000,
              },
            ],
            tools: {},
            streamingMessageId: null,
            draft: "",
            historyLoaded: true,
            hasMoreHistory: false,
            loadingEarlier: false,
          },
        },
        jobs: {
          "bot-guanjia": {
            "job-long-1": {
              id: "job-long-1",
              botId: "bot-guanjia",
              kind: "shell",
              title: longCommand,
              command: longCommand,
              status: "running",
              progress: lastLogLine,
              startedAt: now - 80000,
              usage: { input: 1_234_567, output: 98_765, cacheRead: 10_240_000, cacheWrite: 0 },
            },
          },
        },
      },
    };
  }

  return { state: initialChatState, scenarioName: null };
}
