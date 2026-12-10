import { describe, expect, it } from "vitest";
import { FIXTURE_TRANSCRIPT, TRANSCRIBE_MAX_BYTES, transcribeAudio } from "./transcribe.js";

describe("transcribeAudio", () => {
  it("uses the provided MIME type and filename for non-mp3 recordings", async () => {
    let request: RequestInit | undefined;
    const result = await transcribeAudio(
      {
        fetch: async (_url, init) => {
          request = init;
          return Response.json({ text: "你好" });
        },
        getConfig: () => ({ baseUrl: "https://stt.example/v1" }),
      },
      Buffer.from("webm"),
      undefined,
      { mimeType: "audio/webm;codecs=opus", filename: "voice.webm" },
    );
    expect(result).toEqual([{ start: 0, text: "你好" }]);
    const form = request?.body as FormData;
    const file = form.get("file");
    expect(file).toBeInstanceOf(Blob);
    expect((file as Blob).type).toBe("audio/webm;codecs=opus");
    expect((file as File).name).toBe("voice.webm");
  });

  it("returns the fixed transcript in fake mode without a provider", async () => {
    let fetched = false;
    const result = await transcribeAudio({
      fetch: async () => {
        fetched = true;
        return Response.json({ text: "unexpected" });
      },
      getConfig: () => undefined,
      fake: true,
    }, Buffer.from("audio"));
    expect(result).toEqual(FIXTURE_TRANSCRIPT);
    expect(fetched).toBe(false);
    expect(TRANSCRIBE_MAX_BYTES).toBe(25 * 1024 * 1024);
  });
});
