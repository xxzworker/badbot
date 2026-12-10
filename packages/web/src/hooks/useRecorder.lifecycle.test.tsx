// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecorder, type RecorderState } from "./useRecorder.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let latest: RecorderState;
let root: Root;
let container: HTMLDivElement;
const onError = vi.fn();

class Recorder {
  static isTypeSupported(): boolean { return true; }
  state = "inactive";
  onstop: (() => void) | null = null;
  start(): void { this.state = "recording"; }
  stop(): void { this.state = "inactive"; this.onstop?.(); }
}

function Harness(): null {
  latest = useRecorder({ onTranscript: () => undefined, onError });
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  onError.mockClear();
  vi.stubGlobal("MediaRecorder", Recorder);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("microphone acquisition", () => {
  it.each(["constructor", "start"] as const)("releases the microphone and permits retry after %s fails", async (failure) => {
    const stopTrack = vi.fn();
    const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) } });
    class FailedRecorder extends Recorder {
      constructor() {
        super();
        if (failure === "constructor") throw new Error("unsupported recorder");
      }
      override start(): void { throw new Error("cannot start"); }
    }
    vi.stubGlobal("MediaRecorder", FailedRecorder);
    await act(async () => latest.start());
    expect(onError).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(latest.isRecording).toBe(false);
    vi.stubGlobal("MediaRecorder", Recorder);
    await act(async () => latest.start());
    expect(latest.isRecording).toBe(true);
  });

  it("coalesces repeated starts while microphone permission is pending", async () => {
    let grant!: (stream: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    act(() => { latest.start(); latest.start(); });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const stopTrack = vi.fn();
    await act(async () => grant({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream));
    expect(latest.isRecording).toBe(true);
    act(() => latest.stop());
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it("releases a late microphone grant after recording was stopped", async () => {
    let grant!: (stream: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    act(() => { latest.start(); latest.stop(); });
    const stopTrack = vi.fn();
    await act(async () => grant({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream));
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(latest.isRecording).toBe(false);
  });
});
