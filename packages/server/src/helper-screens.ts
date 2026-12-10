import type { FastifyInstance, FastifyRequest } from "fastify";
import type { HelperScreenView } from "@pibot/protocol";
import { HttpError } from "./errors.js";

/** Runs that keep their last frame: the running ones, and a few just finished. */
const KEPT_RUNS = 8;

export interface ScreenImage {
  /** base64, as tools hand images to the model */
  data: string;
  mimeType: string;
}

/** Which screen a frame is of: the browser, or a computer's desktop (`host:<id>`). */
export interface ScreenPlace {
  id: string;
  name: string;
}

/** One helper run's screen. */
export interface HelperScreen {
  /** A new frame, of `place` when the helper moved to another screen. */
  show(image: ScreenImage, place?: ScreenPlace): void;
  /** What subagent.activity carries; undefined until the helper is on a screen. */
  view(): HelperScreenView | undefined;
  /** The run's last frame, kept with its result. */
  last(): ScreenImage | undefined;
}

/**
 * What each helper run last saw, in memory only. The owner watches a helper work from these frames, one
 * per step; a screen that also streams live (the browser on a Linux screen) names its stream, and taking
 * over goes through that stream. A computer's desktop is a screen like the browser, so letting the owner
 * into one grows from here: a stream and a control lease for `host:<id>`, next to the browser's.
 */
export class HelperScreens {
  private readonly frames = new Map<string, { bytes: Buffer; mimeType: string }>();
  private revision = 0;

  open(runId: string, options: { place?: ScreenPlace; stream?: () => string | undefined; changed: () => void }): HelperScreen {
    let place = options.place;
    let frame: number | undefined;
    let latest: ScreenImage | undefined;
    return {
      show: (image, next) => {
        if (next !== undefined) place = next;
        latest = image;
        frame = this.put(runId, image);
        options.changed();
      },
      view: () => {
        if (place === undefined) return undefined;
        const stream = options.stream?.();
        return { ...place, ...(frame !== undefined ? { frame } : {}), ...(stream !== undefined ? { stream } : {}) };
      },
      last: () => latest,
    };
  }

  frame(runId: string): { bytes: Buffer; mimeType: string } | undefined {
    return this.frames.get(runId);
  }

  private put(runId: string, image: ScreenImage): number {
    this.frames.delete(runId);
    this.frames.set(runId, { bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType });
    for (const id of this.frames.keys()) {
      if (this.frames.size <= KEPT_RUNS) break;
      this.frames.delete(id);
    }
    this.revision += 1;
    return this.revision;
  }
}

/** GET /subagents/:id/screen: a helper run's latest frame, for the owner only. */
export function registerHelperScreenRoutes(
  api: FastifyInstance,
  deps: { screens: Pick<HelperScreens, "frame">; requireOwner: (request: FastifyRequest) => void },
): void {
  api.get<{ Params: { id: string } }>("/subagents/:id/screen", async (request, reply) => {
    deps.requireOwner(request);
    const frame = deps.screens.frame(request.params.id);
    if (frame === undefined) throw new HttpError(404, "not_found", "这个子任务没有画面");
    // Each frame has its own URL (?v=), and none outlives the server's memory.
    return reply.header("cache-control", "private, max-age=3600").type(frame.mimeType).send(frame.bytes);
  });
}
