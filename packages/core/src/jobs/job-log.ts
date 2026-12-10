import { createWriteStream, statSync, type WriteStream } from "node:fs";
import { open } from "node:fs/promises";

/** A job log stops growing here; the newest output is still kept and added at the end. */
export const JOB_LOG_MAX_BYTES = 64 * 1024 * 1024;
/** Newest output kept in memory once a log hit its cap. */
export const JOB_LOG_TAIL_BYTES = 256 * 1024;

function megabytes(bytes: number): string {
  return `${String(Math.max(1, Math.round(bytes / (1024 * 1024))))} MB`;
}

/**
 * Append-only job log with a size cap. Past the cap the middle is dropped: the start (what the
 * command was doing) and the newest output (how it ended) are what a reader needs. A write error
 * (disk full, log dir removed) turns the log off instead of throwing out of the job.
 */
export class JobLog {
  private readonly stream: WriteStream;
  private written: number;
  private skipped = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private broken = false;
  private closed: Promise<void> | undefined;

  constructor(
    readonly path: string,
    private readonly maxBytes = JOB_LOG_MAX_BYTES,
  ) {
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      // A new log.
    }
    this.written = size;
    this.stream = createWriteStream(path, { flags: "a" });
    this.stream.on("error", () => {
      this.broken = true;
    });
  }

  write(chunk: Buffer): void {
    if (this.closed !== undefined || this.broken || chunk.length === 0) return;
    // What still fits goes into the head, so a first chunk bigger than the cap keeps its start.
    const room = Math.max(0, this.maxBytes - this.written);
    if (room > 0) {
      const head = chunk.subarray(0, room);
      this.written += head.length;
      this.stream.write(head);
    }
    const rest = chunk.subarray(room);
    if (rest.length === 0) return;
    this.skipped += rest.length;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes - (this.tail[0]?.length ?? 0) >= JOB_LOG_TAIL_BYTES && this.tail.length > 1) {
      this.tailBytes -= this.tail.shift()?.length ?? 0;
    }
  }

  /** Flush, adding the newest output after a note when the cap cut the middle out. */
  close(): Promise<void> {
    this.closed ??= new Promise<void>((resolve) => {
      if (this.skipped > 0 && !this.broken) {
        const dropped = Math.max(0, this.skipped - this.tailBytes);
        this.stream.write(`\n…（日志超过 ${megabytes(this.maxBytes)}，中间省略了 ${megabytes(dropped)}）…\n`);
        for (const chunk of this.tail) this.stream.write(chunk);
      }
      this.tail = [];
      this.stream.end(() => resolve());
      // A broken stream may never call back.
      if (this.broken) resolve();
    });
    return this.closed;
  }
}

/** The last `bytes` of a file as text (the whole file when smaller); "" when it cannot be read. */
export async function readTail(path: string, bytes: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, Math.max(0, Math.trunc(bytes)));
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    // A cut in the middle of a line (or of a UTF-8 sequence) is not a line.
    if (length < size) {
      const newline = text.indexOf("\n");
      return newline < 0 ? text : text.slice(newline + 1);
    }
    return text;
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}
