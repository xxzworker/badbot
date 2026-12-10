import type { HistoryBefore } from "@pibot/protocol";
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Attachment,
  ChatMessage,
  CreateRoomRequest,
  RoomConfigView,
  RoomView,
  ServerEvent,
  ToolCallView,
  UpdateRoomRequest,
} from "@pibot/protocol";
import { fallbackReply, followUpKind, followUpOrigin, jobEndLines } from "../follow-up.js";
import { classifyReply } from "../policy/silence.js";
import {
  roomMessageToChat,
  type RoomRuntimeState,
  type RoomSpeakerState,
  type RoomsRepo,
} from "../store/rooms-repo.js";
import {
  MAX_ROOM_MEMBERS,
  MIN_ROOM_MEMBERS,
  RELAY_CAP_MULTIPLIER,
  RELAY_CAP_NOTICE,
  RELAY_LAST_TURN_NOTE,
  RESTART_INTERRUPTED_NOTE,
  ROOM_REPLY_NUDGE,
  RoomError,
} from "./errors.js";
import type { JobsRepo } from "../store/jobs-repo.js";
import { forgetStoppedRoomTurn, roomTurnFor } from "./turn-context.js";
import { roomArchiveDir, roomSessionsDir } from "./paths.js";
import { buildMemberPrompt, roomPromptAttachments, roomSystemSection, type RoomMemberRef } from "./prompt.js";
import { assertNever } from "../assert-never.js";
import { ASK_USER_TOOL_NAME } from "../tools/ask-user.js";
import { REQUEST_SECRET_TOOL_NAME } from "../tools/request-secret.js";
import { isMessageUserBubbleId } from "../tools/message-user.js";

export interface RoomBotLookup {
  get(id: string): { id: string; name: string; persona?: string } | undefined;
}

/** Narrow session face so tests can fake a member without standing up pi. */
export interface RoomMemberSession {
  readonly botId: string;
  /**
   * The shared session waits out a private run itself before this group turn starts.
   * `attachments` are the originals of the rows in `text`; the host prepares files and image blocks.
   * Rows that land while a turn runs are not pushed into it: they wait for the member's next turn.
   */
  prompt(text: string, options?: RoomPromptOptions): Promise<void>;
  /**
   * Stop this room's turn. The shared session may be running another room's turn (or the owner's
   * private one): that one must keep going, and a turn of this room that is still waiting for
   * its place must never reach the model.
   */
  abort(roomId: string): Promise<void>;
  subscribe(listener: (event: ServerEvent) => void): () => void;
  dispose(): Promise<void>;
}

export interface RoomPromptOptions {
  attachments?: Attachment[];
}

export interface RoomRuntimeOptions {
  repo: RoomsRepo;
  /** Shares the room database; lets completed results transfer atomically into its queue. */
  jobs?: JobsRepo;
  bots: RoomBotLookup;
  dataDir: string;
  broadcast: (event: ServerEvent) => void;
  createMemberSession: (roomId: string, botId: string) => Promise<RoomMemberSession>;
  /**
   * Changes when what a session is built from changes (persona, model, memory). A cached member
   * session built from an older value is rebuilt before its next turn; its transcript stays.
   */
  memberSignature?: (botId: string) => string;
  /**
   * True when member sessions are the bot's shared private session: reset/dispose must not
   * tear that session down.
   */
  retainMemberSessions?: boolean;
  now?: () => number;
  newId?: () => string;
}

export interface RoomSendInput {
  roomId: string;
  text: string;
  clientId?: string;
  attachments?: Attachment[];
}

export interface RoomHistoryResult {
  messages: ChatMessage[];
  tools: ToolCallView[];
  hasMore: boolean;
}

/** One member's running turn in a room. */
interface LiveTurn {
  session: RoomMemberSession | undefined;
  /** Separate from notes arriving mid-turn; persisted with the speaker until completion. */
  followUps: string[];
  /** Stopped by abort(): the turn posts nothing more and hands nothing on. */
  aborted: boolean;
  /** Last room row when the turn started; used to skip a double speech after crash. */
  speakAfter: { createdAt: number; id: string } | undefined;
  /** Last row the turn has read (its prompt or a steer); the member's cursor after the turn. */
  seenThrough: { createdAt: number; id: string } | undefined;
  /** Latest row from someone else the turn has read; what its `react` reacts to. */
  replyTo: string | undefined;
  /** Bubbles this turn put in the room: its replies plus its message_room posts (capped together). */
  posts: number;
}

interface LiveRoom {
  /** Running turns by member, oldest first. A member never runs two turns in one room. */
  speakers: Map<string, LiveTurn>;
  queue: string[];
  paused: boolean;
  relayUsed: number;
  round: number;
  draining: boolean;
  drainPromise: Promise<void> | undefined;
  /** Wakes a drain loop that is waiting on running turns: someone new was queued. */
  wake: (() => void) | undefined;
  /** Wakeup / job notes waiting for their member's next turn (not shown as user rows). */
  followUps: Map<string, string[]>;
}

/** A group turn posts at most this many assistant bubbles; the rest are logged and dropped. */
const MAX_ROOM_TURN_POSTS = 3;

interface TurnResult {
  aborted: boolean;
  /** Assistant messages of the turn that were shown (drafts flushed without a following tool). */
  posted: ChatMessage[];
  /** The turn ended on an explicit NO_REPLY. */
  silent: boolean;
  /** Some assistant text was dropped as scratch because a tool call followed it. */
  scratch: boolean;
  /** The turn put a question or secret card up for the owner; that card is its answer for now. */
  carded?: boolean;
}

/** Id of the newest owner or member message (system lines are nobody's to react to). */
function lastSpoken(messages: readonly ChatMessage[]): string | undefined {
  return messages.findLast((message) => message.role !== "system")?.id;
}

