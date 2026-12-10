/**
 * One approval per task and place, instead of one per click: a browser or desktop helper asks
 * once before it acts on a site or a computer, then works there without more cards. Actions that
 * cannot be taken back (paying, deleting, sending, quitting an app) still ask every time, and so
 * does every action when the owner chose "every" mode. A new site needs its own card, so a page
 * that talks the helper into going elsewhere cannot act there unasked.
 */

export interface TaskGrantGate {
  ensureAlways(botId: string, command: string, reason: string, signal?: AbortSignal): Promise<void>;
  /** "every" mode: a grant does not cover single actions. */
  asksEveryAction?(botId: string): boolean;
}

export interface TaskGrantAction {
  /** Where the action happens: a site (`github.com`) or a computer's name. The grant covers it. */
  place: string;
  /** What runs, shown on a card for this one action. */
  detail: string;
  /** What is acted on (a button's label, a click target), checked for irreversible words. */
  subject?: string;
  /** The page the action happens on, checked for checkout and payment paths. */
  url?: string;
  /** Known to be irreversible already (a quit or close chord); the reason shown. */
  irreversible?: string;
}

export interface TaskGrant {
  ensure(action: TaskGrantAction, signal?: AbortSignal): Promise<void>;
}

const TASK_PREVIEW_CHARS = 200;

const IRREVERSIBLE_WORDS = [
  "支付", "付款", "购买", "下单", "结算", "转账", "充值", "订阅", "续费",
  "删除", "注销", "清空", "卸载", "格式化", "发送", "发布", "发表", "提交",
];
const IRREVERSIBLE_ENGLISH =
  /\b(?:pay|payment|purchase|buy|checkout|check out|place order|order now|subscribe|transfer|delete|remove|erase|uninstall|format|publish|post|send|submit)\b/i;
const PAYMENT_URL = /(?:^|[/.?&=_-])(?:checkout|payment|pay|billing|purchase|cashier)(?:$|[/.?&=_-])/i;

/** The word that makes an action hard to take back, or undefined. */
export function irreversibleWord(text: string): string | undefined {
  const chinese = IRREVERSIBLE_WORDS.find((word) => text.includes(word));
  if (chinese !== undefined) return chinese;
  return IRREVERSIBLE_ENGLISH.exec(text)?.[0];
}

/** True for a checkout, payment or billing page. */
export function isPaymentUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return PAYMENT_URL.test(`${parsed.hostname}${parsed.pathname}`);
  } catch {
    return false;
  }
}

function preview(task: string): string {
  const flat = task.replace(/\s+/g, " ").trim();
  return flat.length > TASK_PREVIEW_CHARS ? `${flat.slice(0, TASK_PREVIEW_CHARS)}…` : flat;
}

export function createTaskGrant(options: {
  botId: string;
  task: string;
  gate: TaskGrantGate;
  /** "在 github.com 上操作" / "在 工作站 的桌面上操作". */
  describePlace: (place: string) => string;
}): TaskGrant {
  const granted = new Set<string>();
  return {
    async ensure(action, signal) {
      const { botId, gate } = options;
      const where = options.describePlace(action.place);
      if (gate.asksEveryAction?.(botId) === true) {
        await gate.ensureAlways(botId, action.detail, `${where}（已设为每条操作都要确认）`, signal);
        return;
      }
      const word =
        action.irreversible ??
        (action.subject === undefined ? undefined : irreversibleWord(action.subject)) ??
        (action.url !== undefined && isPaymentUrl(action.url) ? "付款页面" : undefined);
      if (word !== undefined) {
        await gate.ensureAlways(botId, action.detail, `${where}：可能收不回来（${word}），每次都要确认`, signal);
        granted.add(action.place);
        return;
      }
      if (granted.has(action.place)) return;
      await gate.ensureAlways(
        botId,
        `${where}\n任务：${preview(options.task)}`,
        `允许这个子任务${where}；本任务里的点击和输入不再逐步确认，付款、删除、发送仍会问你`,
        signal,
      );
      granted.add(action.place);
    },
  };
}
