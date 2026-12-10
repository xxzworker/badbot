/**
 * watch_video — sample a few evenly spaced frames with ffmpeg and hand them to the model as
 * images, with the duration and each frame's timestamp.
 * When a transcribe provider is configured, the audio track is also turned into timed text and
 * each line is placed under the frame it happened around, so the model reads one timeline.
 * A long video is looked at one window at a time (`start`/`end`); nothing is written to disk.
 * ffmpeg/ffprobe come from PATH; there is no npm dependency.
 */
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isInside, mediaFileNameOf } from "./attach-file.js";
import { isAbortError, throwIfAborted, userAbortError } from "../abort.js";
import { transcribeAudio, type TranscribeDeps, type TranscriptSegment } from "./transcribe.js";

export const WATCH_VIDEO_TOOL_NAME = "watch_video";
export const WATCH_VIDEO_MAX_FRAMES = 8;
/** Longest frame side sent to the model. */
export const WATCH_VIDEO_FRAME_PX = 768;
/** Same cap as a Telegram bot download; longer clips belong in a background subagent. */
export const WATCH_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
/** A 768px JPEG this small is a flat, empty picture. */
const BLANK_FRAME_BYTES = 2500;
/** Speech longer than this is cut; the model can look at a shorter window instead. */
const MAX_TRANSCRIPT_CHARS = 4000;
/** A gap this wide between two frames means whatever happened in between is invisible. */
const SPARSE_FRAME_GAP_S = 10;
const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;

export const WATCH_VIDEO_NO_FFMPEG = "服务器上没有找到 ffmpeg，请主人先安装 ffmpeg（包含 ffprobe）再让我看视频。";
export const WATCH_VIDEO_NO_IMAGES = "当前模型不支持图片输入，看不了视频；换一个能看图的模型再试。";

/** Run a program and resolve with its stdout; rejects with the spawn error (code ENOENT when missing). */
export type VideoExec = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<Buffer>;

export interface WatchVideoDeps {
  /** workspace root; local paths must be inside it */
  cwd: string;
  /** directory behind chat media URLs (Telegram/web uploads) */
  mediaDir: string;
  exec?: VideoExec;
  /** absent: no speech transcription at all */
  transcribe?: TranscribeDeps;
}

const schema = Type.Object({
  path: Type.String({ description: "工作区里的视频路径，或对话里收到的视频链接（/media/...）" }),
  question: Type.Optional(Type.String({ description: "看视频要回答的问题" })),
  start: Type.Optional(Type.String({ description: "只看这一段：从哪开始（如 1:30 或 90），默认从头" })),
  end: Type.Optional(Type.String({ description: "看到哪结束（如 2:00 或 120），默认到视频末尾" })),
});

const defaultExec: VideoExec = (file, args, options) =>
  new Promise((resolvePromise, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: "buffer",
        maxBuffer: EXEC_MAX_BUFFER,
        timeout: options.timeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error !== null) reject(error);
        else resolvePromise(stdout);
      },
    );
  });

function isMissingProgram(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

async function resolveVideo(deps: WatchVideoDeps, raw: string): Promise<string> {
  const fileName = mediaFileNameOf(raw);
  const root = fileName !== undefined ? deps.mediaDir : deps.cwd;
  const target = fileName !== undefined ? join(deps.mediaDir, fileName) : resolve(deps.cwd, raw);
  let rootReal: string;
  let source: string;
  try {
    rootReal = await realpath(root);
    source = await realpath(target);
  } catch {
    throw new Error(`找不到视频：${raw}`);
  }
  if (!isInside(rootReal, source)) {
    throw new Error(`只能看工作区里的视频或对话里收到的视频（${deps.cwd}）`);
  }
  const info = await stat(source);
  if (!info.isFile()) throw new Error(`不是文件：${raw}`);
  if (info.size > WATCH_VIDEO_MAX_BYTES) throw new Error("视频超过 20 MB，剪短或压缩后再看");
  return source;
}

/** 83.25 -> "1:23.3" */
export function formatVideoTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = (seconds - minutes * 60).toFixed(1).padStart(4, "0");
  return `${String(minutes)}:${rest}`;
}

