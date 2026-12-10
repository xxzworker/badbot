import React, { useEffect, useRef, useState } from "react";
import { Plug, Search } from "lucide-react";
import type { McpPreset, McpServerView } from "@pibot/protocol";
import { api } from "../api/index.js";
import { Badge, Button, EmptyState, Modal, TextInput } from "../ui/index.js";
import { mcpStatus } from "../utils/mcpStatus.js";

interface ConnectAppsModalProps {
  onClose: () => void;
  onManage: () => void;
}

type Selection = { kind: "preset"; id: string } | { kind: "server"; name: string };

export function ConnectAppsModal({ onClose, onManage }: ConnectAppsModalProps): React.ReactElement {
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [presets, setPresets] = useState<McpPreset[]>([]);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [statusFresh, setStatusFresh] = useState(true);
  const configureRef = useRef<HTMLButtonElement>(null);
  const focusAfterAdd = useRef(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void Promise.all([api.getMcpServers(), api.getMcpPresets()])
      .then(([serverResult, presetResult]) => {
        if (!active) return;
        setServers(serverResult.servers);
        setPresets(presetResult.presets);
        setStatusFresh(true);
      })
      .catch(() => {
        if (active) setError("暂时无法加载连接器，请重试。");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  // The registry has no push event; refresh while the picker is visible, not during a create.
  useEffect(() => {
    if (loading || adding) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void api.getMcpServers().then((result) => {
        if (active) { setServers(result.servers); setStatusFresh(true); }
      }).catch(() => { if (active) setStatusFresh(false); });
    }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [loading, adding]);

  useEffect(() => {
    if (selection?.kind === "server" && focusAfterAdd.current) {
      configureRef.current?.focus();
      focusAfterAdd.current = false;
    }
  }, [selection]);

  const matches = (...values: string[]): boolean => values.join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const matchingPreset = (server: McpServerView): McpPreset | undefined => presets.find((preset) =>
    preset.input.name === server.name &&
    (preset.input.command ?? null) === server.command &&
    (preset.input.url ?? null) === server.url &&
    JSON.stringify(preset.input.args ?? []) === JSON.stringify(server.args),
  );
  const added = servers.filter((server) => {
    const preset = matchingPreset(server);
    return matches(server.name, preset?.name ?? "", preset?.description ?? "");
  });
  const available = presets.filter((preset) =>
    !servers.some((server) => server.name === preset.input.name) &&
    matches(preset.name, preset.description, preset.input.name),
  );
  const selectedServer = selection?.kind === "server" ? servers.find((server) => server.name === selection.name) : undefined;
  const selectedPreset = selection?.kind === "preset"
    ? presets.find((preset) => preset.id === selection.id)
    : selectedServer ? matchingPreset(selectedServer) : undefined;
  const selectedStatus = selectedServer ? statusFresh ? mcpStatus(selectedServer) : { label: "状态未知", tone: "neutral" as const } : undefined;

  const add = async (preset: McpPreset): Promise<void> => {
    setAdding(true);
    setError(null);
    try {
      const created = await api.createMcpServer(preset.input);
      setServers((current) => [...current.filter((server) => server.name !== created.name), created]);
      focusAfterAdd.current = true;
      setSelection({ kind: "server", name: created.name });
    } catch {
      setError("添加连接器失败，请重试。");
    } finally {
      setAdding(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="连接应用" size="lg" className="connect-apps-modal"
      footer={<Button variant="ghost" onClick={onManage}>管理连接器</Button>}>
      <div className="connect-apps-search">
        <Search size={16} aria-hidden="true" />
        <TextInput aria-label="搜索应用" placeholder="搜索应用" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      {loading ? <p role="status">正在加载…</p> : <>
        {error && <div className="connect-apps-error" role="alert">
          <span>{error}</span>
          {servers.length === 0 && presets.length === 0 && <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>重试</Button>}
        </div>}
        {!error && added.length === 0 && available.length === 0 &&
          <EmptyState compact title={query.trim() ? "没有找到匹配的应用" : "还没有连接器"} />}
        {added.length > 0 && <section aria-label="已添加" className="connect-apps-section">
          <h3>已添加 <span>{servers.length}</span></h3>
          <div className="connect-apps-grid">{added.map((server) => {
            const preset = matchingPreset(server);
            const status = mcpStatus(server);
            return <button type="button" className="connect-apps-row" key={server.name}
              aria-expanded={selectedServer?.name === server.name}
              onClick={() => { setSelection({ kind: "server", name: server.name }); setError(null); }}>
              <Plug size={18} aria-hidden="true" />
              <span className="connect-apps-name">{preset?.name ?? server.name}</span>
              <span className="connect-apps-state">{!statusFresh ? "状态未知" : server.enabled ? server.status === "ready" ? "已连接" : server.status === "starting" ? "连接中" : server.status === "error" ? "连接失败" : "未连接" : "未启用"}</span>
              <span className="sr-only">{statusFresh ? status.label : "状态未知"}</span>
            </button>;
          })}</div>
        </section>}
        {available.length > 0 && <section aria-label="可连接" className="connect-apps-section">
          <h3>可连接</h3>
          <div className="connect-apps-grid">{available.map((preset) =>
            <button type="button" className="connect-apps-row" key={preset.id}
              aria-expanded={selection?.kind === "preset" && selection.id === preset.id}
              onClick={() => { setSelection({ kind: "preset", id: preset.id }); setError(null); }}>
              <Plug size={18} aria-hidden="true" />
              <span className="connect-apps-name">{preset.name}</span>
              <span className="connect-apps-action">连接</span>
            </button>,
          )}</div>
        </section>}
        {(selectedServer || selectedPreset) && <section className="connect-apps-detail" aria-label="连接详情">
          <h3>{selectedPreset?.name ?? selectedServer?.name}</h3>
          {selectedPreset && <p>{selectedPreset.description}</p>}
          {selectedStatus && <Badge tone={selectedStatus.tone}>{selectedStatus.label}</Badge>}
          {selectedPreset?.setupHint && selectedServer?.status !== "ready" && <p className="connect-apps-hint">{selectedPreset.setupHint}</p>}
          {selection?.kind === "preset" && selectedPreset &&
            <Button size="sm" loading={adding} onClick={() => void add(selectedPreset)}>添加连接</Button>}
          {selectedServer && <Button ref={configureRef} size="sm" variant="ghost" onClick={onManage}>配置连接器</Button>}
        </section>}
      </>}
    </Modal>
  );
}
