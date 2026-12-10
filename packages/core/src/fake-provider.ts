import type { Model } from "@earendil-works/pi-ai";
import {
  fauxProvider,
  type FauxProviderHandle,
  type FauxResponseFactory,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fakeReply } from "./fake-script.js";

let fauxRegistration: FauxProviderHandle | undefined;

/** Self-replenishing: every model call consumes one queued step, so queue the next one first. */
const fakeResponse: FauxResponseFactory = (context) => {
  fauxRegistration?.appendResponses([fakeResponse]);
  return fakeReply(context);
};

/**
 * pi's faux provider takes a step off the queue when the request starts but runs it (and so
 * queues the next) a microtask later. Calls started in the same tick, like the members of a group
 * answering at once, found the queue empty and failed with "No more faux responses queued".
 * Keep this many steps ahead so concurrent calls each get one.
 */
const FAKE_RESPONSES_AHEAD = 32;

/** Register the deterministic, keyless model used by local demos and tests. */
export function registerFakeProvider(): void {
  if (fauxRegistration !== undefined) return;
  fauxRegistration = fauxProvider({
    provider: "fake",
    api: "faux",
    models: [
      {
        id: "echo",
        name: "离线演示模型",
        input: ["text", "image"],
        contextWindow: 128000,
        maxTokens: 4096,
      },
      {
        id: "fallback",
        name: "离线备用模型",
        input: ["text", "image"],
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
    tokenSize: { min: 1, max: 1 },
  });
  fauxRegistration.setResponses(Array.from({ length: FAKE_RESPONSES_AHEAD }, () => fakeResponse));
}

/** Look up a registered fake model by id without exposing the mutable handle. */
export function fakeModel(id: string): Model<string> | undefined {
  return fauxRegistration?.getModel(id);
}

/** Make the offline model resolvable by a pi ModelRuntime (a no-op unless it is enabled). */
export function attachFakeProvider(runtime: ModelRuntime): void {
  if (fauxRegistration !== undefined) runtime.registerNativeProvider(fauxRegistration.provider);
}

/** Replace the deterministic response queue in offline tests. */
export function setFakeProviderResponses(responses: FauxResponseStep[]): void {
  fauxRegistration?.setResponses(responses);
}
