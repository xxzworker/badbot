import type { ServerEvent } from "@pibot/protocol";
import type { ChatAction, ChatState, LocalAction } from "../types.js";
import {
  canLoadEarlier,
  conversationKey,
  conversationPreview,
  earlierHistoryBefore,
  getConversation,
  initialConversationState,
  samePreview,
  reduceChatReset,
  reduceEarlierHistory,
  reduceSelectBot,
  reduceSetConnectionStatus,
  reduceSetDraft,
  reduceSetLightbox,
  reduceSetPreviews,
  reduceToggleSidebar,
} from "./reducers/conversation.js";
import {
  reduceAppendNotice,
  reduceAppendUserMessage,
  reduceMessageDelta,
  reduceMessageDelivery,
  reduceMessageEnd,
  reduceMessageReactions,
  reduceMessageStart,
  reduceSetHistory,
  reduceToolUpdate,
  reduceUpdateMessageDelivery,
} from "./reducers/messages.js";
import {
  reduceApprovalRequest,
  reduceApprovalResolved,
  reduceAskRequest,
  reduceAskResolved,
  reduceDismissApproval,
  reduceSecretRequest,
  reduceHandover,
  reduceHandoverResolved,
  reduceSubagentActivity,
  reduceSecretResolved,
} from "./reducers/cards.js";
import {
  reduceBotActivity,
  reduceBotRemoved,
  reduceBotUpdate,
  reducePresenceExpire,
  reducePresenceReceived,
  reduceSetBots,
  reduceTurnState,
} from "./reducers/presence.js";
import {
  reduceContextCompacted,
  reduceContextUpdate,
  reduceJobUpdate,
  reduceModelFallback,
  reducePlanUpdate,
  reduceSetJobs,
  reduceSetPlan,
  reduceSetCompactPending,
  reduceSetWakeups,
  reduceSilentTurn,
  reduceToggleSilentHistory,
  reduceWakeupUpdate,
} from "./reducers/plan.js";
import {
  reduceAppendRoomUserMessage,
  reduceRoomRemoved,
  reduceRoomReset,
  reduceRoomUpdate,
  reduceSelectRoom,
  reduceSetRoomDraft,
  reduceSetRoomHistory,
  reduceSetRooms,
} from "./reducers/rooms.js";

export {
  canLoadEarlier,
  conversationKey,
  conversationPreview,
  earlierHistoryBefore,
  getConversation,
  initialConversationState,
  samePreview,
};

export const initialChatState: ChatState = {
  bots: [],
  bootstrapped: false,
  activeBotId: null,
  rooms: [],
  activeRoomId: null,
  conversations: {},
  presence: {},
  jobs: {},
  approvals: {},
  asks: {},
  secretRequests: {},
  handovers: {},
  subagents: {},
  silentTurns: {},
  connection: "connecting",
  lightboxUrl: null,
  lightboxUrls: undefined,
  sidebarOpen: false,
  showSilentHistory: {},
  compactPending: {},
  plans: {},
  wakeups: {},
  previews: {},
};

export function serverEventReducer(state: ChatState, action: ServerEvent): ChatState {
  switch (action.type) {
    case "turn.state": return reduceTurnState(state, action);
    case "message.start": return reduceMessageStart(state, action);
    case "message.delta": return reduceMessageDelta(state, action);
    case "message.end": return reduceMessageEnd(state, action);
    case "tool.update": return reduceToolUpdate(state, action);
    case "job.update": return reduceJobUpdate(state, action);
    case "bot.update": return reduceBotUpdate(state, action);
    case "bot.removed": return reduceBotRemoved(state, action);
    case "chat.reset": return reduceChatReset(state, action);
    case "silent.turn": return reduceSilentTurn(state, action);
    case "approval.request": return reduceApprovalRequest(state, action);
    case "approval.resolved": return reduceApprovalResolved(state, action);
    case "ask.request": return reduceAskRequest(state, action);
    case "ask.resolved": return reduceAskResolved(state, action);
    case "secret.request": return reduceSecretRequest(state, action);
    case "secret.resolved": return reduceSecretResolved(state, action);
    case "browser.handover": return reduceHandover(state, action);
    case "browser.handover.resolved": return reduceHandoverResolved(state, action);
    case "bot.activity": return reduceBotActivity(state, action);
    case "subagent.activity": return reduceSubagentActivity(state, action);
    case "message.reactions": return reduceMessageReactions(state, action);
    case "plan.update": return reducePlanUpdate(state, action);
    case "context.update": return reduceContextUpdate(state, action);
    case "message.delivery": return reduceMessageDelivery(state, action);
    case "wakeup.update": return reduceWakeupUpdate(state, action);
    case "context.compacted": return reduceContextCompacted(state, action);
    case "model.fallback": return reduceModelFallback(state, action);
    case "room.update": return reduceRoomUpdate(state, action);
    case "room.removed": return reduceRoomRemoved(state, action);
    case "room.reset": return reduceRoomReset(state, action);
    default: {
      const _exhaustiveCheck: never = action;
      void _exhaustiveCheck;
      return state;
    }
  }
}