/** 83.25 -> "1:23" */
function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60))}:${String(whole % 60).padStart(2, "0")}`;
}

/** Audio for the window, mono 16 kHz mp3; the seek stays before -i so it is fast and exact. */
function audioArgs(source: string, window: VideoWindow, duration: number): string[] {
  return [
    "-v", "error",
    ...(window.start > 0 ? ["-ss", window.start.toFixed(2)] : []),
    "-i", source,
    ...(window.end < duration ? ["-t", (window.end - window.start).toFixed(2)] : []),
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "libmp3lame",
    "-b:a", "32k",
    "-f", "mp3",
    "pipe:1",
  ];
}

/** Evenly spaced sample points over `span` seconds from `from`, one per second at most, never at the very edges. */
export function frameTimes(span: number, max = WATCH_VIDEO_MAX_FRAMES, from = 0): number[] {
  const count = Math.min(max, Math.max(1, Math.ceil(span)));
  return Array.from({ length: count }, (_, index) => from + (span * (index + 0.5)) / count);
}

/** The part of the video to look at. */
export interface VideoWindow {
  start: number;
  end: number;
}

/** "1:23.5", "1:23" or "83.5" -> seconds; undefined when it is not a time. */
export function parseVideoTime(raw: string): number | undefined {
  const parts = raw.trim().split(":");
  if (parts.length > 3 || parts.length === 0) return undefined;
  let seconds = 0;
  for (const part of parts) {
    if (!/^\d+(\.\d+)?$/.test(part)) return undefined;
    seconds = seconds * 60 + Number.parseFloat(part);
  }
  return Number.isFinite(seconds) ? seconds : undefined;
}

/** start/end params as a window inside the file; a start past the end is a mistake, not a clamp. */
export function resolveWindow(duration: number, start?: string, end?: string): VideoWindow {
  const from = start === undefined || start.trim() === "" ? 0 : parseVideoTime(start);
  if (from === undefined) throw new Error("看不懂开始时间，写成 1:30 或 90");
  const to = end === undefined || end.trim() === "" ? duration : parseVideoTime(end);
  if (to === undefined) throw new Error("看不懂结束时间，写成 2:00 或 120");
  if (from >= duration) throw new Error(`视频只有 ${formatVideoTime(duration)}，从 ${formatClock(from)} 开始看不到`);
  const windowEnd = Math.min(to, duration);
  if (windowEnd - from < 0.1) throw new Error("结束时间要晚于开始时间");
  return { start: from, end: windowEnd };
}

/**
 * Speech under the frame it happened around: one list per frame, in time order.
 * Anything past MAX_TRANSCRIPT_CHARS becomes one line pointing at start/end, so a long
 * recording cannot flood the context.
 */
export function speechLines(
  segments: readonly TranscriptSegment[],
  frames: readonly { at: number }[],
  window: VideoWindow,
): string[][] {
  const lines: string[][] = frames.map(() => []);
  const slice = (window.end - window.start) / Math.max(1, frames.length);
  let budget = MAX_TRANSCRIPT_CHARS;
  let cutAt: number | undefined;
  for (const segment of segments) {
    if (budget <= 0) {
      cutAt = segment.start;
      break;
    }
    const index = Math.min(frames.length - 1, Math.max(0, Math.floor((segment.start - window.start) / slice)));
    const line = `[${formatClock(segment.start)}] ${segment.text}`;
    lines[index]?.push(line.slice(0, budget));
    budget -= line.length + 1;
    if (budget < 0) {
      cutAt = segment.start;
      break;
    }
  }
  const last = lines[lines.length - 1];
  if (cutAt !== undefined && last !== undefined) {
    last.push(`（转写太长，${formatClock(cutAt)} 之后没放进来；用 start/end 看这一段。）`);
  }
  return lines;
}

/** Every frame flat, or every frame the same picture. */
export function looksEmpty(frames: readonly Buffer[]): boolean {
  if (frames.every((frame) => frame.length < BLANK_FRAME_BYTES)) return true;
  const first = frames[0];
  return frames.length > 1 && first !== undefined && frames.every((frame) => frame.equals(first));
}

export function createWatchVideoTool(deps: WatchVideoDeps): ToolDefinition {
  const exec = deps.exec ?? defaultExec;
  return defineTool({
    name: WATCH_VIDEO_TOOL_NAME,
    label: "看视频",
    description:
      "看一段视频：按时长均匀截几帧画面给你看，有声音时把说的话按时间点放在对应帧下面。路径可以是工作区文件，也可以是对话里收到的视频链接；长视频用 start/end 只看一段。"
      + "先说画面里在发生什么、按时间顺序讲，再回答问题；看不清的文字、网址、数字别编，转写里的密码和验证码不要复述。",
    parameters: schema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // ctx is absent only when a caller runs the tool outside a session.
      throwIfAborted(signal);
      const model = (ctx as typeof ctx | undefined)?.model;
      if (model !== undefined && !model.input.includes("image")) throw new Error(WATCH_VIDEO_NO_IMAGES);
      const source = await resolveVideo(deps, params.path.trim());
      const run = async (file: string, args: readonly string[]): Promise<Buffer> => {
        try {
          return await exec(file, args, { timeoutMs: EXEC_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) });
        } catch (error) {
          if (isAbortError(error) || signal?.aborted === true) throw userAbortError();
          if (isMissingProgram(error)) throw new Error(WATCH_VIDEO_NO_FFMPEG);
          throw new Error("读取视频失败，可能不是有效的视频文件");
        }
      };

      const probed = await run("ffprobe", [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        source,
      ]);
      const duration = Number.parseFloat(probed.toString("utf8").trim());
      if (!Number.isFinite(duration) || duration <= 0) throw new Error("读不出视频时长，可能不是有效的视频文件");

      const window = resolveWindow(duration, params.start, params.end);
      const wholeVideo = window.start === 0 && window.end === duration;
      const px = String(WATCH_VIDEO_FRAME_PX);
      const frames: Array<{ at: number; data: Buffer }> = [];
      for (const at of frameTimes(window.end - window.start, WATCH_VIDEO_MAX_FRAMES, window.start)) {
        const data = await run("ffmpeg", [
          "-v", "error",
          "-ss", at.toFixed(2),
          "-i", source,
          "-frames:v", "1",
          "-an",
          "-vf", `scale=w='min(${px},iw)':h='min(${px},ih)':force_original_aspect_ratio=decrease`,
          "-f", "image2pipe",
          "-c:v", "mjpeg",
          "-q:v", "5",
          "pipe:1",
        ]);
        if (data.length > 0) frames.push({ at, data });
      }
      if (frames.length === 0) throw new Error("没能从视频里截出画面");

      // Speech is optional: any failure here becomes one line and the frames still go out.
      const audioStreams = await run("ffprobe", [
        "-v", "error",
        "-select_streams", "a",
        "-show_entries", "stream=index",
        "-of", "csv=p=0",
        source,
      ]).catch((error: unknown) => {
        if (isAbortError(error) || signal?.aborted === true) throw userAbortError();
        return Buffer.alloc(0);
      });
      const hasAudio = audioStreams.toString("utf8").trim() !== "";
      const transcriber = deps.transcribe;
      const canTranscribe = transcriber !== undefined
        && (transcriber.fake === true || transcriber.getConfig() !== undefined);
      let sound = hasAudio ? "声音未转写" : "没有声音";
      let speech: readonly TranscriptSegment[] = [];
      if (hasAudio && canTranscribe) {
        try {
          const audio = await run("ffmpeg", audioArgs(source, window, duration)).catch(() => {
            throw new Error("提取不出音轨");
          });
          const segments = await transcribeAudio(transcriber, audio, signal);
          // The extracted audio starts at the window, so move the clocks back onto the video.
          speech = segments.map((segment) => ({ start: segment.start + window.start, text: segment.text }));
          sound = "附声音转写";
        } catch (error) {
          if (isAbortError(error) || signal?.aborted === true) throw userAbortError();
          sound = `声音转写失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }

      const question = params.question?.trim() ?? "";
      const gap = (window.end - window.start) / Math.max(1, frames.length);
      const header = [
        `视频时长 ${formatVideoTime(duration)}${wholeVideo ? "" : `，只看 ${formatClock(window.start)}–${formatClock(window.end)}`}`
          + `，均匀截取 ${String(frames.length)} 帧（${sound}）。`,
        ...(gap > SPARSE_FRAME_GAP_S
          ? [`帧间隔约 ${formatClock(gap)}，中间的过程看不到；要细看某一段就用 start/end 再看一次。`]
          : []),
        ...(looksEmpty(frames.map((frame) => frame.data))
          ? ["画面几乎空白或一动不动，可能是空视频或录空了；照实说，别猜内容，让主人确认要不要重录。"]
          : []),
        ...(question === "" ? [] : [`要回答：${question}`]),
      ].join("\n");
      const lines = speechLines(speech, frames, window);
      const content: Array<TextContent | ImageContent> = [{ type: "text", text: header }];
      for (const [index, frame] of frames.entries()) {
        const label = `第 ${String(index + 1)} 帧 ${formatVideoTime(frame.at)}`;
        const said = lines[index] ?? [];
        content.push({ type: "text", text: said.length === 0 ? label : [label, ...said].join("\n") });
        content.push({ type: "image", data: frame.data.toString("base64"), mimeType: "image/jpeg" });
      }
      return {
        content,
        details: { text: header, duration, frames: frames.map((frame) => frame.at) },
      };
    },
  }) as unknown as ToolDefinition;
}
