import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWatchVideoTool,
  formatVideoTime,
  frameTimes,
  parseVideoTime,
  resolveWindow,
  WATCH_VIDEO_NO_FFMPEG,
  WATCH_VIDEO_NO_IMAGES,
  type VideoExec,
  type WatchVideoDeps,
} from "./watch-video.js";
import { parseTranscript } from "./transcribe.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Call {
  file: string;
  args: readonly string[];
}

function setup(exec: VideoExec, transcribe?: WatchVideoDeps["transcribe"]) {
  const root = mkdtempSync(join(tmpdir(), "pibot-watch-"));
  dirs.push(root);
  const cwd = join(root, "workspace");
  const mediaDir = join(root, "media");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(join(cwd, "clip.mp4"), "fake");
  writeFileSync(join(mediaDir, "abc.mp4"), "fake");
  writeFileSync(join(root, "outside.mp4"), "fake");
  const tool = createWatchVideoTool({ cwd, mediaDir, exec, ...(transcribe !== undefined ? { transcribe } : {}) });
  const run = (params: { path: string; question?: string; start?: string; end?: string }, input: string[] = ["text", "image"], signal?: AbortSignal) =>
    tool.execute("call-1", params, signal, undefined, { model: { input } } as never);
  return { root, cwd, mediaDir, run };
}

function fakeFfmpeg(duration: string, calls: Call[], audio = false): VideoExec {
  return async (file, args) => {
    calls.push({ file, args });
    if (file === "ffprobe" && args.includes("-select_streams")) return Buffer.from(audio ? "1\n" : "");
    if (file === "ffprobe") return Buffer.from(`${duration}\n`);
    if (args.includes("-vn")) return Buffer.from("mp3-bytes");
    const at = args[args.indexOf("-ss") + 1] ?? "";
    return Buffer.concat([Buffer.from(`jpeg@${at}`), Buffer.alloc(4000, 1)]);
  };
}

