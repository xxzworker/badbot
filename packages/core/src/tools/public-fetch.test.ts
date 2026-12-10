import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPublicFetch } from "./public-fetch.js";

describe("createPublicFetch", () => {
  const server = createServer((_req, res) => res.end("secret"));
  afterEach(() => server.close());

  it("refuses at connect time when the name resolves to a private address", async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    // localhost passes no URL-literal check here; only the connect-time lookup can stop it.
    await expect(createPublicFetch()(`http://localhost:${port}/`)).rejects.toThrow();
  });
});
