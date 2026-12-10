import { stringEnum } from "../tool-schema.js";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { PlanItem } from "@pibot/protocol";
import { Type } from "typebox";
import { applyPlanItems } from "../plan.js";
import { textToolResult } from "./result.js";

const planItemSchema = Type.Object({
  id: Type.String({ description: "稳定 id，合并时靠它认领" }),
  text: Type.String({ description: "步骤说明" }),
  status: stringEnum(["pending", "in_progress", "completed", "cancelled"]),
});

const updatePlanSchema = Type.Object({
  items: Type.Array(planItemSchema, {
    description: "要写入的项；merge=false 时即整张清单，空数组表示清除",
  }),
  merge: Type.Boolean({
    description: "true 按 id 合并，只传有变化的项；false 整表替换",
  }),
});

export interface UpdatePlanToolDeps {
  setItems: (items: PlanItem[]) => void;
  getItems?: () => PlanItem[];
}

export function createUpdatePlanTool(deps: UpdatePlanToolDeps) {
  return defineTool({
    name: "update_plan",
    label: "更新计划",
    description:
      "跨并行工作的任务清单。多步的活先记再做；开始标 in_progress，做完一项当场标 completed（不要攒到最后），不要了标 cancelled。可多项同时进行。"
      + "每来一条新消息或后台任务结束时先对一遍清单。闲聊、提问和一两步能做完的不用记。",
    parameters: updatePlanSchema,
    async execute(_toolCallId, params) {
      const result = applyPlanItems(params.items, {
        merge: params.merge,
        current: deps.getItems?.() ?? [],
      });
      if (!result.ok) {
        throw new Error(result.error);
      }
      deps.setItems(result.items);
      const count = result.items.length;
      return textToolResult(count === 0 ? "已清除计划" : `已更新计划（${count} 项）`);
    },
  });
}
