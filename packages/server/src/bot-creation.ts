import type { BotConfigView, BotCapabilities, BusyInputMode, QuietHours, ServerEvent, ThinkingLevelSetting } from "@pibot/protocol";
import type { AppStoreLike, BotRuntimeLike } from "./contracts.js";
import { HttpError } from "./errors.js";
import { toBotView } from "./http-parse.js";

export const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface CreateBotInput {
  id: string;
  name: string;
  avatar?: string | null;
  persona?: string;
  model?: string;
  contextBudgetTokens?: number | null;
  thinkingLevel?: ThinkingLevelSetting | null;
  busyMode?: BusyInputMode;
  quietHours?: QuietHours | null;
  capabilities?: Partial<BotCapabilities>;
  machine?: string | null;
}

export interface BotCreationDependencies {
  store: Pick<AppStoreLike, "bots">;
  now: () => number;
  defaultModel: () => string;
  validateModel?: (model: string) => void;
  validateMachine?: (machineId: string) => Promise<void>;
  getRuntime: (botId: string) => BotRuntimeLike | undefined;
  broadcast: (event: ServerEvent) => void;
}

/** One persistence path for the owner HTTP route and the owner-only chat tool. */
export async function createPersistedBot(
  deps: BotCreationDependencies,
  input: CreateBotInput,
): Promise<BotConfigView> {
  if (!BOT_ID_RE.test(input.id)) {
    throw new HttpError(400, "validation", "机器人 id 需为 1–32 位小写字母、数字或短横线", {
      id: "机器人 id 需为 1–32 位小写字母、数字或短横线",
    });
  }
  const name = input.name.trim();
  if (name === "") throw new HttpError(400, "validation", "请填写名称", { name: "请填写名称" });
  if (deps.store.bots.get(input.id) !== undefined) {
    throw new HttpError(409, "conflict", `机器人 ${input.id} 已存在`);
  }
  if (input.avatar !== undefined && input.avatar !== null && typeof input.avatar !== "string") {
    throw new HttpError(400, "validation", "头像无效", { avatar: "头像无效" });
  }
  if (input.model !== undefined && input.model.trim() === "") {
    throw new HttpError(400, "validation", "模型无效", { model: "模型无效" });
  }
  if (input.model !== undefined) deps.validateModel?.(input.model);
  if (input.machine !== undefined && input.machine !== null) {
    if (typeof input.machine !== "string") throw new HttpError(400, "bad_request", "工作电脑无效");
    if (deps.validateMachine === undefined) throw new HttpError(400, "bad_request", "工作电脑无效");
    await deps.validateMachine(input.machine);
  }
  const now = deps.now();
  const bot = deps.store.bots.create({
    id: input.id,
    name,
    avatar: input.avatar === undefined ? null : input.avatar,
    persona: input.persona ?? "",
    model: input.model ?? deps.defaultModel(),
    ...(input.contextBudgetTokens === undefined ? {} : { contextBudgetTokens: input.contextBudgetTokens }),
    ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
    busyMode: input.busyMode ?? "steer",
    ...(input.quietHours === undefined ? {} : { quietHours: input.quietHours }),
    capabilities: input.capabilities ?? {},
    machine: input.machine === undefined ? null : input.machine,
    createdAt: now,
    updatedAt: now,
  });
  deps.broadcast({ type: "bot.update", bot: toBotView(bot, deps.getRuntime(bot.id)) });
  return bot;
}