describe("watch_video", () => {
  it("preserves cancellation during the optional audio probe", async () => {
    const controller = new AbortController();
    const exec = fakeFfmpeg("1", []);
    const { run } = setup(async (file, args, options) => {
      if (args.includes("-select_streams")) {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }
      return exec(file, args, options);
    });
    await expect(run({ path: "clip.mp4" }, ["text", "image"], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("returns the duration, per-frame timestamps and evenly spaced frames as images", async () => {
    const calls: Call[] = [];
    const { mediaDir, run } = setup(fakeFfmpeg("20.0", calls));
    const result = await run({ path: "/api/v1/media/abc.mp4", question: "猫在干什么？" });
    expect(calls[0]?.file).toBe("ffprobe");
    expect(calls[0]?.args.at(-1)).toBe(join(realpathSync(mediaDir), "abc.mp4"));
    const ffmpeg = calls.filter((call) => call.file === "ffmpeg");
    expect(ffmpeg).toHaveLength(8);
    expect(result.content.at(-1)?.type).toBe("image");
    expect(ffmpeg.map((call) => call.args[call.args.indexOf("-ss") + 1])).toEqual([
      "1.25", "3.75", "6.25", "8.75", "11.25", "13.75", "16.25", "18.75",
    ]);
    expect(ffmpeg[0]?.args.join(" ")).toContain("min(768,iw)");
    expect(result.content[0]).toEqual({
      type: "text",
      text: "视频时长 0:20.0，均匀截取 8 帧（没有声音）。\n要回答：猫在干什么？",
    });
    expect(result.content[1]).toEqual({ type: "text", text: "第 1 帧 0:01.3" });
    expect(result.content[2]).toEqual({
      type: "image",
      data: Buffer.concat([Buffer.from("jpeg@1.25"), Buffer.alloc(4000, 1)]).toString("base64"),
      mimeType: "image/jpeg",
    });
    expect(result.content.filter((block) => block.type === "image")).toHaveLength(8);
    expect(JSON.stringify(result.content[0])).not.toContain("空视频");
  });

  it("takes fewer frames from a short clip and accepts workspace paths", async () => {
    const calls: Call[] = [];
    const { run } = setup(fakeFfmpeg("2.5", calls));
    const result = await run({ path: "clip.mp4" });
    expect(calls.filter((call) => call.file === "ffmpeg")).toHaveLength(3);
    expect(result.content.filter((block) => block.type === "image")).toHaveLength(3);
  });

  it("tells the owner to install ffmpeg when it is not on PATH", async () => {
    const { run } = setup(async () => {
      throw Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" });
    });
    await expect(run({ path: "clip.mp4" })).rejects.toThrow(WATCH_VIDEO_NO_FFMPEG);
  });

  it("refuses when the current model cannot see images, before running ffmpeg", async () => {
    const calls: Call[] = [];
    const { run } = setup(fakeFfmpeg("5", calls));
    await expect(run({ path: "clip.mp4" }, ["text"])).rejects.toThrow(WATCH_VIDEO_NO_IMAGES);
    expect(calls).toHaveLength(0);
  });

  it("refuses files outside the workspace and media directory", async () => {
    const calls: Call[] = [];
    const { root, run } = setup(fakeFfmpeg("5", calls));
    await expect(run({ path: join(root, "outside.mp4") })).rejects.toThrow("只能看工作区里的视频");
    await expect(run({ path: "/api/v1/media/missing.mp4" })).rejects.toThrow("找不到视频");
    expect(calls).toHaveLength(0);
  });

  it("warns the model when every frame is blank or the same picture", async () => {
    const still = Buffer.alloc(4000, 9);
    const { run } = setup(async (file) => (file === "ffprobe" ? Buffer.from("4") : still));
    const result = await run({ path: "clip.mp4" });
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("可能是空视频") });
    const { run: runBlank } = setup(async (file, args) =>
      file === "ffprobe" ? Buffer.from("4") : Buffer.from(`tiny@${args[args.indexOf("-ss") + 1] ?? ""}`),
    );
    const blank = await runBlank({ path: "clip.mp4" });
    expect(blank.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("可能是空视频") });
  });

  it("refuses videos over 20 MB before running ffprobe", async () => {
    const calls: Call[] = [];
    const { cwd, run } = setup(fakeFfmpeg("5", calls));
    writeFileSync(join(cwd, "long.mp4"), Buffer.alloc(20 * 1024 * 1024 + 1));
    await expect(run({ path: "long.mp4" })).rejects.toThrow("视频超过 20 MB");
    expect(calls).toHaveLength(0);
  });

  it("reports an unreadable file instead of a raw ffprobe error", async () => {
    const { run } = setup(async () => Buffer.from("N/A\n"));
    await expect(run({ path: "clip.mp4" })).rejects.toThrow("读不出视频时长");
  });
});

describe("watch_video speech", () => {
  const config = { baseUrl: "https://stt.example/v1/", apiKey: "test-key-stt", model: "whisper-1" };

  it("says the audio was not transcribed when no transcribe provider is configured", async () => {
    const calls: Call[] = [];
    let fetched = 0;
    const fetch = async () => {
      fetched += 1;
      return new Response("{}");
    };
    for (const transcribe of [undefined, { fetch, getConfig: () => undefined }]) {
      const { run } = setup(fakeFfmpeg("4", calls, true), transcribe);
      const result = await run({ path: "clip.mp4" });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("帧（声音未转写）") });
    }
    expect(calls.some((call) => call.args.includes("-vn"))).toBe(false);
    expect(fetched).toBe(0);
  });

  it("extracts mono 16 kHz mp3, transcribes it and puts each line under its frame", async () => {
    const calls: Call[] = [];
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        text: "你好 世界",
        segments: [{ start: 0.4, end: 2, text: " 你好" }, { start: 65.2, end: 67, text: "世界 " }],
      }));
    };
    const { run } = setup(fakeFfmpeg("4", calls, true), { fetch, getConfig: () => config });
    const result = await run({ path: "clip.mp4" });
    const extract = calls.find((call) => call.args.includes("-vn"));
    expect(extract?.args.join(" ")).toContain("-ac 1 -ar 16000 -c:a libmp3lame");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://stt.example/v1/audio/transcriptions");
    expect(requests[0]?.init?.headers).toEqual({ authorization: "Bearer test-key-stt" });
    const form = requests[0]?.init?.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(Buffer.from(await (form.get("file") as Blob).arrayBuffer()).toString()).toBe("mp3-bytes");
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("帧（附声音转写）") });
    // Speech sits with the picture it belongs to, so the model reads one timeline.
    expect(result.content[1]).toEqual({ type: "text", text: "第 1 帧 0:00.5\n[0:00] 你好" });
    expect(result.content[3]).toEqual({ type: "text", text: "第 2 帧 0:01.5" });
    expect(result.content.at(-2)).toEqual({ type: "text", text: "第 4 帧 0:03.5\n[1:05] 世界" });
    expect(result.content.at(-1)?.type).toBe("image");
    expect(result.content.filter((block) => block.type === "image")).toHaveLength(4);
  });

  it("reports a failed transcription in one line and still returns the frames", async () => {
    const fetch = async () => new Response("nope", { status: 500 });
    const { run } = setup(fakeFfmpeg("4", [], true), { fetch, getConfig: () => config });
    const result = await run({ path: "clip.mp4" });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("帧（声音转写失败：HTTP 500）") });
    expect(result.content.at(-1)?.type).toBe("image");
    expect(result.content.filter((block) => block.type === "image")).toHaveLength(4);
  });

  it("uses a fixture transcript in fake mode without touching the network", async () => {
    let fetched = 0;
    const fetch = async () => {
      fetched += 1;
      return new Response("{}");
    };
    const { run } = setup(fakeFfmpeg("4", [], true), { fetch, getConfig: () => undefined, fake: true });
    const result = await run({ path: "clip.mp4" });
    expect(result.content[1]).toEqual({ type: "text", text: "第 1 帧 0:00.5\n[0:00] （测试转写）" });
    expect(fetched).toBe(0);
  });

  it("falls back to the plain text when the endpoint has no segments", () => {
    expect(parseTranscript({ text: " 只有文字 " })).toEqual([{ start: 0, text: "只有文字" }]);
    expect(parseTranscript({ text: "" })).toEqual([]);
  });
});

