import type { Attachment, ChatMessage } from "@pibot/protocol";
import { applyMediaNote, stripSteerPrefix } from "../steer.js";
import { MAX_SENT_IMAGES } from "../tools/attach-file.js";
import {
  LEGACY_RELAY_LAST_TURN_NOTE,
  LEGACY_ROOM_QUIET_CHECK_NOTE,
  RELAY_LAST_TURN_NOTE,
  RESTART_INTERRUPTED_NOTE,
  ROOM_REPLY_NUDGE,
} from "./errors.js";

/** Who a room line can come from: enough to label it. */
export interface RoomMemberRef {
  id: string;
  name: string;
}

export const HUMAN_SPEAKER = "用户";
export const SYSTEM_SPEAKER = "系统";

export function fenceRoomMessage(speaker: string, text: string): string {
  return `[群聊消息 · ${speaker}]\n${text}`;
}

/**
 * What a member reads for one room row: the text plus a line per attachment, so an
 * attachment-only row is not an empty block. Videos and images get the same link note as a
 * private chat (watch_video and ssh upload need it); images also reach the model as image
 * blocks (roomPromptAttachments).
 */
export function roomMessageBody(message: Pick<ChatMessage, "text" | "attachments">): string {
  const attachments = message.attachments ?? [];
  const lines = attachments.flatMap((item) => {
    if (item.kind === "image" || item.kind === "video") return [];
    return [`[发送了文件：${item.name ?? item.url.split("/").pop() ?? item.url}]`];
  });
  const text = [message.text.trim(), ...lines].filter((line) => line !== "").join("\n");
  return applyMediaNote(text, attachments);
}

/** Originals for upload preparation; image blocks keep the same cap as a sent batch. */
export function roomPromptAttachments(messages: readonly Pick<ChatMessage, "attachments">[]): Attachment[] {
  const attachments = messages.flatMap((message) => message.attachments ?? []);
  const images = new Set(attachments.filter((item) => item.kind === "image").slice(-MAX_SENT_IMAGES));
  return attachments.filter((item) => item.kind !== "image" || images.has(item));
}

export function speakerLabel(
  message: Pick<ChatMessage, "role" | "botId">,
  members: readonly RoomMemberRef[],
): string {
  if (message.role === "user") return HUMAN_SPEAKER;
  if (message.role === "system") return SYSTEM_SPEAKER;
  const member = members.find((item) => item.id === message.botId);
  return member?.name !== undefined && member.name !== "" ? member.name : message.botId;
}

/** First line of a persona, clipped: enough for a peer to know who does what. */
export function personaBlurb(persona: string | undefined): string {
  const first = persona?.split("\n")[0]?.trim() ?? "";
  return first.length > 40 ? `${first.slice(0, 40)}…` : first;
}