function stampRoom(event: ServerEvent, roomId: string): ServerEvent | undefined {
  switch (event.type) {
    case "message.start":
      if (event.message.role !== "assistant" && event.message.role !== "system") return undefined;
      if (isMessageUserBubbleId(event.message.id)) return undefined;
      return { type: "message.start", message: { ...event.message, roomId } };
    case "message.delta":
      return {
        type: "message.delta",
        botId: event.botId,
        roomId,
        messageId: event.messageId,
        textDelta: event.textDelta,
        ...(event.thinking ? { thinking: true } : {}),
      };
    case "message.end":
      if (event.message.role !== "assistant" && event.message.role !== "system") return undefined;
      if (isMessageUserBubbleId(event.message.id)) return undefined;
      return {
        type: "message.end",
        botId: event.botId,
        roomId,
        messageId: event.messageId,
        message: { ...event.message, roomId },
      };
    case "tool.update": {
      const tool: ToolCallView = { ...event.tool, roomId };
      // ask_user is answered on a private card; the room may see that the member asked,
      // never what the owner chose.
      if (tool.name === ASK_USER_TOOL_NAME) delete tool.output;
      return { type: "tool.update", tool };
    }
    case "turn.state":
      return { ...event, roomId };
    // The owner sees the same "retried on the fallback model" line in the room as in the 1:1 chat.
    case "model.fallback":
      return { ...event, roomId };
    case "bot.activity":
      if (event.activity === null) return undefined;
      return { type: "bot.activity", botId: event.botId, activity: { ...event.activity, roomId } };
    // A helper's live state belongs to the bot's own chat, like its jobs.
    case "subagent.activity":
    case "job.update":
    case "bot.update":
    case "bot.removed":
    case "chat.reset":
    case "silent.turn":
    case "approval.request":
    case "approval.resolved":
    case "ask.request":
    case "ask.resolved":
    case "secret.request":
    case "secret.resolved":
    case "browser.handover":
    case "browser.handover.resolved":
    case "plan.update":
    case "context.update":
    case "message.delivery":
    case "wakeup.update":
    case "context.compacted":
    case "room.update":
    case "room.removed":
    case "room.reset":
    case "message.reactions":
      return undefined;
    default:
      return assertNever(event);
  }
}

export function createRoomRuntime(options: RoomRuntimeOptions): RoomRuntime {
  return new RoomRuntime(options);
}

export class RoomRuntime {
  private readonly repo: RoomsRepo;
  private readonly jobs: JobsRepo | undefined;
  private readonly bots: RoomBotLookup;
  private readonly dataDir: string;
  private readonly broadcast: (event: ServerEvent) => void;
  private readonly createMemberSession: RoomRuntimeOptions["createMemberSession"];
  private readonly memberSignature: RoomRuntimeOptions["memberSignature"];
  private readonly retainMemberSessions: boolean;
  /** memberSignature() each cached session was built with */
  private readonly builtWith = new WeakMap<RoomMemberSession, string>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly live = new Map<string, LiveRoom>();
  private readonly sessions = new Map<string, RoomMemberSession>();
  /** Room header each member session last received; it is re-sent only when it changes. */
  private readonly sentHeaders = new WeakMap<RoomMemberSession, string>();
  /** The process is shutting down: no new turns, and a cut-off turn stays in the saved state. */
  private stopping = false;

  constructor(options: RoomRuntimeOptions) {
    this.repo = options.repo;
    this.jobs = options.jobs;
    this.bots = options.bots;
    this.dataDir = options.dataDir;
    this.broadcast = options.broadcast;
    this.createMemberSession = options.createMemberSession;
    this.memberSignature = options.memberSignature;
    this.retainMemberSessions = options.retainMemberSessions === true;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? ((): string => randomUUID());
  }

  listConfigs(): RoomConfigView[] {
    return this.repo.list();
  }

  listViews(): RoomView[] {
    return this.repo.list().map((room) => this.toView(room));
  }

  view(roomId: string): RoomView | undefined {
    const room = this.repo.get(roomId);
    return room === undefined ? undefined : this.toView(room);
  }

  /** The room message the member's running turn replies to, if it read one from someone else. */
  replyTarget(roomId: string, botId: string): string | undefined {
    const live = this.live.get(roomId);
    return live?.speakers.get(botId)?.replyTo;
  }

  history(roomId: string, query?: { before?: HistoryBefore; limit?: number }): RoomHistoryResult {
    this.requireRoom(roomId);
    const page = this.repo.history(roomId, query ?? {});
    const tools = this.repo.listTools(
      roomId,
      page.messages.map((message) => message.id),
    );
    return { messages: page.messages, tools, hasMore: page.hasMore };
  }

  create(input: CreateRoomRequest): RoomConfigView {
    if (this.repo.get(input.id) !== undefined) {
      throw new RoomError("conflict", `群聊 ${input.id} 已存在`);
    }
    const name = input.name.trim();
    if (name === "") {
      throw new RoomError("validation", "请填写名称", { name: "请填写名称" });
    }
    const memberIds = input.memberIds;
    const adminId = input.adminId;
    this.assertMembers(memberIds, adminId);
    const avatar = input.avatar === undefined ? null : input.avatar;
    const room = this.repo.create({
      id: input.id,
      name,
      avatar,
      memberIds,
      adminId,
      topic: input.topic ?? "",
      createdAt: this.now(),
      updatedAt: this.now(),
    });
    this.broadcast({ type: "room.update", room: this.toView(room) });
    return room;
  }

  update(id: string, patch: UpdateRoomRequest): RoomConfigView {
    const current = this.requireRoom(id);
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (name === "") {
      throw new RoomError("validation", "请填写名称", { name: "请填写名称" });
    }
    const memberIds = patch.memberIds ?? current.memberIds;
    const adminId = patch.adminId ?? current.adminId;
    this.assertMembers(memberIds, adminId);
    const updated = this.repo.update(id, {
      name,
      ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
      memberIds,
      adminId,
      ...(patch.topic !== undefined ? { topic: patch.topic } : {}),
      updatedAt: this.now(),
    });
    if (updated === undefined) {
      throw new RoomError("not_found", `未找到群聊：${id}`);
    }
    const removed = current.memberIds.filter((botId) => !memberIds.includes(botId));
    for (const botId of removed) {
      void this.disposeSession(id, botId);
      const live = this.live.get(id);
      live?.followUps.delete(botId);
    }
    const live = this.live.get(id);
    if (live !== undefined) {
      live.queue = live.queue.filter((botId) => memberIds.includes(botId));
      if ([...live.speakers.keys()].some((botId) => !memberIds.includes(botId))) {
        void this.abort(id);
      } else {
        this.persistLive(id);
      }
    }
    this.broadcast({ type: "room.update", room: this.toView(updated) });
    return updated;
  }

  async delete(id: string): Promise<void> {
    this.requireRoom(id);
    await this.abort(id);
    this.archiveRoom(id);
    await this.disposeRoomSessions(id);
    this.repo.delete(id);
    this.live.delete(id);
    this.broadcast({ type: "room.removed", roomId: id });
  }

