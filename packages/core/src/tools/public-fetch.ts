/**
 * fetch for web_fetch that checks the address it actually connects to. Checking DNS first and
 * fetching after leaves a gap: a resolver can answer with a public IP for the check and a
 * private one for the connection (DNS rebinding). Here the check runs inside the connect lookup.
 */
import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { Agent, fetch as undiciFetch } from "undici";
import { isPrivateAddress, type InjectedFetch } from "./web.js";

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

function publicLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error, []);
      return;
    }
    if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
      callback(Object.assign(new Error("拒绝访问内网地址（仅允许公网 http/https）"), { code: "EPRIVATE" }), []);
      return;
    }
    if (options.all === true) {
      callback(null, addresses);
      return;
    }
    const first = addresses[0] as LookupAddress;
    callback(null, first.address, first.family);
  });
}

export function createPublicFetch(): InjectedFetch {
  const dispatcher = new Agent({ connect: { lookup: publicLookup } });
  return async (input, init) => {
    const response = await undiciFetch(input, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher });
    return response as unknown as Response;
  };
}
