import { mkdtempSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findExecutable, startBrowserDisplay } from "./browser-display.js";

/** Runs where Xvfb and x11vnc are installed (Linux); skipped elsewhere. */
const describeIntegration =
  process.platform === "linux" && findExecutable("Xvfb") !== undefined && findExecutable("x11vnc") !== undefined
    ? describe
    : describe.skip;

function tcpListeners(): string[] {
  const lines: string[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) if (line.trim().split(/\s+/)[3] === "0A") lines.push(line.trim());
  }
  return lines;
}

/**
 * The RFB handshake up to the server's name: version, security "None", then ClientInit and
 * ServerInit. Returns the framebuffer size the server announced.
 */
function handshake(path: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let buffer = Buffer.alloc(0);
    let step = 0;
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, data]);
      if (step === 0 && buffer.length >= 12) {
        if (buffer.subarray(0, 12).toString("latin1") !== "RFB 003.008\n") return reject(new Error("not RFB 3.8"));
        buffer = buffer.subarray(12);
        socket.write("RFB 003.008\n");
        step = 1;
      }
      if (step === 1 && buffer.length >= 1 && buffer.length >= 1 + (buffer[0] ?? 0)) {
        const types = [...buffer.subarray(1, 1 + (buffer[0] ?? 0))];
        if (!types.includes(1)) return reject(new Error(`no None security: ${types.join(",")}`));
        buffer = buffer.subarray(1 + types.length);
        socket.write(Buffer.from([1]));
        step = 2;
      }
      if (step === 2 && buffer.length >= 4) {
        if (buffer.readUInt32BE(0) !== 0) return reject(new Error("security failed"));
        buffer = buffer.subarray(4);
        socket.write(Buffer.from([1]));
        step = 3;
      }
      if (step === 3 && buffer.length >= 4) {
        socket.destroy();
        resolve({ width: buffer.readUInt16BE(0), height: buffer.readUInt16BE(2) });
      }
    });
    socket.once("error", reject);
    socket.once("close", () => reject(new Error(`closed at step ${String(step)}`)));
  });
}

describeIntegration("the browser screen on a real X server", () => {
  it("serves view and control over private sockets and listens on no TCP port", async () => {
    const before = tcpListeners();
    const started = await startBrowserDisplay({ dir: join(mkdtempSync(join(tmpdir(), "pibot-screen-it-")), "s") });
    if (!started.ok) throw new Error(started.reason);
    try {
      expect(started.display.env["DISPLAY"]).toMatch(/^:\d+$/);
      expect(await handshake(started.display.socket("view"))).toEqual({ width: 1280, height: 800 });
      expect(await handshake(started.display.socket("control"))).toEqual({ width: 1280, height: 800 });
      expect(tcpListeners()).toEqual(before);
    } finally {
      await started.display.stop();
    }
    expect(started.display.alive()).toBe(false);
  }, 30_000);
});