  async reset(id: string): Promise<void> {
    this.requireRoom(id);
    await this.abort(id);
    this.archiveRoom(id);
    await this.disposeRoomSessions(id);
    this.repo.deleteMessages(id);
    this.repo.clearRoomCursors(id);
    const live = this.ensureLive(id);
    live.paused = false;
    live.relayUsed = 0;
    live.queue = [];
    live.speakers.clear();
    live.followUps.clear();
    this.persistLive(id);
    this.broadcast({ type: "room.reset", roomId: id });
    this.broadcastView(id);
  }

  /** Post the owner's message and wait for the whole round it starts. */
  async send(input: RoomSendInput): Promise<void> {
    await this.post(input);
    await this.drain(input.roomId);
  }

  /**
   * Post the owner's message and start its round; resolves once the message is in the room.
   * The request that sent it is answered here: a round can take minutes, and an answer that
   * waited for it arrived after every member was done (re-showing 正在输入) or timed out.
   */
  async post(input: RoomSendInput): Promise<void> {
    const config = this.requireRoom(input.roomId);
    // One member is a room with that one assistant; none at all has nobody to answer.
    if (config.memberIds.length === 0) {
      throw new RoomError("unusable", "该群聊没有成员，无法发言");
    }
    const live = this.ensureLive(input.roomId);
    const createdAt = this.stampFor(input.roomId);
    const row = this.repo.insertMessage({
      id: this.newId(),
      roomId: input.roomId,
      authorBotId: "",
      role: "user",
      text: input.text,
      ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
      ...(input.attachments !== undefined && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      createdAt,
    });
    const message = roomMessageToChat(row);
    this.broadcast({ type: "message.start", message });
    this.broadcast({
      type: "message.end",
      botId: "",
      roomId: input.roomId,
      messageId: message.id,
      message,
    });

    live.paused = false;
    live.relayUsed = 0;
    live.round += 1;
    // Every member hears it. One that is speaking now is queued behind its turn and reads the
    // message there: a message never cuts into a turn that is already running.
    this.wakeOthers(input.roomId, live, config, "");
    this.persistLive(input.roomId);
    this.emitReceived(input.roomId, live.queue, createdAt);
    this.broadcastView(input.roomId);
    this.drain(input.roomId).catch((error: unknown) => {
      console.warn({ roomId: input.roomId, err: error instanceof Error ? error.message : String(error) }, "room round failed");
    });
  }

  /**
   * Post a bot bubble into the room without starting a turn. Used by message_room, from the
   * owner's private chat, another room, or the bot's own turn here. Like any member's words it
   * wakes the others; this bot is never re-queued, so the shared session cannot deadlock on
   * itself. From the private chat it counts as the owner asking for it: the relay budget starts
   * over and a paused room wakes. Inside this room's own turn it is one of that turn's bubbles.
   */
  postFromBot(roomId: string, botId: string, text: string, attachments?: Attachment[]): void {
    const trimmed = text.trim();
    if (trimmed === "" && (attachments === undefined || attachments.length === 0)) {
      throw new RoomError("validation", "内容不能为空");
    }
    const config = this.requireRoom(roomId);
    if (!config.memberIds.includes(botId)) {
      throw new RoomError("validation", "你不是这个群的成员");
    }
    const live = this.ensureLive(roomId);
    const turnRoom = roomTurnFor(botId);
    const turn = turnRoom === roomId ? live.speakers.get(botId) : undefined;
    if (turn !== undefined && turn.posts >= MAX_ROOM_TURN_POSTS) {
      throw new RoomError("validation", "这一轮已经发了三条，剩下的留到下一轮再说");
    }
    const row = this.repo.insertMessage({
      id: this.newId(),
      roomId,
      authorBotId: botId,
      role: "assistant",
      text: trimmed,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      createdAt: this.stampFor(roomId),
    });
    const chat = roomMessageToChat(row);
    this.broadcast({ type: "message.start", message: chat });
    this.broadcast({ type: "message.end", botId, roomId, messageId: chat.id, message: chat });
    if (turn !== undefined) {
      turn.posts += 1;
    } else if (turnRoom === undefined) {
      live.paused = false;
      live.relayUsed = 0;
      live.round += 1;
    }
    this.wakeOthers(roomId, live, config, botId);
    this.persistLive(roomId);
    this.broadcastView(roomId);
    this.drain(roomId).catch((error: unknown) => {
      console.warn({ roomId, err: error instanceof Error ? error.message : String(error) }, "room round failed");
    });
  }

  /**
   * Hand a hidden note to one member's next turn without posting a row.
   *
   * By default the note is relay traffic between bots (an ask_bot answer, reminder or failure):
   * it spends one unit of the relay budget and never reopens a paused room, so two bots asking
   * each other cannot reset the cap on every round trip. A note held back by a paused room rides
   * along with the member's next turn once the owner writes again.
   *
   * `reopen` marks a job or wakeup result: a fresh trigger from outside the relay, like the owner
   * writing, so it reopens a paused room and clears the budget. Background work is then not stuck
   * behind the cap forever. Spending is the default because a caller that forgets the flag should
   * get a delay, not an unbounded loop.
   */
  async followUp(roomId: string, botId: string, text: string, options: { reopen?: boolean; completedJobId?: string } = {}): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const config = this.repo.get(roomId);
    if (config === undefined || !config.memberIds.includes(botId)) return;
    if (options.completedJobId !== undefined) {
      const job = this.jobs?.get(options.completedJobId);
      if (job === undefined) throw new Error("completed job not found");
      if (job.deliveredAt !== null) return;
    }
    const live = this.ensureLive(roomId);
    const previous = {
      notes: live.followUps.get(botId), queue: [...live.queue], paused: live.paused,
      relayUsed: live.relayUsed, round: live.round,
    };
    live.followUps.set(botId, [...(previous.notes ?? []), trimmed]);
    if (options.reopen === true) {
      if (live.paused) {
        live.paused = false;
        live.relayUsed = 0;
        live.round += 1;
      }
    } else if (!live.paused) {
      if (live.relayUsed >= RELAY_CAP_MULTIPLIER * config.memberIds.length) this.pauseRoom(roomId);
      else live.relayUsed += 1;
    }
    // A speaking member picks the note up after this turn (speak() re-queues it).
    if (!live.paused && !live.speakers.has(botId) && !live.queue.includes(botId)) {
      live.queue.push(botId);
    }
    try {
      this.persistLive(roomId, options.completedJobId);
    } catch (error) {
      if (previous.notes === undefined) live.followUps.delete(botId);
      else live.followUps.set(botId, previous.notes);
      live.queue = previous.queue;
      live.paused = previous.paused;
      live.relayUsed = previous.relayUsed;
      live.round = previous.round;
      throw error;
    }
    // The result is accepted once (deliveredAt), so its line is posted once, now: a member still
    // busy with another turn reads the note later, and its reply may not name the job at all.
    for (const line of jobEndLines(trimmed)) this.postLaneLine(roomId, botId, line, "job");
    this.broadcastView(roomId);
    await this.drain(roomId);
  }

