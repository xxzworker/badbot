import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BotId, PlanItem, ServerEvent } from "@pibot/protocol";
import {
  applyPlanItems,
  isPlanOpen,
  parsePlanArgs,
  planInProgressReminder,
  planMergeOf,
  planReminderText,
  PLAN_REMINDER_CUSTOM_TYPE,
  PLAN_STALE_USER_TURNS,
} from "./plan.js";
import type { PiSessionLike } from "./session-runtime.js";

export interface PlanTrackerDeps {
  botId: BotId;
  initialPlan?: PlanItem[];
  now: () => number;
  emit: (events: ServerEvent[]) => void;
  session: Pick<PiSessionLike, "sendCustomMessage">;
}

export interface PlanTracker {
  getPlan(): PlanItem[];
  countOwnerTurn(): void;
  remindUnfinishedPlan(): void;
  handleEvent(event: AgentSessionEvent): void;
  compactionReminder(): string;
}

/** Tracks the bot's working plan, stale-plan abandonment, and compaction/unfinished reminders. */
export function createPlanTracker(deps: PlanTrackerDeps): PlanTracker {
  const { botId, now, emit, session } = deps;
  let plan: PlanItem[] = deps.initialPlan !== undefined ? [...deps.initialPlan] : [];
  /** Owner messages since the bot last touched its plan. */
  let ownerTurnsSincePlan = 0;
  /** The plan last reminded about, so an unchanged plan is not nagged about every run. */
  let remindedPlan: string | undefined;
  const pendingPlanArgs = new Map<string, unknown>();

  /** The final list still goes out so the UI can say it finished; the runtime keeps only open plans. */
  function setPlan(items: PlanItem[]): void {
    plan = isPlanOpen(items) ? items : [];
    ownerTurnsSincePlan = 0;
    emit([{ type: "plan.update", botId, items, updatedAt: now() }]);
  }

  /** A plan the bot has not touched for a few owner messages was abandoned: close it. */
  function countOwnerTurn(): void {
    ownerTurnsSincePlan += 1;
    if (plan.length === 0 || ownerTurnsSincePlan < PLAN_STALE_USER_TURNS) return;
    plan = [];
    emit([{ type: "plan.update", botId, items: [], updatedAt: now() }]);
  }

  /** A run that left steps marked in progress gets one hidden nudge before the next run. */
  function remindUnfinishedPlan(): void {
    const note = planInProgressReminder(plan);
    const signature = JSON.stringify(plan);
    if (note === "" || signature === remindedPlan || session.sendCustomMessage === undefined) return;
    remindedPlan = signature;
    void session.sendCustomMessage(
      { customType: PLAN_REMINDER_CUSTOM_TYPE, content: note, display: false },
      { triggerTurn: false },
    );
  }

  function handleEvent(event: AgentSessionEvent): void {
    if (event.type === "tool_execution_start" && event.toolName === "update_plan") {
      pendingPlanArgs.set(event.toolCallId, event.args);
      return;
    }
    if (event.type === "tool_execution_end" && event.toolName === "update_plan") {
      const args = pendingPlanArgs.get(event.toolCallId);
      pendingPlanArgs.delete(event.toolCallId);
      if (event.isError) return;
      const applied = applyPlanItems(parsePlanArgs(args), {
        merge: planMergeOf(args),
        current: plan,
      });
      if (applied.ok) setPlan(applied.items);
    }
  }

  return {
    getPlan: () => [...plan],
    countOwnerTurn,
    remindUnfinishedPlan,
    handleEvent,
    compactionReminder: () => planReminderText(plan),
  };
}
