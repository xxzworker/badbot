import { useCallback, useState, type Dispatch } from "react";
import type { Attachment } from "@pibot/protocol";
import type { ChatAction, ConversationKey } from "../types.js";
import type { DraftReference } from "../components/ChatInput.js";

interface UseViewersParams {
  dispatch: Dispatch<ChatAction>;
  activeKey: ConversationKey | null;
}

export function useViewers({ dispatch, activeKey }: UseViewersParams) {
  const [lightboxAttachments, setLightboxAttachments] = useState<Attachment[]>([]);
  const [referenceAttachment, setReferenceAttachment] = useState<DraftReference | null>(null);

  const handleOpenLightbox = (url: string, urls?: string[], attachments?: Attachment[]) => {
    setLightboxAttachments(attachments ?? []);
    dispatch({ type: "local.setLightbox", url, urls });
  };

  const handleCloseLightbox = () => {
    setLightboxAttachments([]);
    dispatch({ type: "local.setLightbox", url: null });
  };

  const handleUseAsReference = (attachment: Attachment) => {
    if (activeKey === null) return;
    setReferenceAttachment({ key: activeKey, attachment });
    handleCloseLightbox();
  };

  const handleReferenceApplied = useCallback(() => {
    setReferenceAttachment(null);
  }, []);

  const [previewDocument, setPreviewDocument] = useState<Attachment | null>(null);

  const handleOpenDocument = useCallback((attachment: Attachment) => {
    setPreviewDocument(attachment);
  }, []);

  const handleCloseDocument = useCallback(() => {
    setPreviewDocument(null);
  }, []);

  return {
    lightboxAttachments,
    referenceAttachment,
    handleOpenLightbox,
    handleCloseLightbox,
    handleUseAsReference,
    handleReferenceApplied,
    previewDocument,
    handleOpenDocument,
    handleCloseDocument,
  };
}
