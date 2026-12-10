import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, Copy, Download, FileText, FolderOpen, Globe, Music, Play } from "lucide-react";
import type { Attachment, LibraryItem } from "@pibot/protocol";
import { api } from "../../api/index.js";
import { LightBox } from "../../components/LightBox.js";
import { EmptyState, IconButton, Spinner, TextInput, cx } from "../../ui/index.js";
import { groupLibraryByDay, libraryAge, libraryTitle } from "./libraryFormat.js";
import { copyText } from "../../utils/clipboard.js";
import { thumbnailUrl } from "../../utils/thumbnail.js";
import { zipFiles } from "../../utils/zip.js";

export type BotLibraryFilter = "all" | "media" | "images" | "links";

const FILTERS: ReadonlyArray<[BotLibraryFilter, string]> = [
  ["all", "全部"],
  ["media", "媒体"],
  ["images", "图片"],
  ["links", "链接"],
];

const KIND_LABEL: Record<LibraryItem["kind"], string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  file: "文件",
  link: "链接",
};

/** A name or a generated picture's prompt holding every word of the query, in any case. */
export function matchesLibraryQuery(item: LibraryItem, query: string): boolean {
  const text = `${libraryTitle(item)} ${item.prompt ?? ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** A search box shows once there is more than a screen of things to look through. */
const SEARCH_THRESHOLD = 12;
/** Cap in-memory ZIP packing so mobile browsers do not run out of memory. */
export const MAX_BULK_PACK = 50;
const PACK_CONCURRENCY = 4;
const LONG_PRESS_MS = 450;

export function libraryItemKey(item: LibraryItem): string {
  return `${item.messageId}-${item.url}`;
}

function urlFileName(url: string): string {
  const tail = url.split("?")[0]?.split("/").pop() ?? "";
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

function imageDownloadName(item: LibraryItem): string {
  return item.name || urlFileName(item.url) || "image";
}

/** "林夏-春装-1.png" names the set "林夏-春装"; mixed sets or stored random ids fall back to 图片. */
export function libraryZipName(items: readonly LibraryItem[]): string {
  if (items.length === 0) return "图片.zip";
  let common: string | null = null;
  for (const item of items) {
    const stored = urlFileName(item.url);
    const name = imageDownloadName(item);
    if (name === stored) return "图片.zip";
    const base = name.replace(/(-\d+)?\.[^.]*$/, "").trim();
    if (base === "") return "图片.zip";
    if (common === null) common = base;
    else if (common !== base) return "图片.zip";
  }
  return `${common ?? "图片"}.zip`;
}

export async function packLibraryImages(
  items: readonly LibraryItem[],
  options?: {
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<{ blob: Blob; filename: string }> {
  if (items.length === 0) throw new Error("没有选中的图片");
  if (items.length > MAX_BULK_PACK) throw new Error(`一次最多打包 ${String(MAX_BULK_PACK)} 张`);
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? PACK_CONCURRENCY, items.length));
  const files = new Array<{ name: string; bytes: Uint8Array<ArrayBuffer> }>(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index]!;
      const response = await fetch(item.url, options?.signal ? { signal: options.signal } : undefined);
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      files[index] = { name: imageDownloadName(item), bytes: new Uint8Array(await response.arrayBuffer()) };
      done++;
      options?.onProgress?.(done, items.length);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { blob: zipFiles(files), filename: libraryZipName(items) };
}

export function matchesLibraryFilter(item: LibraryItem, filter: BotLibraryFilter): boolean {
  if (filter === "media") return item.kind === "image" || item.kind === "video" || item.kind === "audio";
  if (filter === "images") return item.kind === "image";
  if (filter === "links") return item.kind === "link";
  return true;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const Thumb: React.FC<{ item: LibraryItem }> = ({ item }) => {
  if (item.kind === "image")
    return (
      <span className="library-thumb is-image">
        <img src={thumbnailUrl(item.url)} alt="" loading="lazy" decoding="async" />
      </span>
    );
  const Icon = item.kind === "video" ? Play : item.kind === "audio" ? Music : item.kind === "link" ? Globe : FileText;
  return (
    <span className="library-thumb">
      <Icon size={20} strokeWidth={1.6} aria-hidden="true" />
    </span>
  );
};

export interface BotLibraryContentProps {
  botId: string;
}

/** 资料库内容区域：显示当前助手的媒体与链接，支持按类型筛选和图片灯箱预览。 */
export const BotLibraryContent: React.FC<BotLibraryContentProps> = ({ botId }) => {
  const [items, setItems] = useState<LibraryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<BotLibraryFilter>("all");
  const [query, setQuery] = useState("");
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [pack, setPack] = useState<{ status: "idle" | "busy" | "failed"; done: number; total: number }>({
    status: "idle",
    done: 0,
    total: 0,
  });
  const packAbortRef = useRef<AbortController | null>(null);
  const pressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);

  const clearLongPress = useCallback(() => {
    if (pressRef.current !== null) {
      window.clearTimeout(pressRef.current.timer);
      pressRef.current = null;
    }
  }, []);

  const exitSelection = useCallback(() => {
    packAbortRef.current?.abort();
    packAbortRef.current = null;
    setSelecting(false);
    setSelected(new Set());
    setPack({ status: "idle", done: 0, total: 0 });
  }, []);

  useEffect(() => {
    return () => {
      clearLongPress();
      packAbortRef.current?.abort();
    };
  }, [clearLongPress]);

  // Clear selection whenever the visible set changes (filter, search query, or bot switch).
  useEffect(() => {
    exitSelection();
  }, [botId, filter, query, exitSelection]);

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError(null);
    api
      .getLibrary(botId)
      .then((result) => {
        if (cancelled) return;
        setItems(result.items);
        setNow(Date.now());
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "无法加载资料库");
      });
    return () => {
      cancelled = true;
    };
  }, [botId]);

  // Relative ages ("27 分钟") drift while the page stays open.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const visible = useMemo(
    () => (items ?? []).filter((item) => matchesLibraryFilter(item, filter) && matchesLibraryQuery(item, query.trim())),
    [items, filter, query]
  );
  const groups = useMemo(() => groupLibraryByDay(visible, now), [visible, now]);
  const visibleImages = useMemo(() => visible.filter((item) => item.kind === "image"), [visible]);
  // carry each picture's name, so a download from the lightbox keeps it
  const images = useMemo(
    () =>
      visibleImages.map((item): Attachment => ({
        kind: "image",
        url: item.url,
        ...(item.name === undefined ? {} : { name: item.name }),
      })),
    [visibleImages]
  );

  const selectedItems = useMemo(
    () => visibleImages.filter((item) => selected.has(libraryItemKey(item))),
    [visibleImages, selected]
  );
  const selectableLimit = Math.min(visibleImages.length, MAX_BULK_PACK);
  const allSelected = selectableLimit > 0 && selectedItems.length >= selectableLimit;
  const overLimit = selectedItems.length > MAX_BULK_PACK;

  const toggleSelect = (key: string) => {
    setPack((prev) => (prev.status === "failed" ? { status: "idle", done: 0, total: 0 } : prev));
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setPack((prev) => (prev.status === "failed" ? { status: "idle", done: 0, total: 0 } : prev));
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(visibleImages.slice(0, MAX_BULK_PACK).map(libraryItemKey)));
    }
  };

  const downloadSelected = async () => {
    if (selectedItems.length === 0 || overLimit || pack.status === "busy") return;
    packAbortRef.current?.abort();
    const controller = new AbortController();
    packAbortRef.current = controller;
    setPack({ status: "busy", done: 0, total: selectedItems.length });
    try {
      const { blob, filename } = await packLibraryImages(selectedItems, {
        signal: controller.signal,
        onProgress: (done, total) => setPack({ status: "busy", done, total }),
      });
      if (controller.signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      packAbortRef.current = null;
      setPack({ status: "idle", done: 0, total: 0 });
    } catch {
      if (controller.signal.aborted) return;
      packAbortRef.current = null;
      setPack((prev) => ({ ...prev, status: "failed" }));
    }
  };

  const open = (item: LibraryItem) => {
    if (item.kind === "image") {
      setLightbox(item.url);
      return;
    }
    window.open(item.url, "_blank", "noopener,noreferrer");
  };

  const copyLink = (item: LibraryItem, key: string) => {
    void copyText(item.url).then((copied) => {
      if (!copied) return;
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 2000);
    });
  };

  const onTilePointerDown = (event: React.PointerEvent<HTMLButtonElement>, key: string) => {
    if (selecting || event.button !== 0) return;
    clearLongPress();
    const { clientX: x, clientY: y } = event;
    const timer = window.setTimeout(() => {
      pressRef.current = null;
      longPressedRef.current = true;
      setSelecting(true);
      setSelected(new Set([key]));
    }, LONG_PRESS_MS);
    pressRef.current = { timer, x, y };
  };

  const onTilePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (press !== null && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) {
      clearLongPress();
    }
  };

  const onTileClick = (item: LibraryItem, key: string) => {
    if (longPressedRef.current) {
      longPressedRef.current = false;
      return;
    }
    if (selecting) {
      toggleSelect(key);
      return;
    }
    open(item);
  };

  const canSelectImages = filter === "images" && visibleImages.length > 0;

  return (
    <div className="bot-library-content">
      <div className="library-bar">
        <div className="library-filters" role="tablist" aria-label="资料类型">
          {FILTERS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={filter === value}
              className={cx("library-filter", filter === value && "is-active")}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {canSelectImages && (
          <button
            type="button"
            className="library-select-toggle"
            onClick={() => (selecting ? exitSelection() : setSelecting(true))}
          >
            {selecting ? "取消" : "选择"}
          </button>
        )}
      </div>
      {(items?.length ?? 0) > SEARCH_THRESHOLD && (
        <TextInput
          className="library-search"
          type="search"
          aria-label="搜索资料"
          placeholder="搜索名字或描述"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}

      {error !== null ? (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      ) : items === null ? (
        <div className="library-loading">
          <Spinner size={18} />
        </div>
      ) : groups.length === 0 ? (
        query.trim() !== "" ? (
          <EmptyState icon={FolderOpen} title="没有找到" description="换个词试试。" />
        ) : (
          <EmptyState
            icon={FolderOpen}
            title={filter === "links" ? "还没有链接" : filter === "media" ? "还没有媒体" : "还没有资料"}
            description="对话里发过的图片、视频和链接会出现在这里。"
          />
        )
      ) : (
        groups.map((group) => (
          <section key={group.key} className="library-group">
            <h2 className="library-group-label">{group.label}</h2>
            {filter === "images" ? (
              <ul className="library-image-wall">
                {group.items.map((item) => {
                  const key = libraryItemKey(item);
                  const isSelected = selecting && selected.has(key);
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        className={cx("library-image-tile", selecting && "is-selecting", isSelected && "is-selected")}
                        aria-label={libraryTitle(item)}
                        aria-pressed={selecting ? isSelected : undefined}
                        onPointerDown={(event) => onTilePointerDown(event, key)}
                        onPointerMove={onTilePointerMove}
                        onPointerUp={clearLongPress}
                        onPointerCancel={clearLongPress}
                        onPointerLeave={clearLongPress}
                        onClick={() => onTileClick(item, key)}
                      >
                        <img src={thumbnailUrl(item.url)} alt="" loading="lazy" decoding="async" draggable={false} />
                        {selecting && (
                          <span className="library-tile-check" aria-hidden="true">
                            {isSelected && <Check size={14} strokeWidth={2.6} />}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="library-list">
                {group.items.map((item) => {
                  const key = libraryItemKey(item);
                  const isLink = item.kind === "link";
                  return (
                    <li key={key} className={cx(isLink && "has-copy")}>
                      <button type="button" className="library-row" onClick={() => open(item)}>
                        <Thumb item={item} />
                        <span className="library-row-text">
                          <strong>{libraryTitle(item)}</strong>
                          <span>
                            {isLink ? hostOf(item.url) : KIND_LABEL[item.kind]} · {libraryAge(item.createdAt, now)}
                          </span>
                        </span>
                      </button>
                      {isLink && (
                        <IconButton
                          icon={copiedKey === key ? Check : Copy}
                          label={copiedKey === key ? "已复制" : "复制链接"}
                          size="sm"
                          className="library-row-copy"
                          onClick={() => copyLink(item, key)}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ))
      )}

      {selecting && canSelectImages && (
        <div className="library-bulk-bar" role="region" aria-label="批量操作">
          <div className="library-bulk-info">
            <button type="button" className="library-bulk-link" onClick={toggleSelectAll} disabled={pack.status === "busy"}>
              {allSelected ? "取消全选" : "全选"}
            </button>
            <span className="library-bulk-count" aria-live="polite">
              {overLimit ? `一次最多 ${MAX_BULK_PACK} 张` : `已选 ${selectedItems.length} 张`}
            </span>
          </div>
          <button
            type="button"
            className="library-bulk-download"
            disabled={selectedItems.length === 0 || overLimit || pack.status === "busy"}
            onClick={() => void downloadSelected()}
          >
            <Download size={15} strokeWidth={2} aria-hidden="true" />
            <span>
              {pack.status === "busy"
                ? `打包中 ${pack.done}/${pack.total}`
                : pack.status === "failed"
                  ? "打包失败，重试"
                  : selectedItems.length > 0
                    ? `下载（${selectedItems.length}）`
                    : "下载"}
            </span>
          </button>
        </div>
      )}

      {lightbox !== null &&
        createPortal(
          <LightBox url={lightbox} urls={images.map((image) => image.url)} attachments={images} onClose={() => setLightbox(null)} />,
          document.body,
        )}
    </div>
  );
};

export interface BotLibraryPageProps {
  botId: string;
  onBack: () => void;
}

/** 资料库: files and links from this bot's conversation, grouped by day like the phone app. */
export const BotLibraryPage: React.FC<BotLibraryPageProps> = ({ botId, onBack }) => {
  return (
    <div className="settings-content library-page">
      <header className="library-header">
        <IconButton icon={ArrowLeft} label="返回" variant="secondary" className="library-back" onClick={onBack} />
        <h1>资料库</h1>
        <span className="library-header-spacer" aria-hidden="true" />
      </header>

      <BotLibraryContent botId={botId} />
    </div>
  );
};
