/**
 * gp-tool-copy: the copy of every tool this task owns is checked here — the behaviour it
 * carries (when not to use it, what to do after a failure, which sibling tool does the job) and
 * the Chinese hint the model sees when the call fails (internal QA notes).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWebTools } from "./web.js";
import { createGenerateImageTool } from "./image.js";
import { createAttachFileTool } from "./attach-file.js";
import { createAskUserTool } from "./ask-user.js";
import { createRequestSecretTool } from "./request-secret.js";
import { createUpdatePlanTool } from "./update-plan.js";
import { createUsageTool } from "./usage.js";
import { createUpdateSelfTool } from "./update-self.js";
import { createShellToolDefinitions } from "../exec/shell-tools.js";
import { createSshTool } from "../remote/tool.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const noop = async (): Promise<void> => undefined;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

function webTools(fetch: (input: string | URL) => Promise<Response>) {
  const [search, fetchTool] = createWebTools({
    fetch: async (input) => fetch(input),
    getSearchConfig: () => ({ engine: "searxng", baseUrl: "https://searx.example" }),
    resolve: async () => ["93.184.216.34"],
  });
  if (search === undefined || fetchTool === undefined) throw new Error("missing web tools");
  return { search, fetch: fetchTool };
}

function shellTools(cwd: string) {
  return createShellToolDefinitions({ botId: "main", cwd, dataDir: cwd, startBackground: async () => "started" });
}

function bashTool(cwd: string) {
  const bash = shellTools(cwd).find((tool) => tool.name === "bash");
  if (bash === undefined) throw new Error("missing bash");
  return bash;
}

function paramDescription(schema: unknown, key: string): string {
  const properties = (schema as { properties?: Record<string, { description?: string }> }).properties;
  return properties?.[key]?.description ?? "";
}

describe("tool copy", () => {
  it("web_search says when not to use it, to date the query, and that an empty result is not proof", () => {
    const { search } = webTools(async () => jsonResponse({ results: [] }));
    expect(search.description).toContain("本机文件不用它");
    expect(search.description).toContain("带上年份");
    expect(search.description).toContain("搜不到不代表没有");
    expect(search.description).toContain("web_fetch");
    expect(paramDescription(search.parameters, "query")).toContain("年份");
  });

  it("web_fetch names its limits and the curl fallback for a blocked page", async () => {
    const { fetch: fetchTool } = webTools(async () => new Response("nope", { status: 403 }));
    expect(fetchTool.description).toContain("不带登录态");
    expect(fetchTool.description).toContain("PDF");
    expect(fetchTool.description).toContain("403");
    expect(fetchTool.description).toContain("curl");
    expect(paramDescription(fetchTool.parameters, "maxChars")).toContain("40000");
    await expect(
      fetchTool.execute("blocked", { url: "https://example.com/page" }, undefined, undefined, {} as never),
    ).rejects.toThrow("不是页面不存在：可以用 bash 的 curl 再试");
  });

  it("web hints point at the sibling tool between search and fetch", async () => {
    const { search } = webTools(async () => jsonResponse({ results: [] }));
    const empty = await search.execute("empty", { query: "nothing" }, undefined, undefined, {} as never);
    const text = empty.content[0]?.type === "text" ? empty.content[0].text : "";
    expect(text).toContain("web_fetch");

    const { fetch: fetchTool } = webTools(async () => new Response("missing", { status: 404 }));
    await expect(
      fetchTool.execute("missing", { url: "https://example.com/missing" }, undefined, undefined, {} as never),
    ).rejects.toThrow("用 web_search 找正确网址");
  });

  it("generate_image is only for asked-for pictures, not for charts", async () => {
    const tool = createGenerateImageTool({
      fetch: async () => new Response(""),
      writeMedia: () => ({ kind: "image", url: "/media/x.png", name: "x.png", size: 1 }),
      getConfig: () => undefined,
    });
    expect(tool.description).toContain("只在用户要图时用");
    expect(tool.description).toContain("用代码画");
    expect(tool.description).toContain("改一张图时只放那一张");
    expect(tool.description).toContain("记进记忆");
    expect(paramDescription(tool.parameters, "aspect")).toContain("比例");
    expect(paramDescription(tool.parameters, "references")).toContain("对话里出现过的图片地址");
    expect(paramDescription(tool.parameters, "model")).toContain("点名");
    await expect(
      tool.execute("img", { prompt: "a cat on a roof at dusk, watercolor" }, undefined, undefined, {} as never),
    ).rejects.toThrow("设置 → 模型");
  });

  it("attach_file sends the file itself, never a markdown image, and says how to find a bad path", async () => {
    const cwd = tempDir("pibot-copy-attach-");
    writeFileSync(join(cwd, "note.txt"), "hi");
    const tool = createAttachFileTool({ cwd, mediaDir: cwd, mediaUrl: (name) => `/media/${name}` });
    expect(tool.description).toContain("![](...)");
    expect(tool.description).toContain("预览或下载");
    await expect(
      tool.execute("a", { path: "missing.txt" }, undefined, undefined, undefined as never),
    ).rejects.toThrow("ls");
  });

  it("ask_user defers typed input to a plain question or request_secret", () => {
    const tool = createAskUserTool({ botId: "main", gate: { open: () => undefined } });
    expect(tool.description).toContain("request_secret");
    expect(tool.description).toContain("直接问");
    expect(tool.description).toContain("这一轮随即结束");
  });

  it("request_secret asks for one value and tells the model not to repeat it", () => {
    const tool = createRequestSecretTool({ botId: "main", gate: { open: () => undefined } });
    expect(tool.description).toContain("别在回复里重复它");
    expect(tool.description).toContain("直接问");
    expect(paramDescription(tool.parameters, "keyName")).toContain("一次只要一个值");
  });

  it("update_plan reconciles the list on every wake", () => {
    const tool = createUpdatePlanTool({ setItems: noop, getItems: () => [] });
    expect(tool.description).toContain("每来一条新消息或后台任务结束时先对一遍清单");
  });

  it("usage answers in the report's words and does not name itself", () => {
    const tool = createUsageTool({ usage: { listSince: () => [] } });
    expect(tool.description).toContain("也别提这个工具的名字");
    expect(tool.description).toContain("不估算");
    expect(tool.promptGuidelines ?? []).toEqual([]);
    return expect(
      tool.execute("u", { days: 0 }, undefined, undefined, {} as never),
    ).rejects.toThrow("默认 30 天");
  });

  it("update_self keeps the avatar to a single emoji and explains why a call failed", async () => {
    const tool = createUpdateSelfTool({ update: () => ({ name: "小皮", avatar: "🐱" }) });
    expect(tool.description).toContain("只改这两样");
    expect(paramDescription(tool.parameters, "name")).toContain("用户怎么叫你");
    await expect(
      tool.execute("s", { avatar: "cat.png" }, undefined, undefined, {} as never),
    ).rejects.toThrow("不能是图片、文字或多个 emoji");
  });

  it("bash routes file work and output size to the right tool", () => {
    const bash = bashTool(tempDir("pibot-copy-bash-"));
    expect(bash.description).toContain("读文件用 read");
    expect(bash.description).toContain("搜内容用 rg");
    expect(bash.description).toContain("临时文件");
    expect(bash.description).toContain("&&");
    expect(paramDescription(bash.parameters, "command")).toBe("要执行的命令");
    expect(paramDescription(bash.parameters, "timeout")).toContain("background: true");
  });

  it("ssh says to stay local when it can, and what to do when file actions are unavailable", async () => {
    const tool = createSshTool({
      botId: "main",
      listHosts: () => [{ id: "mini", name: "迷你主机", host: "10.0.0.9", port: 22, user: "dev", dir: "/home/dev" }],
      ssh: { run: async () => ({ output: Buffer.from(""), exitCode: 0, timedOut: false }) },
    });
    expect(tool.description).toContain("本机能做的事不要绕到远程");
    await expect(
      tool.execute("r", { host: "mini", action: "read", path: "notes.md" }, undefined, undefined, {} as never),
    ).rejects.toThrow("改用 action=run");
  });
});
