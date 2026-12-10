import net from "node:net";

export interface TcpProxyOptions {
  host?: string;
  port: number;
  listenHost?: string;
}

/**
 * Small fault-injection TCP proxy used by chaos tests. `cutNext()` arms one
 * direction-agnostic cut; the next packet in either direction destroys both
 * sockets, which models a broken Wi-Fi/TCP path without touching the server.
 */
export interface TcpCutProxy {
  readonly port: number;
  readonly host: string;
  cutNext(): void;
  close(): Promise<void>;
}

export async function startTcpCutProxy(options: TcpProxyOptions): Promise<TcpCutProxy> {
  const targetHost = options.host ?? "127.0.0.1";
  const listenHost = options.listenHost ?? "127.0.0.1";
  let cutArmed = false;
  const pairs = new Set<{ client: net.Socket; target: net.Socket }>();
  const server = net.createServer((client) => {
    const target = net.createConnection({ host: targetHost, port: options.port });
    const pair = { client, target };
    pairs.add(pair);
    const cut = (): boolean => {
      if (!cutArmed) return false;
      cutArmed = false;
      client.destroy();
      target.destroy();
      return true;
    };
    client.on("data", (chunk: Buffer) => {
      if (!cut()) target.write(chunk);
    });
    target.on("data", (chunk: Buffer) => {
      if (!cut()) client.write(chunk);
    });
    const cleanup = (): void => {
      pairs.delete(pair);
      client.destroy();
      target.destroy();
    };
    client.once("close", cleanup);
    target.once("close", cleanup);
    client.on("error", cleanup);
    target.on("error", cleanup);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, listenHost, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("TCP proxy failed to bind an ephemeral port");
  }
  return {
    port: address.port,
    host: listenHost,
    cutNext: () => {
      cutArmed = true;
    },
    close: async () => {
      cutArmed = false;
      for (const pair of pairs) {
        pair.client.destroy();
        pair.target.destroy();
      }
      pairs.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}
