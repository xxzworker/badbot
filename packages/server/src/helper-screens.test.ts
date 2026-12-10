import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { HttpError } from "./errors.js";
import { HelperScreens, registerHelperScreenRoutes } from "./helper-screens.js";

const jpeg = (text: string) => ({ data: Buffer.from(text).toString("base64"), mimeType: "image/jpeg" });

describe("HelperScreens", () => {
  it("gives each run its place, newest frame and stream, and keeps a few finished runs' frames", () => {
    const screens = new HelperScreens();
    let changes = 0;
    let streaming = false;
    const browser = screens.open("run-1", {
      place: { id: "browser", name: "浏览器" },
      stream: () => (streaming ? "/browser/screen/vnc" : undefined),
      changed: () => void (changes += 1),
    });
    expect(browser.view()).toEqual({ id: "browser", name: "浏览器" });
    browser.show(jpeg("one"));
    browser.show(jpeg("two"));
    streaming = true;
    expect(changes).toBe(2);
    expect(browser.view()).toEqual({ id: "browser", name: "浏览器", frame: 2, stream: "/browser/screen/vnc" });
    expect(screens.frame("run-1")?.bytes.toString()).toBe("two");
    expect(browser.last()).toEqual(jpeg("two"));

    // A desktop run is on no screen until its first frame names the computer, and may move to another.
    const desktop = screens.open("run-2", { changed: () => undefined });
    expect(desktop.view()).toBeUndefined();
    desktop.show(jpeg("mac"), { id: "host:a", name: "办公室 Mac" });
    desktop.show(jpeg("linux"), { id: "host:b", name: "家里的服务器" });
    expect(desktop.view()).toEqual({ id: "host:b", name: "家里的服务器", frame: 4 });

    for (let index = 3; index <= 10; index += 1) screens.open(`run-${String(index)}`, { changed: () => undefined }).show(jpeg("x"), { id: "host:a", name: "a" });
    expect(screens.frame("run-1")).toBeUndefined();
    expect(screens.frame("run-2")).toBeUndefined();
    expect(screens.frame("run-3")).toBeDefined();
  });

  it("serves a run's frame to the owner, and 404 when it has none", async () => {
    const screens = new HelperScreens();
    screens.open("run-1", { changed: () => undefined }).show(jpeg("frame"), { id: "host:a", name: "a" });
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof HttpError) return reply.code(error.statusCode).send(error.toBody());
      return reply.code(500).send();
    });
    let owner = true;
    registerHelperScreenRoutes(app, {
      screens,
      requireOwner: () => {
        if (!owner) throw new HttpError(401, "unauthorized", "请先登录");
      },
    });
    const shown = await app.inject({ url: "/subagents/run-1/screen?v=1" });
    expect(shown.statusCode).toBe(200);
    expect(shown.headers["content-type"]).toBe("image/jpeg");
    expect(shown.body).toBe("frame");
    expect((await app.inject({ url: "/subagents/run-9/screen?v=1" })).statusCode).toBe(404);
    owner = false;
    expect((await app.inject({ url: "/subagents/run-1/screen?v=1" })).statusCode).toBe(401);
    await app.close();
  });
});
