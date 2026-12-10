import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startTcpCutProxy, type TcpCutProxy } from "./proxy.js";

const proxies: TcpCutProxy[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.close();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startEchoServer(): Promise<number> {
  const server = net.createServer((socket) => socket.pipe(socket));
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("echo server did not bind");
  return address.port;
}

function connect(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

describe("chaos TCP cut proxy", () => {
  it("forwards bytes and cuts the next packet on command", async () => {
    const targetPort = await startEchoServer();
    const proxy = await startTcpCutProxy({ port: targetPort });
    proxies.push(proxy);
    const socket = await connect(proxy.port);
    const echoed = new Promise<string>((resolve) => socket.once("data", (chunk) => resolve(chunk.toString())));
    socket.write("before");
    await expect(echoed).resolves.toBe("before");

    proxy.cutNext();
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write("cut");
    await expect(closed).resolves.toBeUndefined();
  });
});
