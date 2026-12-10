import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "@pibot/protocol";
import { createGenerateImageTool, FIXTURE_PNG, readImageReference } from "./image.js";

function attachmentOf(fileName: string, bytes: Uint8Array): Attachment {
  expect(bytes.byteLength).toBeGreaterThan(0);
  return {
    kind: "image",
    url: `/api/v1/media/${fileName}`,
    name: fileName,
    mimeType: "image/png",
  };
}

function jsonImage(bytes: Uint8Array = FIXTURE_PNG): Response {
  return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from(bytes).toString("base64") }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("generate_image", () => {
  it("writes a fixture PNG in fake mode and is idempotent per toolCallId", async () => {
    const writes: string[] = [];
    const tool = createGenerateImageTool({
      fetch: async () => {
        throw new Error("network");
      },
      writeMedia: (fileName, bytes) => {
        writes.push(fileName);
        expect(Buffer.from(bytes).equals(FIXTURE_PNG)).toBe(true);
        return attachmentOf(fileName, bytes);
      },
      getConfig: () => undefined,
      fake: true,
      newId: () => "fixed-id",
    });
    const first = await tool.execute("call-1", { prompt: "一只猫" }, undefined, undefined, {} as never);
    const second = await tool.execute("call-1", { prompt: "一只猫" }, undefined, undefined, {} as never);
    expect(writes).toEqual(["fixed-id.png"]);
    expect(first.details).toMatchObject({
      attachments: [{ url: "/api/v1/media/fixed-id.png", kind: "image" }],
    });
    expect(second.details).toEqual(first.details);
    const text = first.content[0]?.type === "text" ? first.content[0].text : "";
    expect(text).toContain("/api/v1/media/fixed-id.png");
  });

  it("POSTs to /images/generations and accepts b64_json or url", async () => {
    const calls: string[] = [];
    const pngB64 = FIXTURE_PNG.toString("base64");
    const b64Tool = createGenerateImageTool({
      fetch: async (input, init) => {
        calls.push(`${init?.method ?? "GET"} ${String(input)}`);
        return new Response(JSON.stringify({ data: [{ b64_json: pngB64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "dall-e-3",
      }),
      newId: () => "img-b64",
    });
    await b64Tool.execute("c1", { prompt: "sunset" }, undefined, undefined, {} as never);
    expect(calls[0]).toBe("POST https://api.openai.com/v1/images/generations");

    const urlTool = createGenerateImageTool({
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/images/generations")) {
          return new Response(JSON.stringify({ data: [{ url: "https://cdn.example/a.png" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        expect(url).toBe("https://cdn.example/a.png");
        return new Response(FIXTURE_PNG, { status: 200 });
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "test-key" }),
      newId: () => "img-url",
    });
    const result = await urlTool.execute("c2", { prompt: "lake" }, undefined, undefined, {} as never);
    expect(result.details).toMatchObject({ attachments: [{ url: "/api/v1/media/img-url.png" }] });
  });

  it("refuses to run without a configured image slot", async () => {
    const tool = createGenerateImageTool({
      fetch: async () => new Response("no", { status: 500 }),
      writeMedia: () => {
        throw new Error("should not write");
      },
      getConfig: () => undefined,
    });
    await expect(tool.execute("c", { prompt: "x" }, undefined, undefined, {} as never)).rejects.toThrow(
      /未配置接口地址/,
    );
  });

  it("uses provider-specific sizes and request shapes", async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const tool = createGenerateImageTool({
      fetch: async (input, init) => {
        requests.push({ url: String(input), init });
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "gpt-image-1" }),
    });
    await tool.execute("openai", { prompt: "turnaround", aspect: "16:9" }, undefined, undefined, {} as never);
    expect(requests[0]?.url).toBe("https://image.example/v1/images/generations");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      model: "gpt-image-1",
      prompt: "turnaround",
      n: 1,
      size: "1536x1024",
    });

    requests.length = 0;
    const seedream = createGenerateImageTool({
      fetch: async (input, init) => {
        requests.push({ url: String(input), init });
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://ark.example", apiKey: "key", model: "Seedream-4.0" }),
    });
    await seedream.execute("seedream", { prompt: "scene", aspect: "9:16" }, undefined, undefined, {} as never);
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      model: "Seedream-4.0",
      prompt: "scene",
      size: "1440x2560",
      response_format: "b64_json",
      watermark: false,
    });
  });

  it("marks each picture with its call, prompt and model, and takes a model the owner named", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const tool = createGenerateImageTool({
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://relay.example/v1/", apiKey: "key", model: "gpt-image-2" }),
    });
    const result = await tool.execute("call-9", { prompt: "女主定妆照", model: "gpt-image-2.5", aspect: "9:16", count: 2 }, undefined, undefined, {} as never);
    expect(bodies.map((body) => [body["model"], body["size"]])).toEqual([["gpt-image-2.5", "1440x2560"], ["gpt-image-2.5", "1440x2560"]]);
    const attachments = (result.details["attachments"] as Attachment[]);
    expect(attachments).toHaveLength(2);
    for (const attachment of attachments) {
      expect(attachment.generated).toEqual({ toolCallId: "call-9", prompt: "女主定妆照", model: "gpt-image-2.5" });
    }
  });

  it("gives the pictures the bot's name, numbered, while the files keep their ids", async () => {
    const tool = createGenerateImageTool({
      fetch: async () => jsonImage(),
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://relay.example/v1" }),
    });
    const named = async (name: string, count: number) => {
      const result = await tool.execute(`call-${name}`, { prompt: "林夏", name, count }, undefined, undefined, {} as never);
      return (result.details["attachments"] as Attachment[]).map((attachment) => [attachment.name, attachment.url]);
    };
    const pair = await named(" 林夏/正面.png ", 2);
    expect(pair.map(([name]) => name)).toEqual(["林夏-正面-1.png", "林夏-正面-2.png"]);
    expect(pair.every(([, url]) => /^\/api\/v1\/media\/[^/]+\.png$/.test(url ?? "") && !(url ?? "").includes("林夏"))).toBe(true);
    expect((await named("场景-城门", 1)).map(([name]) => name)).toEqual(["场景-城门.png"]);
  });

  it("leaves the model to the service when none is set, and sends no key it does not have", async () => {
    let init: RequestInit | undefined;
    const tool = createGenerateImageTool({
      fetch: async (_input, next) => {
        init = next;
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "http://127.0.0.1:8317/v1" }),
    });
    const result = await tool.execute("blank", { prompt: "城门" }, undefined, undefined, {} as never);
    expect(JSON.parse(String(init?.body))).toEqual({ prompt: "城门", size: "1024x1024", n: 1 });
    expect(init?.headers).not.toHaveProperty("authorization");
    expect((result.details["attachments"] as Attachment[])[0]?.generated).toEqual({ toolCallId: "blank", prompt: "城门" });
  });

  it("sends OpenAI edits multipart references and generic data URI references", async () => {
    const reference = { bytes: FIXTURE_PNG, mimeType: "image/png", name: "character.png" };
    let openAiRequest: RequestInit | undefined;
    const openAi = createGenerateImageTool({
      fetch: async (_input, init) => {
        openAiRequest = init;
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "key", model: "codex/gpt-image-1.5" }),
      readReference: async () => reference,
    });
    await openAi.execute("edit", { prompt: "保持角色", references: ["/media/character.png"] }, undefined, undefined, {} as never);
    expect(openAiRequest?.body).toBeInstanceOf(FormData);
    const form = openAiRequest?.body as FormData;
    expect(form.get("model")).toBe("codex/gpt-image-1.5");
    expect(form.get("size")).toBe("1024x1024");
    expect(form.get("input_fidelity")).toBe("high");
    expect(form.getAll("image[]")).toHaveLength(1);
    expect(openAiRequest?.body).not.toHaveProperty("response_format");

    let genericBody = "";
    const generic = createGenerateImageTool({
      fetch: async (_input, init) => {
        genericBody = String(init?.body);
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://relay.example/v1", apiKey: "key", model: "image-model" }),
      readReference: async () => reference,
    });
    await generic.execute("relay", { prompt: "保持角色", references: ["/media/character.png"] }, undefined, undefined, {} as never);
    const parsed = JSON.parse(genericBody) as { image?: string; response_format?: string };
    expect(parsed.response_format).toBe("b64_json");
    expect(parsed.image).toBe(`data:image/png;base64,${FIXTURE_PNG.toString("base64")}`);
  });

  it("drops input_fidelity once when the service refuses it", async () => {
    const fidelity: Array<FormDataEntryValue | null> = [];
    const tool = createGenerateImageTool({
      fetch: async (_input, init) => {
        const form = init?.body as FormData;
        fidelity.push(form.get("input_fidelity"));
        return fidelity.length === 1
          ? new Response(JSON.stringify({ error: { message: "Unknown parameter: 'input_fidelity'." } }), { status: 400 })
          : jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://relay.example/v1", apiKey: "key", model: "gpt-image-2" }),
      readReference: async () => ({ bytes: FIXTURE_PNG, mimeType: "image/png", name: "ref.png" }),
      sleep: async () => undefined,
    });
    await tool.execute("fidelity", { prompt: "外套换成红色", references: ["/api/v1/media/ref.png"] }, undefined, undefined, {} as never);
    expect(fidelity).toEqual(["high", null]);
  });

  it("retries a dropped connection but not a refused reference", async () => {
    let calls = 0;
    const tool = createGenerateImageTool({
      fetch: async () => {
        calls += 1;
        if (calls === 1) throw new TypeError("fetch failed");
        return jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "gpt-image-1" }),
      sleep: async () => undefined,
    });
    await tool.execute("network", { prompt: "猫" }, undefined, undefined, {} as never);
    expect(calls).toBe(2);

    const refusing = createGenerateImageTool({
      fetch: async () => jsonImage(),
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "gpt-image-1" }),
      readReference: async (reference) => { throw new Error(`找不到参考图：${reference}`); },
    });
    await expect(refusing.execute("missing", { prompt: "猫", references: ["nope.png"] }, undefined, undefined, {} as never)).rejects.toThrow("找不到参考图：nope.png");
  });

  it("rejects unsupported edits endpoints without falling back or retrying", async () => {
    let calls = 0;
    const tool = createGenerateImageTool({
      fetch: async () => { calls += 1; return new Response("not found", { status: 404 }); },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://relay.example/v1", apiKey: "key", model: "gpt-image-1" }),
      readReference: async () => ({ bytes: FIXTURE_PNG, mimeType: "image/png", name: "ref.png" }),
      sleep: async () => { throw new Error("must not retry"); },
    });
    await expect(tool.execute("unsupported-edit", { prompt: "猫", references: ["ref.png"] }, undefined, undefined, {} as never)).rejects.toThrow(
      "这个生图服务不支持参考图",
    );
    expect(calls).toBe(1);
  });

  it("sniffs JPEG and WebP outputs before writing media", async () => {
    const written: Array<{ fileName: string; mimeType: string }> = [];
    const outputs = [
      new Uint8Array([0xff, 0xd8, 0xff, 0]),
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
    ];
    let index = 0;
    const tool = createGenerateImageTool({
      fetch: async () => jsonImage(outputs[index++] ?? FIXTURE_PNG),
      writeMedia: (fileName, _bytes, mimeType) => {
        written.push({ fileName, mimeType });
        return { kind: "image", url: `/media/${fileName}`, mimeType };
      },
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "dall-e-3" }),
    });
    await tool.execute("jpeg", { prompt: "猫" }, undefined, undefined, {} as never);
    await tool.execute("webp", { prompt: "狗" }, undefined, undefined, {} as never);
    expect(written).toEqual([
      { fileName: expect.stringMatching(/\.jpg$/), mimeType: "image/jpeg" },
      { fileName: expect.stringMatching(/\.webp$/), mimeType: "image/webp" },
    ]);
  });

  it("retries a 429, does not retry a 400, and reports partial count failures", async () => {
    let calls = 0;
    const delays: number[] = [];
    const retrying = createGenerateImageTool({
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? new Response(JSON.stringify({ error: { message: "busy" } }), { status: 429, headers: { "retry-after": "0" } })
          : jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "dall-e-3" }),
      sleep: async (milliseconds) => { delays.push(milliseconds); },
    });
    await retrying.execute("retry", { prompt: "猫" }, undefined, undefined, {} as never);
    expect(calls).toBe(2);
    expect(delays).toEqual([0]);

    let blankCalls = 0;
    const blankDelays: number[] = [];
    const blankRetryAfter = createGenerateImageTool({
      fetch: async () => {
        blankCalls += 1;
        return blankCalls === 1
          ? new Response("busy", { status: 429, headers: { "retry-after": "   " } })
          : jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "dall-e-3" }),
      sleep: async (milliseconds) => { blankDelays.push(milliseconds); },
    });
    await blankRetryAfter.execute("blank-retry-after", { prompt: "猫" }, undefined, undefined, {} as never);
    expect(blankDelays).toEqual([2000]);

    calls = 0;
    const badRequest = createGenerateImageTool({
      fetch: async () => { calls += 1; return new Response(JSON.stringify({ error: { message: "bad prompt" } }), { status: 400 }); },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "dall-e-3" }),
      sleep: async () => undefined,
    });
    await expect(badRequest.execute("bad", { prompt: "猫" }, undefined, undefined, {} as never)).rejects.toThrow("bad prompt");
    expect(calls).toBe(1);

    calls = 0;
    const partial = createGenerateImageTool({
      fetch: async () => {
        calls += 1;
        return calls === 2 ? new Response("no", { status: 400 }) : jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", apiKey: "key", model: "dall-e-3" }),
      sleep: async () => undefined,
    });
    const result = await partial.execute("partial", { prompt: "猫", count: 3 }, undefined, undefined, {} as never);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("已生成 2 张图片");
    expect(text).toContain("另有 1 张失败");
  });

  it("reports only pictures written and uses the sent or fallback model", async () => {
    const seen: Array<[string, number]> = [];
    let calls = 0;
    const partial = createGenerateImageTool({
      fetch: async () => {
        calls += 1;
        return calls === 2 ? new Response("no", { status: 400 }) : jsonImage();
      },
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", model: "configured-model" }),
      onPictures: (model, count) => seen.push([model, count]),
      sleep: async () => undefined,
    });
    await partial.execute("partial-callback", { prompt: "猫", count: 3 }, undefined, undefined, {} as never);
    expect(seen).toEqual([["configured-model", 2]]);

    const failed = createGenerateImageTool({
      fetch: async () => new Response("no", { status: 400 }),
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1", model: "configured-model" }),
      onPictures: (model, count) => seen.push([model, count]),
      sleep: async () => undefined,
    });
    await expect(failed.execute("failed-callback", { prompt: "猫", count: 2 }, undefined, undefined, {} as never)).rejects.toThrow();
    expect(seen).toEqual([["configured-model", 2]]);

    const fallback: Array<[string, number]> = [];
    const noModel = createGenerateImageTool({
      fetch: async () => jsonImage(),
      writeMedia: (fileName, bytes) => attachmentOf(fileName, bytes),
      getConfig: () => ({ baseUrl: "https://image.example/v1" }),
      onPictures: (model, count) => fallback.push([model, count]),
    });
    await noModel.execute("fallback-callback", { prompt: "猫" }, undefined, undefined, {} as never);
    expect(fallback).toEqual([["image", 1]]);
  });
});