export function roomSystemSection(input: {
  roomName: string;
  roomId: string;
  topic: string;
  members: readonly (RoomMemberRef & { persona?: string })[];
  selfId: string;
  selfName: string;
  adminId: string;
}): string {
  const topic = input.topic.trim() === "" ? "（无）" : input.topic.trim();
  const memberLines = input.members
    .map((member) => {
      const blurb = personaBlurb(member.persona);
      return `- ${member.name}（id: ${member.id}）${blurb === "" ? "" : `：${blurb}`}`;
    })
    .join("\n");
  return [
    "[群聊设定]",
    `房间：${input.roomName}（id: ${input.roomId}）`,
    `主题：${topic}`,
    "成员：",
    memberLines,
    `你是 ${input.selfName}（id: ${input.selfId}）。`,
    ...(input.selfId === input.adminId ? ["你是管理员。"] : []),
    // Routing (see RoomRuntime.wakeOthers): any new message wakes every other member, whatever it
    // says; each member decides for itself whether to speak, and silence is a normal answer.
    "群里每有一条新消息，所有成员都会被叫醒：轮到你时会带上你上次发言后的全部新消息，说不说由你自己定。",
    "被 @ 到的人必须回；别人已经答过就简短补充或表态，不要 NO_REPLY。没被 @ 到、也没有新东西可补，就只回复 NO_REPLY：沉默是正常选择，不要发“收到”“待命”“我在等”。",
    "要别人接手，就写 @名字，说清交给谁、要做什么，然后停下，不用等回复。有结论了就不再派活。",
    "群里的回复写在正常回复里，一两句话即可，本轮最多三条。不要重复别人刚说过的。",
    "接着刚才的话说：补充、赞同、反对或追问一句，需要时叫对方名字。不要替别人或用户说话，不要旁白，不要总结整段对话。说完就停。",
    "工具和未定稿都是草稿，不发到群里；不用先回一句再动手，做完一次说结果。",
    "要干的活超过半分钟（改代码、跑测试），用 run_subagent 设 background 放后台，这轮只说一句接了什么就结束；做完会叫醒你，再发结果。接了活就这轮开工，别说“确认后开工”“先看看再说”就结束；真要确认，就 @ 对方问。",
    "接下活就各自去干，不必在群里逐步同步；有交接或阶段结果再发。做完把结果发回群里。要私下对齐：对用户用 message_user，对别的助手用 ask_bot，不必在群里来回 @。",
    `活要做很久、中途得让群里知道（交接、阶段结果）时，用 message_room 把一两句话发到本群（room 填 ${input.roomId}），发完接着干，不结束这一轮；它和回复合起来本轮最多三条，发过的话最后别再写一遍，没别的要说就回复 NO_REPLY。`,
    "工具和私聊基本一样都能用，只有问用户、要密钥只能私聊，别因此说自己缺工具。可以用私聊里知道的事回答，用户要求别带进群的除外；不要去翻别的助手的私聊、记忆或文件；也别请群里的人登录或填密钥。",
    "要私下告诉用户时用 message_user：它只发到私聊，群里看不到。没被 @ 到、只想私下说，就回 NO_REPLY 再调用它。",
  ].join("\n");
}

/**
 * True when this user turn is a group-chat prompt, not something the owner typed in private.
 * The transcript keeps the date line the model saw in front of it.
 */
const ROOM_SYSTEM_NOTES = [
  ROOM_REPLY_NUDGE,
  RELAY_LAST_TURN_NOTE,
  RESTART_INTERRUPTED_NOTE,
  LEGACY_ROOM_QUIET_CHECK_NOTE,
  LEGACY_RELAY_LAST_TURN_NOTE,
];

/** Runtime notes injected into a room turn; they must not appear as the owner talking in 私聊. */
function isRoomSystemNote(bare: string): boolean {
  return ROOM_SYSTEM_NOTES.some((note) => bare === note || bare.startsWith(note) || bare.includes(`\n${note}`));
}

export function isRoomPromptText(text: string): boolean {
  const trimmed = stripSteerPrefix(text.trimStart()).trimStart();
  return (
    trimmed.startsWith("[群聊设定]") ||
    trimmed.startsWith("[群聊消息 ·") ||
    isRoomSystemNote(trimmed)
  );
}

/**
 * Prompt a member with fenced messages it has not seen. The room header is only included when
 * `header` is given: the runtime sends it once per session and again when it changes.
 */
export function buildMemberPrompt(input: {
  header?: string;
  members: readonly RoomMemberRef[];
  unseen: readonly ChatMessage[];
}): string {
  // A step container (a row that carries only a turn's tool steps) says nothing to a peer, so it
  // is not read out to them: fences hold what a member actually said.
  const fenced = input.unseen.flatMap((message) => {
    const body = roomMessageBody(message);
    return body === ""
      ? []
      : [fenceRoomMessage(speakerLabel(message, input.members), body)];
  });
  return [...(input.header !== undefined ? [input.header] : []), ...fenced].join("\n\n");
}
