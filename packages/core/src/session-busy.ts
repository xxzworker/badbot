/** Thrown when compact() is refused because a turn is in progress. */
export class SessionBusyError extends Error {
  readonly code = "conflict";

  constructor(message = "机器人正在运行，请先停止后再压缩上下文") {
    super(message);
    this.name = "SessionBusyError";
  }
}