  async abort(roomId: string): Promise<void> {
    const live = this.live.get(roomId);
    if (live === undefined) {
      this.requireRoom(roomId);
      return;
    }
    live.queue = [];
    live.round += 1;
    const turns = [...live.speakers.values()];
    live.speakers.clear();
    for (const turn of turns) turn.aborted = true;
    await Promise.all(turns.map((turn) => turn.session?.abort(roomId)));
    this.persistLive(roomId);
    this.broadcastView(roomId);
  }

  assertBotDeletable(botId: string): void {
    const owned = this.repo.listByAdmin(botId);
    const first = owned[0];
    if (first !== undefined) {
      throw new RoomError("conflict", `该机器人是群聊「${first.name}」的管理员，无法删除`);
    }
  }

  async removeBot(botId: string): Promise<void> {
    for (const room of this.repo.listContaining(botId)) {
      const memberIds = room.memberIds.filter((id) => id !== botId);
      this.repo.update(room.id, { memberIds, updatedAt: this.now() });
      const live = this.live.get(room.id);
      if (live !== undefined) {
        live.queue = live.queue.filter((id) => id !== botId);
        live.followUps.delete(botId);
        if (live.speakers.has(botId)) {
          await this.abort(room.id);
        } else {
          this.persistLive(room.id);
        }
      }
      await this.disposeSession(room.id, botId);
      const updated = this.repo.get(room.id);
      if (updated !== undefined) {
        this.broadcast({ type: "room.update", room: this.toView(updated) });
      }
    }
  }

  /**
   * Call before the member sessions are torn down. A turn cut off by the shutdown must not post
   * an error row, be asked for its answer, or hand on; it also keeps its place in the saved
   * state, so restore() resumes it after the restart.
   */
  stop(): void {
    this.stopping = true;
  }

  async dispose(): Promise<void> {
    const keys = [...this.sessions.keys()];
    for (const key of keys) {
      const session = this.sessions.get(key);
      this.sessions.delete(key);
      if (!this.retainMemberSessions) await session?.dispose();
    }
  }

  /** Reload queue/speaker from SQLite and resume the rounds a restart left half done. */
  async restore(): Promise<void> {
    for (const saved of this.repo.listRuntimeStates()) {
      if (this.repo.get(saved.roomId) === undefined) {
        this.repo.deleteRuntimeState(saved.roomId);
        continue;
      }
      const live = this.ensureLive(saved.roomId);
      live.queue = [...saved.queue];
      live.paused = saved.paused;
      live.relayUsed = saved.relayUsed;
      live.round = saved.round;
      live.followUps = new Map(
        Object.entries(saved.followUps).map(([botId, notes]) => [botId, [...notes]]),
      );
      live.speakers.clear();
      for (const speaker of saved.speakers) {
        this.recoverSpeaker(saved.roomId, live, speaker);
      }
      // A note that reached a member mid-turn waits for speak()'s finally to queue it; a restart
      // skips that, and the note (a job result, a wakeup) would sit there with nobody to read it.
      if (!live.paused) {
        for (const [botId, notes] of live.followUps) {
          if (notes.length > 0 && !live.queue.includes(botId)) live.queue.push(botId);
        }
      }
      this.persistLive(saved.roomId);
      this.broadcastView(saved.roomId);
    }
    // The resumed rounds run in the background: a reply can take minutes, and startup must not
    // keep pibot offline for it. waitForRounds() is how a test or a shutdown waits them out.
    for (const [roomId, live] of this.live) {
      if (live.paused || live.queue.length === 0) continue;
      this.drain(roomId).catch((error: unknown) => {
        console.warn(
          { roomId, err: error instanceof Error ? error.message : String(error) },
          "room round failed after restart",
        );
      });
    }
  }

