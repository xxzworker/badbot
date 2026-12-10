import type { McpServerView } from "@pibot/protocol";

export function mcpStatus(server: McpServerView): {
  label: string;
  tone: "neutral" | "success" | "warning" | "danger";
} {
  const count =
    server.toolFilter !== null && server.toolFilter !== undefined
      ? server.toolFilter.length
      : server.tools.length;

  if (server.status === "ready") {
    // A server update can rename tools; whitelist entries it no longer has silently do nothing.
    const listed = new Set(server.tools.map((tool) => tool.name));
    const missing = (server.toolFilter ?? []).filter((name) => !listed.has(name));
    if (missing.length > 0) {
      return {
        label: `就绪 · 白名单里 ${missing.length} 个工具已不存在：${missing.join("、")}`,
        tone: "warning",
      };
    }
    return {
      label: `就绪 · 启用 ${count} 个工具`,
      tone: "success",
    };
  }
  if (server.status === "starting") return { label: `启动中 · 启用 ${count} 个工具`, tone: "warning" };
  if (server.status === "error") {
    return {
      label: "错误：" + (server.error ?? "启动失败"),
      tone: "danger",
    };
  }
  return { label: `未启动 · 启用 ${count} 个工具`, tone: "neutral" };
}
