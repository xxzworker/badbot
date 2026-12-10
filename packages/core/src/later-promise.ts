/**
 * "等它压完，我就把要求发过去" is a promise about a later step. Once the run ends, only an owner
 * message, a background job, a timer or another bot's reply wakes the bot again, so a promise
 * with none of those armed is never kept. The runtime checks the final reply of a private run for
 * such a promise and, when nothing is armed, asks the model once to arm something or correct itself.
 */

export const UNARMED_PROMISE_CUSTOM_TYPE = "unarmed_promise";

export const UNARMED_PROMISE_NOTE = [
  "[状态，不是用户消息] 你刚说要等别的事做完再接着做，但现在没有东西会在那时叫醒你：没有在跑的后台任务、没有在等的回复，这一轮也没设定时。",
  "回合结束后只有用户新消息、后台任务结束或久无输出、定时任务和别的助手的回复会叫醒你。",
  "现在选一个：用后台命令等它结束（结束会叫醒你；「空闲」可能只是两步之间的停顿，醒来先核实结果），或用 update_routine 定个时回来查，或现在就做下一步，或告诉用户需要他来提醒你。",
  "改了做法就用一句话更正刚才的说法；刚才说的本来就成立（比如等的是用户自己），只回复 NO_REPLY。",
].join("");

/** A wait on the owner is kept by the owner's next message, so it is not a dangling promise. */
const WAITS_ON_OWNER = /等(?:待)?(?:你|您)|(?:你|您)[^，,。！？!?\n]{0,8}?(?:之后|以后|后|完|好了)/;

const LATER_STEP: readonly RegExp[] = [
  // 等它压完，我就… / 等 claude 跑完再… / 等那边回复了我会…
  /等[^。！？!?\n]{0,24}?(?:完|好|结束|出来|回来|回复|返回|就绪|空闲)[^。！？!?\n]{0,12}?(?:我|再|就|会|然后)/,
  // 压完后我就… / 跑完之后再… / 结束以后会…
  /(?:完|好|结束|完成|出结果)(?:了)?(?:之后|以后|后)[，,\s]*(?:我)?(?:就|再|会|马上|立刻)/,
  // 稍后我再… / 回头我会… / 待会再…
  /(?:稍后|晚点|过会儿?|待会儿?|一会儿|回头)[，,\s]*(?:我)?(?:再|会|就)/,
  // 我会盯着 / 我会继续跟进
  /我会(?:继续|一直)?(?:盯着|留意|关注|跟进|监控|守着)/,
  // 我只在旁边看进度 / 在一旁盯着 / 我先盯着进展（not a bare 看着, nor 看着进度条）
  /(?:在旁边|在一旁)(?:看|盯|守)(?:着|进度|进展)/,
  /(?:盯着|看着)(?:进度|进展)(?!条)/,
  // 有结果了我就… / 出进展就告诉你
  /(?:有|出)(?:了)?(?:结果|进展|回复)(?:了)?[，,\s]*(?:我)?(?:就|再|会|马上)/,
  /\b(?:once|when|after)\s+(?:it|that|this|they|the\s+\w+)\b[^.!?\n]{0,60}\bI(?:'ll|\s+will)\b/i,
  /\bI(?:'ll|\s+will)\s+(?:check\s+back|follow\s+up|keep\s+an\s+eye|report\s+back|let\s+you\s+know)\b/i,
];

/** True when some sentence of `text` promises a step for later that is not a wait on the owner. */
export function promisesLaterStep(text: string): boolean {
  const prose = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  return prose
    .split(/(?<=[。！？!?\n])/)
    .some((sentence) => !WAITS_ON_OWNER.test(sentence) && LATER_STEP.some((pattern) => pattern.test(sentence)));
}