describe("frame sampling", () => {
  it("caps at eight frames and formats timestamps", () => {
    expect(frameTimes(0.4)).toEqual([0.2]);
    expect(frameTimes(600)).toHaveLength(8);
    expect(frameTimes(10, 8, 60)[0]).toBeCloseTo(60.625);
    expect(formatVideoTime(83.25)).toBe("1:23.3");
    expect(formatVideoTime(5)).toBe("0:05.0");
  });

  it("reads start/end times in seconds or m:ss", () => {
    expect(parseVideoTime("1:23.5")).toBe(83.5);
    expect(parseVideoTime("90")).toBe(90);
    expect(parseVideoTime("0:05")).toBe(5);
    expect(parseVideoTime("1:02:03")).toBe(3723);
    expect(parseVideoTime("abc")).toBeUndefined();
    expect(parseVideoTime("-1:00")).toBeUndefined();
    expect(resolveWindow(300, undefined, undefined)).toEqual({ start: 0, end: 300 });
    expect(resolveWindow(300, "1:00", "1:10")).toEqual({ start: 60, end: 70 });
    expect(resolveWindow(300, "4:00", "9:00")).toEqual({ start: 240, end: 300 });
  });

  it("says which part of the video a long clip covers and warns about the gap between frames", async () => {
    const { run } = setup(fakeFfmpeg("600", []));
    const result = await run({ path: "clip.mp4" });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("帧间隔约 1:15，中间的过程看不到"),
    });
  });
});

describe("watch_video window", () => {
  const config = { baseUrl: "https://stt.example/v1", apiKey: "k", model: "whisper-1" };

  it("caps a long plain transcript even when it is a single segment", async () => {
    const { run } = setup(fakeFfmpeg("4", [], true), {
      fetch: async () => Response.json({ text: "字".repeat(100_000) }),
      getConfig: () => config,
    });
    const result = await run({ path: "clip.mp4" });
    const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    expect(text.length).toBeLessThan(5000);
    expect(text).toContain("转写太长");
  });

  it("looks at one part of a long video and keeps the clocks on the whole video", async () => {
    const calls: Call[] = [];
    const fetch = async () => new Response(JSON.stringify({
      segments: [{ start: 0.5, text: "a" }, { start: 8, text: "b" }],
    }));
    const { cwd, run } = setup(fakeFfmpeg("300", calls, true), { fetch, getConfig: () => config });
    const result = await run({ path: "clip.mp4", start: "1:00", end: "1:10" });
    expect(result.content[0]).toEqual({
      type: "text",
      text: "视频时长 5:00.0，只看 1:00–1:10，均匀截取 8 帧（附声音转写）。",
    });
    const ffmpeg = calls.filter((call) => call.file === "ffmpeg" && !call.args.includes("-vn"));
    expect(ffmpeg.map((call) => call.args[call.args.indexOf("-ss") + 1])).toEqual([
      "60.63", "61.88", "63.13", "64.38", "65.63", "66.88", "68.13", "69.38",
    ]);
    const extract = calls.find((call) => call.args.includes("-vn"));
    expect(extract?.args.slice(0, 5)).toEqual(["-v", "error", "-ss", "60.00", "-i"]);
    expect(extract?.args[5]).toBe(realpathSync(join(cwd, "clip.mp4")));
    expect(extract?.args.join(" ")).toContain("-t 10.00");
    expect(result.content[1]).toEqual({ type: "text", text: "第 1 帧 1:00.6\n[1:00] a" });
    expect(result.content[13]).toEqual({ type: "text", text: "第 7 帧 1:08.1\n[1:08] b" });
    expect(result.content.filter((block) => block.type === "image")).toHaveLength(8);
  });

  it("refuses a window that starts past the end or ends before it starts", async () => {
    const { run } = setup(fakeFfmpeg("300", []));
    await expect(run({ path: "clip.mp4", start: "10:00" })).rejects.toThrow("开始看不到");
    await expect(run({ path: "clip.mp4", start: "2:00", end: "1:00" })).rejects.toThrow("结束时间要晚于开始时间");
    await expect(run({ path: "clip.mp4", start: "soon" })).rejects.toThrow("看不懂开始时间");
  });

  it("cuts a very long transcript with a pointer to the window instead of flooding the context", async () => {
    const segments = Array.from({ length: 200 }, (_, index) => ({ start: index * 0.02, text: "字".repeat(40) }));
    const fetch = async () => new Response(JSON.stringify({ segments }));
    const { run } = setup(fakeFfmpeg("4", [], true), { fetch, getConfig: () => config });
    const result = await run({ path: "clip.mp4" });
    const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    expect(text).toContain("（转写太长");
    expect(text).toContain("用 start/end 看这一段");
    expect(text.length).toBeLessThan(5000);
  });
});