  /** Wait until the rounds running now are done (a restart resumes them without restore awaiting). */
  async waitForRounds(): Promise<void> {
    for (;;) {
      const pending = [...this.live.values()].flatMap((live) =>
        live.drainPromise === undefined ? [] : [live.drainPromise],
      );
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  private requireRoom(roomId: string): RoomConfigView {
    const room = this.repo.get(roomId);
    if (room === undefined) {
      throw new RoomError("not_found", `未找到群聊：${roomId}`);
    }
    return room;
  }

  private assertMembers(memberIds: string[], adminId: string): void {
    if (memberIds.length < MIN_ROOM_MEMBERS || memberIds.length > MAX_ROOM_MEMBERS) {
      throw new RoomError("validation", `群聊成员需为 ${String(MIN_ROOM_MEMBERS)} 到 ${String(MAX_ROOM_MEMBERS)} 个`, {
        memberIds: `群聊成员需为 ${String(MIN_ROOM_MEMBERS)} 到 ${String(MAX_ROOM_MEMBERS)} 个`,
      });
    }
    if (new Set(memberIds).size !== memberIds.length) {
      throw new RoomError("validation", "成员不能重复", { memberIds: "成员不能重复" });
    }
    if (!memberIds.includes(adminId)) {
      throw new RoomError("validation", "管理员必须是群成员", { adminId: "管理员必须是群成员" });
    }
    for (const id of memberIds) {
      if (this.bots.get(id) === undefined) {
        throw new RoomError("validation", `未找到机器人：${id}`, { memberIds: `未找到机器人：${id}` });
      }
    }
  }

  private memberRecords(config: RoomConfigView): (RoomMemberRef & { persona?: string })[] {
    return config.memberIds.map((id) => {
      const bot = this.bots.get(id);
      return { id, name: bot?.name ?? id, ...(bot?.persona !== undefined ? { persona: bot.persona } : {}) };
    });
  }

  private ensureLive(roomId: string): LiveRoom {
    const existing = this.live.get(roomId);
    if (existing !== undefined) return existing;
    const created: LiveRoom = {
      speakers: new Map<string, LiveTurn>(),
      queue: [],
      paused: false,
      relayUsed: 0,
      round: 0,
      draining: false,
      drainPromise: undefined,
      wake: undefined,
      followUps: new Map<string, string[]>(),
    };
    this.live.set(roomId, created);
    return created;
  }

  /**
   * Stamp of the next room row: the clock, but strictly after the row before it. A burst (three
   * bubbles of one turn, a message landing mid-turn) shares a millisecond, and two rows with the
   * same stamp leave the browser — which orders by `createdAt` alone — free to show them in any
   * order, and let the history pager cut through the middle of that group.
   */
  private stampFor(roomId: string): number {
    const now = this.now();
    const last = this.repo.lastMessageAt(roomId);
    return last === undefined || now > last ? now : last + 1;
  }

  private persistLive(roomId: string, completedJobId?: string): void {
    const live = this.live.get(roomId);
    if (live === undefined) {
      this.repo.deleteRuntimeState(roomId);
      return;
    }
    const followUps: Record<string, string[]> = {};
    for (const [botId, notes] of live.followUps) {
      if (notes.length > 0) followUps[botId] = [...notes];
    }
    const idle =
      live.speakers.size === 0 &&
      live.queue.length === 0 &&
      !live.paused &&
      Object.keys(followUps).length === 0;
    if (idle) {
      this.repo.deleteRuntimeState(roomId);
      return;
    }
    const state: RoomRuntimeState = {
      speakers: [...live.speakers].map(([botId, turn]) => ({
        botId,
        ...(turn.speakAfter !== undefined ? { speakAfter: turn.speakAfter } : {}),
        ...(turn.followUps.length > 0 ? { followUps: turn.followUps } : {}),
      })),
      queue: [...live.queue],
      paused: live.paused,
      relayUsed: live.relayUsed,
      round: live.round,
      followUps,
    };
    if (completedJobId === undefined) this.repo.setRuntimeState(roomId, state);
    else {
      if (this.jobs === undefined) throw new Error("job result store unavailable");
      this.jobs.acceptResult(completedJobId, () => this.repo.setRuntimeState(roomId, state), this.now());
    }
  }

  private recoverSpeaker(roomId: string, live: LiveRoom, saved: RoomSpeakerState): void {
    const speaker = saved.botId;
    const config = this.repo.get(roomId);
    if (config === undefined || !config.memberIds.includes(speaker)) return;
    const after = this.repo.listMessagesSince(roomId, saved.speakAfter);
    // The old process cannot finish its tool calls. Keep their rows, but settle the spinners;
    // owner cards survive restart and remain answerable through their own persisted gates.
    for (const tool of this.repo.listTools(roomId, after.map((row) => row.id))) {
      if (tool.status !== "running" || tool.name === ASK_USER_TOOL_NAME || tool.name === REQUEST_SECRET_TOOL_NAME) continue;
      const cancelled: ToolCallView = { ...tool, status: "cancelled", endedAt: this.now() };
      this.repo.upsertTool(roomId, cancelled);
      this.broadcast({ type: "tool.update", tool: cancelled });
    }
    // A row without text is the empty row a turn's tool steps hang under, not something the
    // member said: a turn that died inside a tool still owes the room its answer. An image the
    // turn produced is content, so an attachment-only row counts as spoken.
    const posted = after.filter(
      (row) =>
        row.authorBotId === speaker &&
        row.role === "assistant" &&
        (row.text.trim() !== "" || (row.attachments?.length ?? 0) > 0),
    );
    // A never-silent fallback is a system row attributed to this member. It also settles the
    // note, but unlike an assistant reply it must not start another relay round. A job's end
    // line is posted when the result arrives, not by the turn, so only the fallback text counts.
    const fallback = fallbackReply((saved.followUps ?? []).join("\n\n"));
    const fallbackPosted = fallback !== undefined && after.some(
      (row) => row.authorBotId === speaker && row.role === "system" && row.text === fallback,
    );
    if (posted.length > 0 || fallbackPosted) {
      if (saved.speakAfter !== undefined) {
        this.repo.setCursor(roomId, speaker, saved.speakAfter);
      }
      if (posted.length > 0) this.wakeOthers(roomId, live, config, speaker);
      return;
    }
    // The turn is resumed from its tool steps: tell it where it stopped, so the answer comes
    // without running the side effects a second time.
    const notes = [...(saved.followUps ?? []), ...(live.followUps.get(speaker) ?? [])];
    notes.push(RESTART_INTERRUPTED_NOTE);
    live.followUps.set(speaker, notes);
    if (!live.queue.includes(speaker)) {
      live.queue.unshift(speaker);
    }
  }

  private toView(config: RoomConfigView): RoomView {
    const live = this.live.get(config.id);
    const lastMessageAt = this.repo.lastMessageAt(config.id);
    const view: RoomView = {
      id: config.id,
      name: config.name,
      avatar: config.avatar,
      memberIds: [...config.memberIds],
      adminId: config.adminId,
      speakingBotIds: live !== undefined ? [...live.speakers.keys()] : [],
      queue: live !== undefined ? [...live.queue] : [],
      paused: live?.paused ?? false,
    };
    if (lastMessageAt !== undefined) view.lastMessageAt = lastMessageAt;
    return view;
  }

  private broadcastView(roomId: string): void {
    const room = this.repo.get(roomId);
    if (room === undefined) return;
    this.broadcast({ type: "room.update", room: this.toView(room) });
  }

  private emitReceived(roomId: string, botIds: readonly string[], since: number): void {
    for (const botId of botIds) {
      this.broadcast({
        type: "bot.activity",
        botId,
        activity: { kind: "received", label: "已收到", roomId, since },
      });
    }
  }

  private async drain(roomId: string): Promise<void> {
    const live = this.ensureLive(roomId);
    if (live.draining && live.drainPromise !== undefined) {
      // The loop may be waiting on a long turn; whoever was just queued should not wait with it.
      live.wake?.();
      await live.drainPromise;
      if (
        live.queue.length > 0 &&
        !live.paused &&
        live.speakers.size === 0 &&
        !live.draining
      ) {
        await this.drain(roomId);
      }
      return;
    }
    live.draining = true;
    const work = this.drainLoop(roomId);
    live.drainPromise = work;
    try {
      await work;
    } finally {
      live.draining = false;
      live.drainPromise = undefined;
    }
  }

  /**
   * Start queued turns until nobody is left. Everyone queued starts at once: a member never waits
   * for another's work, and never runs two turns in one room (takeNext skips the ones speaking).
   * Runaway chat is bounded by the relay budget (wakeOthers), not by taking turns.
   */
  private async drainLoop(roomId: string): Promise<void> {
    const live = this.ensureLive(roomId);
    const running = new Set<Promise<void>>();
    for (;;) {
      const config = this.repo.get(roomId);
      if (config === undefined) break;
      if (this.stopping) return;
      // With one wake left in the budget, whoever speaks is asked to wrap up.
      const wrapUp = live.relayUsed >= RELAY_CAP_MULTIPLIER * config.memberIds.length - 1;
      while (!live.paused) {
        const next = this.takeNext(live);
        if (next === undefined) break;
        const turn = this.speak(roomId, next, wrapUp);
        running.add(turn);
        turn.then(
          () => running.delete(turn),
          (error: unknown) => {
            running.delete(turn);
            console.warn({ roomId, botId: next, err: error instanceof Error ? error.message : String(error) }, "room turn failed");
          },
        );
      }
      if (running.size === 0) return;
      await new Promise<void>((resolve) => {
        live.wake = resolve;
        for (const turn of running) turn.then(resolve, resolve);
      });
      live.wake = undefined;
    }
    await Promise.all(running);
  }

  /** The first queued member that is not already speaking here. */
  private takeNext(live: LiveRoom): string | undefined {
    const index = live.queue.findIndex((botId) => !live.speakers.has(botId));
    return index === -1 ? undefined : live.queue.splice(index, 1)[0];
  }

  /**
   * New words reached the room: every member but the author hears them, whatever they say. A
   * member that is speaking now is queued too and reads them in its next turn. The owner's own
   * message (author "") is free; every member post that wakes others spends the relay budget, and
   * once it is gone the room pauses until the owner writes again.
   */
  private wakeOthers(roomId: string, live: LiveRoom, config: RoomConfigView, authorId: string): void {
    if (this.stopping || live.paused) return;
    const others = config.memberIds.filter((id) => id !== authorId);
    if (others.length === 0) return;
    if (authorId !== "") {
      if (live.relayUsed >= RELAY_CAP_MULTIPLIER * config.memberIds.length) {
        this.pauseRoom(roomId);
        return;
      }
      live.relayUsed += 1;
    }
    for (const id of others) {
      if (!live.queue.includes(id)) live.queue.push(id);
    }
  }

  private pauseRoom(roomId: string): void {
    const live = this.ensureLive(roomId);
    live.paused = true;
    live.queue = [];
    const row = this.repo.insertMessage({
      id: this.newId(),
      roomId,
      authorBotId: "",
      role: "system",
      text: RELAY_CAP_NOTICE,
      createdAt: this.stampFor(roomId),
    });
    const message = roomMessageToChat(row);
    this.broadcast({ type: "message.start", message });
    this.broadcast({ type: "message.end", botId: "", roomId, messageId: message.id, message });
    this.persistLive(roomId);
    this.broadcastView(roomId);
  }

  private async speak(roomId: string, botId: string, lastRelay = false): Promise<void> {
    const live = this.ensureLive(roomId);
    const lastRow = this.repo.listMessagesSince(roomId).at(-1);
    const turn: LiveTurn = {
      session: undefined,
      followUps: [],
      aborted: false,
      speakAfter: lastRow === undefined ? undefined : { createdAt: lastRow.createdAt, id: lastRow.id },
      seenThrough: undefined,
      replyTo: undefined,
      posts: 0,
    };
    live.speakers.set(botId, turn);
    this.persistLive(roomId);
    this.broadcastView(roomId);
    const config = this.repo.get(roomId);
    if (config === undefined) {
      live.speakers.delete(botId);
      this.persistLive(roomId);
      return;
    }
    let failed = false;
    try {
      const session = await this.sessionFor(roomId, botId);
      if (turn.aborted) return;
      turn.session = session;
      const members = this.memberRecords(config);
      const self = members.find((member) => member.id === botId);
      // Notes that arrived before this turn (wakeups, job results) ride with the prompt.
      const notes = live.followUps.get(botId) ?? [];
      turn.followUps = notes;
      live.followUps.delete(botId);
      this.persistLive(roomId);
      // Snapshot before the turn: rows posted while the member is thinking must
      // stay unseen, otherwise they are silently skipped (the old bug).
      const cursor = this.repo.getCursor(roomId, botId);
      const newRows = this.repo.listMessagesSince(roomId, cursor);
      const unseenRows = newRows.filter((row) => row.authorBotId !== botId).map(roomMessageToChat);
      const lastNew = newRows.at(-1);
      turn.seenThrough = lastNew === undefined ? cursor : { createdAt: lastNew.createdAt, id: lastNew.id };
      turn.replyTo = lastSpoken(unseenRows);
      const header = roomSystemSection({
        roomName: config.name,
        roomId,
        topic: config.topic,
        members,
        selfId: botId,
        selfName: self?.name ?? botId,
        adminId: config.adminId,
      });
      const base = buildMemberPrompt({
        ...(this.sentHeaders.get(session) !== header ? { header } : {}),
        members,
        unseen: unseenRows,
      });
      // Only rows new to this member bring their images, newest first if there are many.
      const attachments = roomPromptAttachments(unseenRows);
      const promptOptions = attachments.length > 0 ? { attachments } : undefined;
      const noteText = [...(notes ?? []), ...(lastRelay ? [RELAY_LAST_TURN_NOTE] : [])].join("\n\n");
      const prompt = noteText === "" ? base : base === "" ? noteText : `${base}\n\n${noteText}`;
      // Woken, but everything new was already read (a turn it ran in between took it): no call.
      if (unseenRows.length === 0 && noteText === "") return;
      const origin = followUpOrigin(followUpKind(noteText));
      // An earlier stop is spent now: it belongs to the turn that ended, not to this one.
      forgetStoppedRoomTurn(botId, roomId);
      let result = await this.runTurn(turn, session, roomId, botId, prompt, origin, promptOptions);
      this.sentHeaders.set(session, header);
      if (turn.aborted || result.aborted || this.stopping) return;
      if (result.posted.length === 0 && turn.posts === 0 && result.scratch && !result.silent && result.carded !== true) {
        // Text written next to a tool call is scratch; a turn that ends right after its tools
        // would leave the room silent while the member looked busy. Ask once for the answer.
        // A turn that already spoke through message_room has not been silent.
        console.info({ roomId, botId }, "room turn ended after tools without a reply; nudging");
        result = await this.runTurn(turn, session, roomId, botId, ROOM_REPLY_NUDGE, origin);
        if (turn.aborted || result.aborted) return;
      }
      if (result.posted.length === 0) {
        console.info({ roomId, botId, silent: result.silent }, "room turn posted nothing");
      }
      if (turn.seenThrough !== undefined) {
        this.repo.setCursor(roomId, botId, turn.seenThrough);
      }
      if (result.posted.length > 0) {
        this.wakeOthers(roomId, live, config, botId);
      } else if (turn.posts === 0) {
        const fallback = fallbackReply((notes ?? []).join("\n\n"));
        if (fallback !== undefined) this.postLaneLine(roomId, botId, fallback, origin ?? "job");
      }
    } catch (error) {
      failed = true;
      if (turn.aborted || this.stopping) return;
      const text = error instanceof Error ? error.message : String(error);
      const row = this.repo.insertMessage({
        id: this.newId(),
        roomId,
        authorBotId: "",
        role: "system",
        text: `出错了：${text}`,
        createdAt: this.stampFor(roomId),
      });
      const message = roomMessageToChat(row);
      this.broadcast({ type: "message.start", message });
      this.broadcast({ type: "message.end", botId: "", roomId, messageId: message.id, message });
    } finally {
      // A shutdown leaves the speaker in the saved state: restore() resumes the cut-off turn.
      if (!this.stopping) {
        // A failed prompt still owes its notes. Keep them for recovery/a later trigger, without
        // immediately looping on the same failure. An explicit owner stop cancels this turn.
        if (failed && !turn.aborted && turn.posts === 0 && turn.followUps.length > 0) {
          live.followUps.set(botId, [...turn.followUps, ...(live.followUps.get(botId) ?? [])]);
        }
        // abort() may have cleared this turn already and a new one for the member started since.
        if (live.speakers.get(botId) === turn) live.speakers.delete(botId);
        // A wakeup/job note that landed while this member was thinking gets its own turn.
        const remaining = live.followUps.get(botId);
        if (!failed && !turn.aborted && !live.paused && (remaining?.length ?? 0) > 0 && !live.queue.includes(botId)) {
          live.queue.unshift(botId);
        }
        this.persistLive(roomId);
        this.broadcastView(roomId);
      }
    }
  }

  private flushAssistant(roomId: string, botId: string, chat: ChatMessage): void {
    this.broadcast({ type: "message.start", message: chat });
    this.broadcast({ type: "message.end", botId, roomId, messageId: chat.id, message: chat });
  }

  /**
   * Same rule as a private chat: a scheduler template is a system line, not the bot speaking on
   * its own behalf. It stays under the member, so the member's own next turn does not read it.
   */
  private postLaneLine(roomId: string, botId: string, text: string, origin: "job" | "wakeup"): void {
    const row = this.repo.insertMessage({
      id: this.newId(),
      roomId,
      authorBotId: botId,
      role: "system",
      text,
      createdAt: this.stampFor(roomId),
    });
    const chat = roomMessageToChat(row);
    chat.origin = origin;
    this.flushAssistant(roomId, botId, chat);
  }

  /** Persist and broadcast a member-session system notice (e.g. the loop guard). */
  private postMemberNotice(roomId: string, message: ChatMessage): ChatMessage {
    const row = this.repo.insertMessage({
      id: message.id,
      roomId,
      authorBotId: "",
      role: "system",
      text: message.text,
      // The room clock, like every other room row: the session's stamp can be older than rows
      // already posted here, and the transcript would show the notice above them.
      createdAt: this.stampFor(roomId),
    });
    const chat = roomMessageToChat(row);
    this.broadcast({ type: "message.start", message: chat });
    return chat;
  }

  private async runTurn(
    turn: LiveTurn,
    session: RoomMemberSession,
    roomId: string,
    botId: string,
    prompt: string,
    origin: ChatMessage["origin"],
    promptOptions?: RoomPromptOptions,
  ): Promise<TurnResult> {
    // Assistant text is a draft until the next message starts or the turn ends. A following
    // tool.update for that id means it was scratch (thinking with tools) and is dropped;
    // @mentions in dropped drafts do not wake anyone.
    const posted: ChatMessage[] = [];
    const discardedIds = new Set<string>();
    let carded = false;
    // Tool results carry their attachments on a later message.end of the same assistant message
    // (see events.ts). A draft dropped as scratch still yields an attachment-only bubble, so an
    // image produced in a room turn reaches the room.
    const attachmentsByMessage = new Map<string, Attachment[]>();
    // The empty row a turn's tool steps hang under, per assistant message. A tool call runs
    // after the text that asked for it, and that text is a draft the room never says, so the
    // steps need a row of their own to stay where they ran instead of piling up under the
    // turn's last bubble. Broadcast when the call starts: a long step must be visible live.
    const stepRows = new Map<string, ChatMessage>();
    const notices = new Map<string, ChatMessage>();
    // Draft ids the owner's screen already shows streaming; a draft that is dropped afterwards
    // needs a final frame that takes its text back.
    const streamedIds = new Set<string>();
    let draft: { id: string; text: string } | undefined;
    let silent = false;
    /** Say once and for all that this draft was never spoken in the room. */
    const clearStreamed = (id: string): void => {
      if (!streamedIds.has(id)) return;
      streamedIds.delete(id);
      this.broadcast({
        type: "message.end",
        botId,
        roomId,
        messageId: id,
        message: { id, botId, roomId, role: "assistant", text: "", createdAt: this.now() },
      });
    };
    const openStepRow = (id: string): void => {
      if (stepRows.has(id)) return;
      const row = this.repo.insertMessage({
        id,
        roomId,
        authorBotId: botId,
        role: "assistant",
        text: "",
        createdAt: this.stampFor(roomId),
      });
      const chat = roomMessageToChat(row);
      stepRows.set(id, chat);
      this.flushAssistant(roomId, botId, chat);
    };
    const flushDraft = (): void => {
      const current = draft;
      draft = undefined;
      if (current === undefined) return;
      const attachments = attachmentsByMessage.get(current.id);
      const hasAttachments = attachments !== undefined && attachments.length > 0;
      const scratch = discardedIds.has(current.id);
      if (posted.some((message) => message.id === current.id)) return;
      if (scratch) {
        // The tool call that followed this text opened its step row already; an image the tool
        // produced still needs to reach the room on that same row.
        const step = stepRows.get(current.id);
        if (step === undefined || attachments === undefined || !hasAttachments) return;
        this.repo.setMessageAttachments(roomId, current.id, attachments);
        const chat: ChatMessage = { ...step, attachments };
        this.broadcast({ type: "message.end", botId, roomId, messageId: current.id, message: chat });
        // The image is content the room shows, so the turn is not silent after its tools.
        posted.push(chat);
        return;
      }
      const text = current.text.trim();
      if (!hasAttachments) {
        const verdict = classifyReply(text, "interactive");
        silent = verdict === "silent";
        if (verdict !== "deliver") {
          clearStreamed(current.id);
          return;
        }
      }
      silent = false;
      if (turn.posts >= MAX_ROOM_TURN_POSTS) {
        console.info({ roomId, botId, messageId: current.id }, "room turn dropped extra assistant message");
        clearStreamed(current.id);
        return;
      }
      const row = this.repo.insertMessage({
        id: current.id,
        roomId,
        authorBotId: botId,
        role: "assistant",
        text,
        ...(hasAttachments ? { attachments } : {}),
        createdAt: this.stampFor(roomId),
      });
      const chat = roomMessageToChat(row);
      if (origin !== undefined) chat.origin = origin;
      this.flushAssistant(roomId, botId, chat);
      posted.push(chat);
      turn.posts += 1;
    };
    const unsubscribe = session.subscribe((event) => {
      const stamped = stampRoom(event, roomId);
      if (stamped === undefined) return;
      // Cancellation may still flush terminal tool updates and the idle state. Other late
      // output must not create new bubbles or tool rows after the owner stopped the room.
      if (turn.aborted && stamped.type !== "turn.state" && !(
        stamped.type === "tool.update" && stepRows.has(stamped.tool.messageId) && stamped.tool.status !== "running"
      )) return;
      if (stamped.type === "bot.activity" || stamped.type === "turn.state" || stamped.type === "model.fallback") {
        this.broadcast(stamped);
        return;
      }
      if (stamped.type === "message.delta") {
        // The member's bubble streams here like a private chat's. The draft may still be dropped
        // (see clearStreamed); whatever the turn settles on is what the room keeps.
        streamedIds.add(stamped.messageId);
        this.broadcast(stamped);
        return;
      }
      if (stamped.type === "tool.update") {
        if (stamped.tool.name === ASK_USER_TOOL_NAME || stamped.tool.name === REQUEST_SECRET_TOOL_NAME) carded = true;
        discardedIds.add(stamped.tool.messageId);
        openStepRow(stamped.tool.messageId);
        this.repo.upsertTool(roomId, stamped.tool);
        this.broadcast(stamped);
        return;
      }
      if (stamped.type === "message.start" && stamped.message.role === "system") {
        notices.set(stamped.message.id, this.postMemberNotice(roomId, stamped.message));
        return;
      }
      if (stamped.type === "message.start" && stamped.message.role === "assistant") {
        flushDraft();
        return;
      }
      if (stamped.type === "message.end" && stamped.message.role === "system") {
        const message = notices.get(stamped.message.id) ?? this.postMemberNotice(roomId, stamped.message);
        this.broadcast({ ...stamped, message });
        return;
      }
      if (stamped.type !== "message.end" || stamped.message.role !== "assistant") return;
      if (turn.aborted) return;
      if (posted.some((message) => message.id === stamped.message.id)) return;
      const attachments = stamped.message.attachments;
      if (attachments !== undefined && attachments.length > 0) {
        attachmentsByMessage.set(stamped.message.id, attachments);
      }
      if (discardedIds.has(stamped.message.id)) {
        // Scratch text is dropped, but a tool-produced image still needs a home.
        if (attachments !== undefined && attachments.length > 0) {
          draft = { id: stamped.message.id, text: "" };
        }
        return;
      }
      draft = { id: stamped.message.id, text: stamped.message.text };
    });
    try {
      await session.prompt(prompt, promptOptions);
      if (!turn.aborted) flushDraft();
      return { aborted: turn.aborted, posted, silent, scratch: discardedIds.size > 0, carded };
    } catch (error) {
      // A stop is not a failure; a model/tool error must reach speak() so the
      // room transcript ends with a visible "出错了" row instead of silence.
      if (turn.aborted) {
        return { aborted: true, posted, silent, scratch: discardedIds.size > 0 };
      }
      flushDraft();
      throw error;
    } finally {
      unsubscribe();
      if (turn.aborted) {
        for (const id of streamedIds) {
          if (!posted.some((message) => message.id === id) && !stepRows.has(id)) clearStreamed(id);
        }
      }
    }
  }

  private async sessionFor(roomId: string, botId: string): Promise<RoomMemberSession> {
    const key = `${roomId}:${botId}`;
    const signature = this.memberSignature?.(botId);
    const existing = this.sessions.get(key);
    if (existing !== undefined) {
      if (signature === undefined || this.builtWith.get(existing) === signature) return existing;
      // Rebuilt from the same transcript file with the new persona/model/memory; cursors stay.
      this.sessions.delete(key);
      await existing.dispose();
    }
    const created = await this.createMemberSession(roomId, botId);
    if (signature !== undefined) this.builtWith.set(created, signature);
    this.sessions.set(key, created);
    return created;
  }

  private async disposeSession(roomId: string, botId: string): Promise<void> {
    const key = `${roomId}:${botId}`;
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    // The member is leaving the room, so its room cursor goes with it.
    this.repo.clearCursor(roomId, botId);
    if (!this.retainMemberSessions) await session?.dispose();
  }

  private async disposeRoomSessions(roomId: string): Promise<void> {
    const prefix = `${roomId}:`;
    const keys = [...this.sessions.keys()].filter((key) => key.startsWith(prefix));
    for (const key of keys) {
      const session = this.sessions.get(key);
      this.sessions.delete(key);
      if (!this.retainMemberSessions) await session?.dispose();
    }
  }

  private archiveRoom(roomId: string): void {
    const messages = this.repo.listMessagesSince(roomId).map(roomMessageToChat);
    const dest = roomArchiveDir(this.dataDir, roomId, this.now());
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "transcript.json"), `${JSON.stringify(messages, null, 2)}\n`);
    const sessions = roomSessionsDir(this.dataDir, roomId);
    if (!existsSync(sessions)) return;
    for (const file of readdirSync(sessions)) {
      if (!file.endsWith(".jsonl")) continue;
      renameSync(join(sessions, file), join(dest, file));
    }
  }
}
