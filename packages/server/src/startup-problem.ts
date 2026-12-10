import { InstanceLockError } from "./runtime/instance-lock.js";

function errorField(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}

/**
 * What to print instead of a stack trace when startup fails for a reason the owner can fix,
 * otherwise undefined. These two are what a second `pnpm start` runs into.
 */
export function startupProblem(error: unknown): string | undefined {
  if (error instanceof InstanceLockError) {
    return `${error.message}。同一个数据目录只能运行一个 BadBot：先停掉它，或用 PIBOT_DATA_DIR 指定另一个目录。\n`;
  }
  if (errorField(error, "code") === "EADDRINUSE") {
    const port = errorField(error, "port");
    const shown = typeof port === "number" ? String(port) : "";
    return `端口 ${shown} 已被占用，可能已经有一个 BadBot 在运行。换个端口启动：PIBOT_PORT=8790 pnpm start\n`;
  }
  return undefined;
}
