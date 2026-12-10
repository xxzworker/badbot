import Fastify from "fastify";
import { hostname } from "node:os";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { LOGGER_OPTIONS, requestLogFields } from "./server.js";

describe("access log", () => {
  it("masks credentials passed in the query string", () => {
    expect(requestLogFields({ method: "GET", url: "/ws?token=pbt_secret&x=1", ip: "1.2.3.4" })).toEqual({
      method: "GET",
      url: "/ws?token=***&x=1",
      remoteAddress: "1.2.3.4",
    });
    expect(requestLogFields({ method: "GET", url: "/a?b=1&api_key=k" }).url).toBe("/a?b=1&api_key=***");
    expect(requestLogFields({ method: "GET", url: "/ws?%74oken=pbt_secret&api%5fkey=secret&x=1" }).url)
      .toBe("/ws?%74oken=***&api%5fkey=***&x=1");
  });

  it("does not name the machine in log lines", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString("utf8"));
        done();
      },
    });
    const app = Fastify({ logger: { ...LOGGER_OPTIONS, stream } });
    app.log.info("ready");
    await app.close();
    expect(lines.join("")).toContain('"msg":"ready"');
    expect(lines.join("")).not.toContain(hostname());
    expect(lines.join("")).not.toContain('"hostname"');
  });
});
