import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { CreateRoomRequest, RoomConfigView, RoomId, RoomView } from "@pibot/protocol";
import type { ChatAction, ChatState } from "../types.js";
import type { ToastApi } from "../ui/index.js";
import type { useNavigate } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { api } from "../api/index.js";

interface UseRoomEditorParams {
  roomEditRequest: MutableRefObject<number>;
  setEditingRoom: Dispatch<SetStateAction<(RoomConfigView & RoomView) | null>>;
  setRoomModalMode: Dispatch<SetStateAction<"create" | "edit">>;
  setRoomModalOpen: Dispatch<SetStateAction<boolean>>;
  toast: ToastApi;
  roomModalMode: "create" | "edit";
  editingRoom: (RoomConfigView & RoomView) | null;
  stateRef: MutableRefObject<ChatState>;
  dispatch: Dispatch<ChatAction>;
  navigate: ReturnType<typeof useNavigate>;
  activeRoomId: RoomId | null;
  state: ChatState;
}

export function useRoomEditor({
  roomEditRequest,
  setEditingRoom,
  setRoomModalMode,
  setRoomModalOpen,
  toast,
  roomModalMode,
  editingRoom,
  stateRef,
  dispatch,
  navigate,
  activeRoomId,
  state,
}: UseRoomEditorParams) {
  const handleCreateRoom = useCallback(() => {
    roomEditRequest.current += 1;
    setEditingRoom(null);
    setRoomModalMode("create");
    setRoomModalOpen(true);
  }, []);

  const handleEditRoom = useCallback(async (room: RoomView) => {
    const request = ++roomEditRequest.current;
    try {
      const { rooms } = await api.getRooms();
      if (request !== roomEditRequest.current) return;
      const config = rooms.find((item) => item.id === room.id);
      if (!config) throw new Error("群聊已不存在");
      setEditingRoom({ ...room, ...config });
      setRoomModalMode("edit");
      setRoomModalOpen(true);
    } catch (error: unknown) {
      if (request === roomEditRequest.current) {
        toast.error(error instanceof Error ? error.message : "读取群聊配置失败");
      }
    }
  }, [toast]);

  const handleCreateOrEditRoomSubmit = async (data: {
    id?: string | undefined;
    name: string;
    avatar?: string | null | undefined;
    memberIds: string[];
    adminId: string;
    topic?: string | undefined;
  }) => {
    if (roomModalMode === "create") {
      const payload: CreateRoomRequest = {
        id: data.id || `room-${Date.now()}`,
        name: data.name,
        memberIds: data.memberIds,
        adminId: data.adminId,
        ...(data.avatar !== undefined ? { avatar: data.avatar } : {}),
        ...(data.topic !== undefined ? { topic: data.topic } : {}),
      };
      const created = await api.createRoom(payload);
      const newRoomView: RoomView = {
        id: created.id,
        name: created.name,
        avatar: created.avatar,
        memberIds: created.memberIds,
        adminId: created.adminId,
        speakingBotIds: [],
        queue: [],
        paused: false,
      };
      dispatch({ type: "room.update", room: newRoomView });
      dispatch({ type: "local.selectRoom", roomId: created.id });
      toast.success("群聊创建成功");
      navigate(ROUTES.room(created.id));
    } else if (editingRoom) {
      const updated = await api.updateRoom(editingRoom.id, {
        name: data.name,
        memberIds: data.memberIds,
        adminId: data.adminId,
        ...(data.avatar !== undefined ? { avatar: data.avatar } : {}),
        ...(data.topic !== undefined ? { topic: data.topic } : {}),
      });
      const updatedRoomView: RoomView = {
        ...(stateRef.current.rooms.find((room) => room.id === editingRoom.id) ?? editingRoom),
        name: updated.name,
        avatar: updated.avatar,
        memberIds: updated.memberIds,
        adminId: updated.adminId,
      };
      dispatch({ type: "room.update", room: updatedRoomView });
      toast.success("群聊配置已更新");
    }
  };

  const handleDeleteRoom = async () => {
    if (!activeRoomId) return;
    try {
      await api.deleteRoom(activeRoomId);
      dispatch({ type: "room.removed", roomId: activeRoomId });
      toast.success("群聊已删除");
      if (state.bots.length > 0) {
        navigate(ROUTES.chat(state.bots[0]!.id));
      } else {
        navigate("/");
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "删除群聊失败");
    }
  };

  return { handleCreateRoom, handleEditRoom, handleCreateOrEditRoomSubmit, handleDeleteRoom };
}
