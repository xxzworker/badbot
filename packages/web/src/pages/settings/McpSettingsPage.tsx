import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  MoreHorizontal,
  Pencil,
  Plug,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { McpPreset, McpServerInput, McpServerView } from "@pibot/protocol";
import { ApiRequestError, api } from "../../api/index.js";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  IconButton,
  Modal,
  Segmented,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  Switch,
  TextInput,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import { copyText } from "../../utils/clipboard.js";
import { mcpStatus as statusFor } from "../../utils/mcpStatus.js";
import { emptyForm, formFromServer, switchInput, toInput, type McpFormState } from "./mcpForm.js";
import { SettingsLoadError } from "./SettingsShared.js";

function fieldErrorsFrom(reason: unknown): Record<string, string> {
  if (!(reason instanceof ApiRequestError) || reason.fields === undefined) {
    return {};
  }
  return reason.fields;
}

export const McpSettingsPage: React.FC = () => {
  const confirm = useConfirm();
  const toast = useToast();
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [presets, setPresets] = useState<McpPreset[]>([]);
  const [addingPresetId, setAddingPresetId] = useState<string | null>(null);
  const [copiedHintServer, setCopiedHintServer] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<McpFormState | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [menuName, setMenuName] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [serverResult, presetResult] = await Promise.all([
        api.getMcpServers(),
        api.getMcpPresets().catch((err: unknown) => {
          if (err instanceof ApiRequestError && err.status === 404) return { presets: [] };
          return { presets: [] };
        }),
      ]);
      setServers(serverResult.servers || []);
      setPresets(presetResult.presets || []);
      setError(null);
      setLoadError(null);
    } catch (reason) {
      setLoadError(
        reason instanceof Error ? reason.message : "无法加载 连接器",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (menuName === null) return;
    const close = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".mcp-server-card__actions")) return;
      setMenuName(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menuName]);

  const handleAddPreset = async (preset: McpPreset) => {
    setAddingPresetId(preset.id);
    try {
      const created = await api.createMcpServer(preset.input);
      setServers((current) => [...current, created]);
      toast.success(`已添加「${preset.name}」连接器`);
    } catch (reason) {
      toast.error(
        reason instanceof Error ? reason.message : "添加连接器失败"
      );
    } finally {
      setAddingPresetId(null);
    }
  };

  const handleCopyHint = (hint: string, serverName: string) => {
    void copyText(hint).then((copied) => {
      if (!copied) {
        toast.error("复制失败");
        return;
      }
      setCopiedHintServer(serverName);
      toast.success("配置说明已复制");
      setTimeout(() => setCopiedHintServer(null), 2000);
    });
  };

  const updateServer = async (
    name: string,
    input: McpServerInput,
  ): Promise<McpServerView | null> => {
    setBusyName(name);
    try {
      const updated = await api.request<McpServerView>(
        "/mcp/servers/" + encodeURIComponent(name),
        {
          method: "PUT",
          body: JSON.stringify(input),
        },
      );
      setServers((current) =>
        current.map((server) => (server.name === name ? updated : server)),
      );
      return updated;
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "更新 连接器失败",
      );
      return null;
    } finally {
      setBusyName(null);
    }
  };

  const save = async () => {
    if (form === null) return;
    setSaving(true);
    setFieldErrors({});
    setError(null);
    try {
      const input = toInput(form);
      const endpoint = form.originalName
        ? "/mcp/servers/" + encodeURIComponent(form.originalName)
        : "/mcp/servers";
      const saved = await api.request<McpServerView>(endpoint, {
        method: form.originalName ? "PUT" : "POST",
        body: JSON.stringify(input),
      });
      setServers((current) =>
        form.originalName
          ? current.map((server) =>
              server.name === form.originalName ? saved : server,
            )
          : [...current, saved],
      );
      setForm(null);
      toast.success("连接器已保存");
    } catch (reason) {
      const nextFieldErrors = fieldErrorsFrom(reason);
      setFieldErrors(nextFieldErrors);
      if (Object.keys(nextFieldErrors).length === 0) {
        setError(
          reason instanceof Error ? reason.message : "保存 连接器失败",
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const toggleServer = async (server: McpServerView, enabled: boolean) => {
    const updated = await updateServer(server.name, switchInput(server, enabled));
    if (updated)
      toast.success(enabled ? "连接器已启用" : "连接器已停用");
  };

  const restartServer = async (server: McpServerView) => {
    setBusyName(server.name);
    setMenuName(null);
    try {
      const updated = await api.request<McpServerView>(
        "/mcp/servers/" + encodeURIComponent(server.name) + "/restart",
        { method: "POST" },
      );
      setServers((current) =>
        current.map((item) => (item.name === server.name ? updated : item)),
      );
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "重启 连接器失败",
      );
    } finally {
      setBusyName(null);
    }
  };

  const deleteServer = async (server: McpServerView) => {
    const ok = await confirm({
      title: "删除连接器「" + server.name + "」？",
      description: "删除后，助手将无法继续使用此连接器提供的工具。",
      confirmLabel: "删除连接器",
      danger: true,
    });
    if (!ok) return;
    setBusyName(server.name);
    setMenuName(null);
    try {
      await api.request<void>(
        "/mcp/servers/" + encodeURIComponent(server.name),
        { method: "DELETE" },
      );
      setServers((current) =>
        current.filter((item) => item.name !== server.name),
      );
      toast.success("连接器已删除");
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "删除 连接器失败",
      );
    } finally {
      setBusyName(null);
    }
  };

  const updateForm = <K extends keyof McpFormState>(
    key: K,
    value: McpFormState[K],
  ) => setForm((current) => (current ? { ...current, [key]: value } : current));

  if (loading) {
    return (
      <div className="settings-content">
        <div className="settings-loading">正在加载 连接器…</div>
      </div>
    );
  }

  if (loadError !== null) {
    return <div className="settings-content"><SettingsLoadError message={loadError} onRetry={() => void load()} /></div>;
  }

  const pairLabel = form?.type === "remote" ? "请求头" : "环境变量";

  return (
    <div className="settings-content">
      <SettingsHeader
        title="连接器"
        actions={
          <Button
            variant="primary"
            icon={Plug}
            onClick={() => {
              setFieldErrors({});
              setForm(emptyForm());
            }}
          >
            添加连接器
          </Button>
        }
      />

      {presets.length > 0 && (
        <SettingsGroup title="常用连接器" className="mcp-presets-group">
          {presets.map((preset) => {
            const alreadyAdded = servers.some((s) => s.name === preset.input.name);
            return (
              <SettingsRow
                key={preset.id}
                className="mcp-preset-row"
                label={preset.name}
                description={preset.description}
              >
                {alreadyAdded ? (
                  <Badge tone="success">已添加</Badge>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={addingPresetId === preset.id}
                    onClick={() => void handleAddPreset(preset)}
                  >
                    添加
                  </Button>
                )}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}

      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      {servers.length === 0 ? (
        <SettingsGroup title="已添加的连接器">
          <EmptyState
            icon={Plug}
            title="还没有连接器"
            description="用右上角「添加连接器」接入本地命令或远程地址。"
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup title="已添加的连接器">
          <div className="mcp-list">
            {servers.map((server) => {
            const status = statusFor(server);
            const isExpanded = expanded.has(server.name);
            const isBusy = busyName === server.name;
            const matchingPreset = presets.find(
              (p) => p.input.name === server.name || p.id === server.name
            );
            const showSetupHint = matchingPreset?.setupHint && server.status !== "ready";

            return (
              <section className="mcp-server-card" key={server.name}>
                <div className="mcp-server-card__head">
                  <button
                    type="button"
                    className="mcp-server-card__toggle"
                    aria-expanded={isExpanded}
                    onClick={() =>
                      setExpanded((current) => {
                        const next = new Set(current);
                        if (isExpanded) next.delete(server.name);
                        else next.add(server.name);
                        return next;
                      })
                    }
                  >
                    <ChevronRight
                      size={16}
                      aria-hidden="true"
                      className={isExpanded ? "is-open" : undefined}
                    />
                    <span>
                      <strong>{server.name}</strong>
                      <Badge tone={status.tone} dot>
                        {status.label}
                      </Badge>
                    </span>
                  </button>
                  <div className="mcp-server-card__actions">
                    <Switch
                      checked={server.enabled}
                      disabled={isBusy}
                      onChange={(enabled) => void toggleServer(server, enabled)}
                      label={"启用 " + server.name}
                    />
                    <IconButton
                      icon={MoreHorizontal}
                      label={server.name + " 操作"}
                      active={menuName === server.name}
                      onClick={() =>
                        setMenuName((current) =>
                          current === server.name ? null : server.name,
                        )
                      }
                    />
                    {menuName === server.name && (
                      <div className="mcp-server-menu">
                        <Button
                          size="sm"
                          icon={Pencil}
                          onClick={() => {
                            setFieldErrors({});
                            setForm(formFromServer(server));
                            setMenuName(null);
                          }}
                        >
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          icon={RefreshCw}
                          loading={isBusy}
                          onClick={() => void restartServer(server)}
                        >
                          重启
                        </Button>
                        <Button
                          size="sm"
                          variant="danger-ghost"
                          icon={Trash2}
                          onClick={() => void deleteServer(server)}
                        >
                          删除
                        </Button>
                      </div>
                    )}
                  </div>
                </div>

                {showSetupHint && (
                  <div className="mcp-setup-hint-box">
                    <div className="mcp-setup-hint-content">
                      <span className="mcp-setup-hint-label">配置提示：</span>
                      <code className="mcp-setup-hint-code">{matchingPreset.setupHint}</code>
                    </div>
                    <IconButton
                      icon={copiedHintServer === server.name ? Check : Copy}
                      label="复制配置说明"
                      size="sm"
                      variant="ghost"
                      onClick={() => handleCopyHint(matchingPreset.setupHint!, server.name)}
                    />
                  </div>
                )}
                {isExpanded && (
                  <div className="mcp-tool-list">
                    {server.tools.length === 0 ? (
                      <p className="settings-muted">暂无可用工具。</p>
                    ) : (
                      server.tools.map((tool) => (
                        <div className="mcp-tool-row" key={tool.name}>
                          <div>
                            <strong>{tool.name}</strong>
                            <p>{tool.description}</p>
                          </div>
                          <Badge>{tool.readOnly ? "只读" : "需确认"}</Badge>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </section>
            );
          })}
          </div>
        </SettingsGroup>
      )}
      <Modal
        open={form !== null}
        onClose={() => {
          if (!saving) setForm(null);
        }}
        title={form?.originalName ? "编辑连接器" : "添加连接器"}
        footer={
          <>
            <Button disabled={saving} onClick={() => setForm(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void save()}
            >
              保存
            </Button>
          </>
        }
      >
        {form && (
          <div className="settings-form-stack mcp-form">
            <Field label="名称" error={fieldErrors.name}>
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  value={form.name}
                  onChange={(event) => updateForm("name", event.target.value)}
                  aria-describedby={describedBy}
                  placeholder="例如：filesystem"
                />
              )}
            </Field>
            <Segmented
              label="服务器类型"
              value={form.type}
              onChange={(value) => updateForm("type", value)}
              options={[
                { value: "local", label: "本地命令" },
                { value: "remote", label: "远程地址" },
              ]}
            />
            {form.type === "local" ? (
              <Field
                label="命令"
                hint={
                  '支持带引号的参数，例如 npx -y server-filesystem "/data/workspace"。'
                }
                error={fieldErrors.command}
              >
                {(id, describedBy) => (
                  <TextInput
                    id={id}
                    value={form.command}
                    onChange={(event) =>
                      updateForm("command", event.target.value)
                    }
                    aria-describedby={describedBy}
                    placeholder="npx -y @modelcontextprotocol/server-filesystem /data/workspace"
                  />
                )}
              </Field>
            ) : (
              <Field label="远程地址" error={fieldErrors.url}>
                {(id, describedBy) => (
                  <TextInput
                    id={id}
                    type="url"
                    value={form.url}
                    onChange={(event) => updateForm("url", event.target.value)}
                    aria-describedby={describedBy}
                    placeholder="https://example.com/mcp"
                  />
                )}
              </Field>
            )}
            {/* A remote server sends these pairs as request headers, a local one as its environment. */}
            <div className="mcp-env-fields">
              <div className="mcp-env-fields__head">
                <div>
                  <strong>{pairLabel}</strong>
                  <p>编辑时留空表示保留已有值。</p>
                </div>
                <Button
                  size="sm"
                  onClick={() =>
                    updateForm("env", [...form.env, { key: "", value: "" }])
                  }
                >
                  {form.type === "remote" ? "添加请求头" : "添加变量"}
                </Button>
              </div>
              {form.env.map((row, index) => (
                <div className="mcp-env-row" key={index}>
                  <TextInput
                    aria-label={pairLabel + "名 " + (index + 1)}
                    value={row.key}
                    onChange={(event) => {
                      const env = [...form.env];
                      env[index] = { ...row, key: event.target.value };
                      updateForm("env", env);
                    }}
                    placeholder={form.type === "remote" ? "例如 Authorization" : "名称"}
                  />
                  <TextInput
                    aria-label={pairLabel + "值 " + (index + 1)}
                    type="password"
                    value={row.value}
                    onChange={(event) => {
                      const env = [...form.env];
                      env[index] = { ...row, value: event.target.value };
                      updateForm("env", env);
                    }}
                    placeholder={row.key ? "留空以保留" : "值"}
                  />
                  <IconButton
                    icon={Trash2}
                    label={"移除" + pairLabel + " " + (index + 1)}
                    onClick={() =>
                      updateForm(
                        "env",
                        form.env.filter((_, itemIndex) => itemIndex !== index),
                      )
                    }
                  />
                </div>
              ))}
            </div>
            <SettingsRow label="启用">
              <Switch
                checked={form.enabled}
                onChange={(value) => updateForm("enabled", value)}
                label="启用连接器"
              />
            </SettingsRow>
            <SettingsRow
              label="可信"
              description="跳过此连接器修改类工具的确认。"
            >
              <Switch
                checked={form.trusted}
                onChange={(value) => updateForm("trusted", value)}
                label="设为可信连接器"
              />
            </SettingsRow>
          </div>
        )}
      </Modal>
    </div>
  );
};