export function localActionReducer(state: ChatState, action: LocalAction): ChatState {
  switch (action.type) {
    case "local.setBots": return reduceSetBots(state, action);
    case "local.addCreatedBot": return state.bots.some((bot) => bot.id === action.bot.id)
      ? state
      : { ...state, bots: [...state.bots, action.bot] };
    case "local.selectBot": return reduceSelectBot(state, action);
    case "local.setRooms":
    case "rooms.list": return reduceSetRooms(state, action);
    case "local.selectRoom": return reduceSelectRoom(state, action);
    case "local.earlierHistoryStart":
    case "local.earlierHistoryEnd": return reduceEarlierHistory(state, action);
    case "local.setRoomHistory":
    case "local.mergeRoomHistory": return reduceSetRoomHistory(state, action);
    case "local.appendRoomUserMessage": return reduceAppendRoomUserMessage(state, action);
    case "local.setRoomDraft": return reduceSetRoomDraft(state, action);
    case "local.setHistory":
    case "local.mergeHistory": return reduceSetHistory(state, action);
    case "local.setPreviews": return reduceSetPreviews(state, action);
    case "local.setConnectionStatus": return reduceSetConnectionStatus(state, action);
    case "local.appendUserMessage": return reduceAppendUserMessage(state, action);
    case "local.updateMessageDelivery": return reduceUpdateMessageDelivery(state, action);
    case "local.setDraft": return reduceSetDraft(state, action);
    case "local.setLightbox": return reduceSetLightbox(state, action);
    case "local.toggleSidebar": return reduceToggleSidebar(state, action);
    case "local.toggleSilentHistory": return reduceToggleSilentHistory(state, action);
    case "local.setCompactPending": return reduceSetCompactPending(state, action);
    case "local.setWakeups": return reduceSetWakeups(state, action);
    case "local.setJobs": return reduceSetJobs(state, action);
    case "local.setPlan": return reduceSetPlan(state, action);
    case "local.appendNotice": return reduceAppendNotice(state, action);
    case "local.dismissApproval": return reduceDismissApproval(state, action);
    case "local.presenceReceived": return reducePresenceReceived(state, action);
    case "local.presenceExpire": return reducePresenceExpire(state, action);
    default: return state;
  }
}

/**
 * Every ServerEvent type, checked by the compiler: an event missing here would be taken for a local
 * action and dropped without a word.
 */
const SERVER_EVENT_TYPE_LIST: Record<ServerEvent["type"], true> = {
  "turn.state": true,
  "message.start": true,
  "message.delta": true,
  "message.end": true,
  "tool.update": true,
  "job.update": true,
  "bot.update": true,
  "bot.removed": true,
  "chat.reset": true,
  "silent.turn": true,
  "approval.request": true,
  "approval.resolved": true,
  "ask.request": true,
  "ask.resolved": true,
  "secret.request": true,
  "secret.resolved": true,
  "browser.handover": true,
  "browser.handover.resolved": true,
  "bot.activity": true,
  "subagent.activity": true,
  "plan.update": true,
  "context.update": true,
  "message.delivery": true,
  "message.reactions": true,
  "wakeup.update": true,
  "context.compacted": true,
  "room.update": true,
  "room.removed": true,
  "room.reset": true,
  "model.fallback": true,
};
const SERVER_EVENT_TYPES = new Set<string>(Object.keys(SERVER_EVENT_TYPE_LIST));

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  if (SERVER_EVENT_TYPES.has(action.type)) return serverEventReducer(state, action as ServerEvent);
  return localActionReducer(state, action as LocalAction);
}
