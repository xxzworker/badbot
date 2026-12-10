import { useEffect, useRef, useState, useCallback } from "react";
import { isSupportedUploadFile } from "@pibot/protocol";

export interface UseWindowFileDropOptions {
  onDropFiles: (files: File[]) => void;
  disabled?: boolean;
}

/** Check if the drag event involves OS files (and not dragged text/link). */
export function isFileDrag(e: DragEvent | React.DragEvent): boolean {
  if (!e.dataTransfer) return false;
  const types = Array.from(e.dataTransfer.types ?? []);
  return types.includes("Files");
}

/** Check if a file is an image by MIME type or known extension. */
export function isImageFile(file: File): boolean {
  if (file.type && file.type.startsWith("image/")) {
    return true;
  }
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(file.name);
}

const MAX_IMAGE_EDGE = 2048;

/**
 * Re-encode a picked image as a JPEG at most 2048 px on its longest edge, so an iPhone HEIC or a large
 * camera photo passes the upload whitelist and size limit. A GIF stays as is (re-encoding drops its
 * frames); an image the browser cannot decode, or an uploadable one that would only grow, is returned unchanged.
 */
export async function normalizeImageForUpload(file: File): Promise<File> {
  if (!file.type.startsWith("image/") || file.type === "image/gif") return file;
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (context === null) {
      bitmap.close();
      return file;
    }
    // JPEG has no transparency: paint white first so transparent pixels do not turn black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (blob === null) return file;
    // A HEIC is usually smaller than its JPEG, but only the JPEG can be uploaded.
    if (blob.size >= file.size && isSupportedUploadFile(file.name)) return file;
    const base = file.name.replace(/\.[^.]*$/, "") || "image";
    return new File([blob], `${base}.jpg`, { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  }
}

/**
 * Hook to handle full-window drag-and-drop file upload.
 * Shows a full-screen overlay when dragging files into the window,
 * ensures preventDefault and dropEffect = "copy", and resets cleanly on drop,
 * dragleave (out of window), or Escape.
 */
export function useWindowFileDrop({ onDropFiles, disabled = false }: UseWindowFileDropOptions) {
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragCounter = useRef(0);
  const onDropFilesRef = useRef(onDropFiles);
  onDropFilesRef.current = onDropFiles;
  const lastDropTime = useRef(0);

  const reset = useCallback(() => {
    dragCounter.current = 0;
    setIsDraggingOver(false);
  }, []);

  const handleOverlayDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
  }, []);

  const handleOverlayDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      reset();

      const now = Date.now();
      if (now - lastDropTime.current < 200) return;
      lastDropTime.current = now;

      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        onDropFilesRef.current(Array.from(e.dataTransfer.files));
      }
    },
    [reset]
  );

  const handleOverlayDragLeave = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      if (
        !e.relatedTarget ||
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        reset();
      }
    },
    [reset]
  );

  useEffect(() => {
    if (typeof window === "undefined" || disabled) {
      reset();
      return;
    }

    const isModalOpen = (): boolean => {
      if (typeof document === "undefined") return false;
      return !!document.querySelector(
        ".ui-modal[open], .settings-modal-overlay, .search-palette-modal, .lightbox-overlay"
      );
    };

    const handleWindowDragEnter = (e: DragEvent) => {
      if (!isFileDrag(e) || isModalOpen()) return;
      e.preventDefault();
      dragCounter.current++;
      if (dragCounter.current === 1) {
        setIsDraggingOver(true);
      }
    };

    const handleWindowDragOver = (e: DragEvent) => {
      if (!isFileDrag(e) || isModalOpen()) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "copy";
      }
    };

    const handleWindowDragLeave = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragCounter.current--;
      if (
        dragCounter.current <= 0 ||
        !e.relatedTarget ||
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        reset();
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      reset();

      if (isModalOpen()) return;

      const now = Date.now();
      if (now - lastDropTime.current < 200) return;
      lastDropTime.current = now;

      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        onDropFilesRef.current(Array.from(e.dataTransfer.files));
      }
    };

    const handleWindowDragEnd = () => {
      reset();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        reset();
      }
    };

    window.addEventListener("dragenter", handleWindowDragEnter);
    window.addEventListener("dragover", handleWindowDragOver);
    window.addEventListener("dragleave", handleWindowDragLeave);
    window.addEventListener("drop", handleWindowDrop);
    window.addEventListener("dragend", handleWindowDragEnd);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("dragenter", handleWindowDragEnter);
      window.removeEventListener("dragover", handleWindowDragOver);
      window.removeEventListener("dragleave", handleWindowDragLeave);
      window.removeEventListener("drop", handleWindowDrop);
      window.removeEventListener("dragend", handleWindowDragEnd);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [disabled, reset]);

  return {
    isDraggingOver,
    handleOverlayDragOver,
    handleOverlayDragLeave,
    handleOverlayDrop,
  };
}