describe("generate_image honors the abort signal", () => {
  it("ends the call as soon as the turn is stopped", async () => {
    const tool = createGenerateImageTool({
      fetch: (_input, init) => {
        const signal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
      writeMedia: () => {
        throw new Error("should not write");
      },
      getConfig: () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "test-key" }),
    });
    const controller = new AbortController();
    const waiting = tool.execute("c1", { prompt: "一只猫" }, controller.signal, undefined, {} as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not call the image service when the turn is already stopped", async () => {
    let called = false;
    const tool = createGenerateImageTool({
      fetch: async () => {
        called = true;
        return new Response("{}", { status: 200 });
      },
      writeMedia: () => {
        throw new Error("should not write");
      },
      getConfig: () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "k" }),
    });
    const controller = new AbortController();
    controller.abort();
    await expect(tool.execute("c1", { prompt: "一只猫" }, controller.signal, undefined, {} as never)).rejects.toThrow(
      /abort/i,
    );
    expect(called).toBe(false);
  });

  it("maps aborts and timeouts during response body streaming cleanly", async () => {
    const controller = new AbortController();
    const abortedBodyTool = createGenerateImageTool({
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      }) as unknown as Response,
      writeMedia: () => {
        throw new Error("should not write");
      },
      getConfig: () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "k" }),
    });
    await expect(
      abortedBodyTool.execute("body-abort", { prompt: "一只猫" }, controller.signal, undefined, {} as never),
    ).rejects.toThrow(/abort/i);

    const fakeTimeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => fakeTimeout.signal);
    try {
      const timedOutDownloadTool = createGenerateImageTool({
        fetch: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/images/generations")) {
            return new Response(JSON.stringify({ data: [{ url: "https://cdn.example/out.png" }] }), { status: 200 });
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: async () => {
              fakeTimeout.abort(new DOMException("timeout", "TimeoutError"));
              throw new DOMException("timeout", "TimeoutError");
            },
          } as unknown as Response;
        },
        writeMedia: () => {
          throw new Error("should not write");
        },
        getConfig: () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "k", model: "dall-e-3" }),
      });
      await expect(
        timedOutDownloadTool.execute("body-timeout", { prompt: "一只猫" }, undefined, undefined, {} as never),
      ).rejects.toThrow("生图超时（5 分钟）");
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe("image references", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function dirs() {
    const root = mkdtempSync(join(tmpdir(), "pibot-image-reference-"));
    roots.push(root);
    const cwd = join(root, "workspace");
    const mediaDir = join(root, "media");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    return { root, cwd, mediaDir };
  }

  it("reads chat pictures and workspace images, by their bytes", async () => {
    const { cwd, mediaDir } = dirs();
    writeFileSync(join(mediaDir, "character.png"), FIXTURE_PNG);
    mkdirSync(join(cwd, "资产"));
    writeFileSync(join(cwd, "资产", "scene.webp"), Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]));
    await expect(readImageReference({ cwd, mediaDir }, "/api/v1/media/character.png")).resolves.toMatchObject({ mimeType: "image/png", name: "character.png" });
    await expect(readImageReference({ cwd, mediaDir }, "https://bot.example.com/api/v1/media/character.png")).resolves.toMatchObject({ name: "character.png" });
    await expect(readImageReference({ cwd, mediaDir }, "资产/scene.webp")).resolves.toMatchObject({ mimeType: "image/webp" });
    await expect(readImageReference({ cwd, mediaDir }, join(cwd, "资产", "scene.webp"))).resolves.toMatchObject({ name: "scene.webp" });
  });

  it("refuses missing files, non-images and anything outside the workspace or media", async () => {
    const { root, cwd, mediaDir } = dirs();
    writeFileSync(join(cwd, "note.png"), "not an image");
    writeFileSync(join(root, "outside.png"), FIXTURE_PNG);
    symlinkSync(join(root, "outside.png"), join(cwd, "link.png"));
    await expect(readImageReference({ cwd, mediaDir }, "missing.png")).rejects.toThrow("找不到参考图");
    await expect(readImageReference({ cwd, mediaDir }, "note.png")).rejects.toThrow("不是 PNG、JPEG 或 WebP");
    await expect(readImageReference({ cwd, mediaDir }, "../outside.png")).rejects.toThrow("只能是对话里的图片或工作区里的文件");
    await expect(readImageReference({ cwd, mediaDir }, join(root, "outside.png"))).rejects.toThrow("只能是对话里的图片或工作区里的文件");
    await expect(readImageReference({ cwd, mediaDir }, "link.png")).rejects.toThrow("只能是对话里的图片或工作区里的文件");
    await expect(readImageReference({ cwd, mediaDir }, "/api/v1/media/..%2Foutside.png")).rejects.toThrow();
    await expect(readImageReference({ cwd, mediaDir }, ".")).rejects.toThrow();
  });
});
