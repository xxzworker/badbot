import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import type { HostInput, HostProfile, HostView } from "@pibot/protocol";
import { api, ApiRequestError } from "../../api/index.js";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  IconButton,
  Modal,
  SettingsGroup,
  TextInput,
  TextArea,
  Select,
  useConfirm,
  useToast,
  cx,
} from "../../ui/index.js";
import { copyText } from "../../utils/clipboard.js";

interface MachineFormState {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  dir: string;
  privateKey: string;
  password: string;
  /** HostView.id to go through; "" = connect directly */
  via: string;
}

function emptyForm(): MachineFormState {
  return {
    id: "",
    name: "",
    host: "",
    port: 22,
    user: "root",
    dir: "~",
    privateKey: "",
    password: "",
    via: "",
  };
}

function formFromHost(host: HostView): MachineFormState {
  return {
    id: host.id,
    name: host.name,
    host: host.host,
    port: host.port ?? 22,
    user: host.user,
    dir: host.dir || "~",
    privateKey: "",
    password: "",
    via: host.via ?? "",
  };
}

/**
 * The machine in a few words: what it is, whether the coding agents can be used from here, and
 * a full disk. Tools and architecture are for the bot, not the owner.
 */
export function profileParts(profile: HostProfile): string[] {
  const agent = (name: string, loggedIn: boolean | undefined): string[] =>
    loggedIn === undefined ? [] : [`${name} ${loggedIn ? "已登录" : "未登录"}`];
  const freeGb = profile.freeBytes === undefined ? undefined : Math.round(profile.freeBytes / 1024 ** 3);
  return [
    profile.os,
    ...(profile.gpu === undefined ? [] : [profile.gpu]),
    ...agent("Claude Code", profile.claude),
    ...agent("Codex", profile.codex),
    ...(freeGb !== undefined && freeGb < 10 ? [`磁盘只剩 ${String(freeGb)} GB`] : []),
  ];
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

interface MachinesSectionProps {
  initialHosts?: HostView[];
  initialPublicKey?: string;
  initialLoading?: boolean;
  onHostsLoaded?: (hosts: HostView[]) => void;
  /** Hide the group title when rendered inside the dedicated 远程电脑 settings page. */
  standalone?: boolean;
}

import { useBranding } from "../../branding/BrandingContext.js";

export const MachinesSection: React.FC<MachinesSectionProps> = ({
  initialHosts,
  initialPublicKey,
  initialLoading,
  onHostsLoaded,
  standalone = false,
}) => {
  const branding = useBranding();
  const toast = useToast();
  const confirm = useConfirm();

  const [hosts, setHosts] = useState<HostView[]>(initialHosts ?? []);
  const [publicKey, setPublicKey] = useState<string>(initialPublicKey ?? "");
  const [loading, setLoading] = useState(initialLoading ?? !initialHosts);
  const [error, setError] = useState<string | null>(null);

  // Form modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostView | null>(null);
  const [form, setForm] = useState<MachineFormState>(emptyForm());
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // One hop: only a machine that connects directly can be gone through, and one others go through stays direct.
  const jumpHosts = editingHost !== null && hosts.some((item) => item.via === editingHost.id)
    ? []
    : hosts.filter((item) => item.via === undefined && item.id !== editingHost?.id);
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);

  // Connection testing state
  const [testingId, setTestingId] = useState<string | null>(null);
  const [retrustHosts, setRetrustHosts] = useState<Set<string>>(new Set());

  // Copy state
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  const loadHosts = async () => {
    try {
      const res = await api.getHosts();
      setHosts(res.hosts || []);
      setPublicKey(res.publicKey || "");
      setError(null);
      onHostsLoaded?.(res.hosts || []);
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && err.status === 404) {
        // Backend /hosts route not yet available (graceful 404)
        setHosts([]);
        setPublicKey("");
        onHostsLoaded?.([]);
      } else {
        setError(err instanceof Error ? err.message : "无法加载远程电脑配置");
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadHosts();
  }, []);

  const readyCommand = `mkdir -p ~/.ssh && echo '${publicKey || "<key>"}' >> ~/.ssh/authorized_keys`;

  const handleCopyCommand = () => {
    void copyText(readyCommand).then((copied) => {
      if (!copied) {
        toast.error("复制失败");
        return;
      }
      setCopiedCmd(true);
      toast.success("配置命令已复制");
      setTimeout(() => setCopiedCmd(false), 2000);
    });
  };

  const handleCopyKey = () => {
    if (!publicKey) return;
    void copyText(publicKey).then((copied) => {
      if (!copied) {
        toast.error("复制失败");
        return;
      }
      setCopiedKey(true);
      toast.success("公钥已复制");
      setTimeout(() => setCopiedKey(false), 2000);
    });
  };

  const openAddModal = () => {
    setEditingHost(null);
    setForm(emptyForm());
    setFieldErrors({});
    setShowAdvanced(false);
    setIdManuallyEdited(false);
    setModalOpen(true);
  };

  const openEditModal = (host: HostView) => {
    setEditingHost(host);
    setForm(formFromHost(host));
    setFieldErrors({});
    setShowAdvanced(false);
    setIdManuallyEdited(true);
    setModalOpen(true);
  };

  const handleNameChange = (name: string) => {
    setForm((prev) => {
      const next = { ...prev, name };
      if (!editingHost && !idManuallyEdited) {
        next.id = slugify(name);
      }
      return next;
    });
    if (fieldErrors.name) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next.name;
        return next;
      });
    }
  };

  const handleIdChange = (id: string) => {
    setIdManuallyEdited(true);
    setForm((prev) => ({ ...prev, id }));
    if (fieldErrors.id) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next.id;
        return next;
      });
    }
  };

  const handleSave = async () => {
    const errors: Record<string, string> = {};
    const nameTrimmed = form.name.trim();
    const idTrimmed = form.id.trim().toLowerCase();
    const hostTrimmed = form.host.trim();
    const userTrimmed = form.user.trim();

    if (!nameTrimmed) {
      errors.name = "请输入电脑名称";
    }
    if (!editingHost) {
      if (!idTrimmed) {
        errors.id = "请输入电脑标识 ID";
      } else if (!/^[a-z0-9-]{1,32}$/.test(idTrimmed)) {
        errors.id = "电脑 ID 必须是 1-32 位小写字母、数字或连字符";
      }
    }
    if (!hostTrimmed) {
      errors.host = "请输入服务器地址";
    }
    if (!userTrimmed) {
      errors.user = "请输入用户名";
    }
    if (!form.port || form.port < 1 || form.port > 65535) {
      errors.port = "端口号必须在 1-65535 之间";
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setSaving(true);
    setFieldErrors({});

    const input: HostInput = {
      id: editingHost ? editingHost.id : idTrimmed,
      name: nameTrimmed,
      host: hostTrimmed,
      port: Number(form.port) || 22,
      user: userTrimmed,
      dir: form.dir.trim() || "~",
      via: form.via || null,
    };
    if (form.password) {
      input.password = form.password;
    } else if (form.privateKey.trim()) {
      input.privateKey = form.privateKey.trim();
    }

    try {
      let saved: HostView;
      if (editingHost) {
        saved = await api.updateHost(editingHost.id, input);
        setHosts((prev) => prev.map((h) => (h.id === saved.id ? saved : h)));
      } else {
        saved = await api.createHost(input);
        setHosts((prev) => [...prev, saved]);
      }
      setModalOpen(false);
      onHostsLoaded?.(hosts);
      // The key was just installed with the password, so the connection should work now.
      if (input.password) void handleTest(saved);
      else toast.success(editingHost ? "电脑配置已更新" : "电脑已添加");
    } catch (err: unknown) {
      if (err instanceof ApiRequestError) {
        if (err.fields) {
          setFieldErrors(err.fields);
        } else if (err.status === 409) {
          setFieldErrors({ id: "电脑标识 ID 已存在，请更换" });
        } else {
          toast.error(err.message);
        }
      } else {
        toast.error(err instanceof Error ? err.message : "保存电脑配置失败");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (host: HostView) => {
    setTestingId(host.id);
    try {
      const res = await api.testHost(host.id);
      setHosts((prev) => prev.map((h) => (h.id === host.id ? res.host : h)));
      toast.success(res.message);

      // Check if fingerprint changed
      const msg = res.message.toLowerCase();
      if (
        msg.includes("指纹") ||
        msg.includes("fingerprint") ||
        msg.includes("重新信任") ||
        msg.includes("host key")
      ) {
        setRetrustHosts((prev) => new Set(prev).add(host.id));
      } else {
        setRetrustHosts((prev) => {
          const next = new Set(prev);
          next.delete(host.id);
          return next;
        });
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "连接测试失败");
    } finally {
      setTestingId(null);
    }
  };

  const handleRetrust = async (host: HostView) => {
    const ok = await confirm({
      title: "重新信任此电脑？",
      description: "服务器主机指纹已发生变更。如果目标服务器近期重装或更换了密钥，请确认重新信任。",
      confirmLabel: "重新信任",
      danger: true,
    });
    if (!ok) return;

    setTestingId(host.id);
    try {
      const res = await api.testHost(host.id, { resetHostKey: true });
      setHosts((prev) => prev.map((h) => (h.id === host.id ? res.host : h)));
      toast.success(res.message);
      setRetrustHosts((prev) => {
        const next = new Set(prev);
        next.delete(host.id);
        return next;
      });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "重新信任测试失败");
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (host: HostView) => {
    const ok = await confirm({
      title: `删除电脑「${host.name}」？`,
      description: "删除后，配置了此电脑的助手将无法通过 SSH 执行命令与读写文件。",
      confirmLabel: "删除电脑",
      danger: true,
    });
    if (!ok) return;

    try {
      await api.deleteHost(host.id);
      setHosts((prev) => prev.filter((h) => h.id !== host.id));
      toast.success("电脑已删除");
      onHostsLoaded?.(hosts.filter((h) => h.id !== host.id));
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && err.status === 409) {
        toast.error("有机器人正在使用这台电脑");
      } else {
        toast.error(err instanceof Error ? err.message : "删除电脑失败");
      }
    }
  };

  return (
    <div className={cx("machines-settings-section", standalone && "is-standalone")}>
      <SettingsGroup
        {...(standalone ? {} : { title: "远程电脑", description: "助手可以通过 SSH 在这些电脑上干活。" })}
        actions={
          <Button icon={Plus} size="sm" variant={standalone ? "primary" : "secondary"} onClick={openAddModal}>
            添加电脑
          </Button>
        }
      >
        {error && (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}

        {loading ? (
          <div className="list-skeleton">
            <div className="skeleton-row">
              <div className="skeleton-avatar" />
              <div className="skeleton-content">
                <div className="skeleton-line is-title" />
                <div className="skeleton-line is-sub" />
              </div>
            </div>
          </div>
        ) : hosts.length === 0 ? (
          <EmptyState
            compact
            title="还没有远程电脑"
            description="添加一台电脑后，助手可以通过 SSH 在上面运行命令、读写文件。"
          />
        ) : (
          <div className="machine-cards-list">
            {hosts.map((host) => {
              const isTesting = testingId === host.id;
              const statusTone =
                host.status === "ok"
                  ? "success"
                  : host.status === "error"
                  ? "danger"
                  : "neutral";
              const statusLabel =
                host.status === "ok"
                  ? "已连接"
                  : host.status === "error"
                  ? `连接失败${host.error ? ` · ${host.error}` : ""}`
                  : "未检测";

              const showRetrust =
                retrustHosts.has(host.id) ||
                (host.status === "error" &&
                  (host.error?.includes("指纹") ||
                    host.error?.includes("fingerprint") ||
                    host.error?.includes("重新信任")));

              return (
                <div key={host.id} className="machine-item-row">
                  <div className="machine-item-head">
                    <div className="machine-item-info">
                      <div className="machine-item-name-row">
                        <Server size={16} className="machine-item-icon" aria-hidden="true" />
                        <strong className="machine-item-name">{host.name}</strong>
                        <Badge tone={statusTone} dot>
                          {statusLabel}
                        </Badge>
                      </div>
                      <div className="machine-item-meta">
                        <span className="machine-item-address">
                          {host.user}@{host.host}:{host.port}
                        </span>
                        <span className="machine-item-dir">工作目录: {host.dir}</span>
                        {host.via && <span>经由 {hosts.find((item) => item.id === host.via)?.name ?? host.via}</span>}
                        {host.fingerprint && (
                          <span className="machine-item-fingerprint" title={host.fingerprint}>
                            指纹: {host.fingerprint}
                          </span>
                        )}
                      </div>
                      {host.profile && (
                        <div className="machine-item-meta">
                          {profileParts(host.profile).map((part) => <span key={part} className="machine-item-fact">{part}</span>)}
                        </div>
                      )}
                    </div>

                    <div className="machine-item-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={RefreshCw}
                        loading={isTesting}
                        onClick={() => void handleTest(host)}
                      >
                        测试连接
                      </Button>

                      {showRetrust && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void handleRetrust(host)}
                        >
                          重新信任
                        </Button>
                      )}

                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Pencil}
                        onClick={() => openEditModal(host)}
                      >
                        编辑
                      </Button>

                      <Button
                        size="sm"
                        variant="danger-ghost"
                        icon={Trash2}
                        onClick={() => void handleDelete(host)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SettingsGroup>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingHost ? "编辑电脑" : "添加电脑"}
        description="让助手通过 SSH 在这台电脑上运行命令、读写文件。"
        footer={
          <>
            <Button onClick={() => setModalOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void handleSave()}
            >
              {editingHost ? "保存更改" : "添加电脑"}
            </Button>
          </>
        }
      >
        <div className="settings-form-stack">
          <Field label="名称" error={fieldErrors.name}>
            {(id) => (
              <TextInput
                id={id}
                value={form.name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="例如：生产服务器 或 阿里云ECS"
              />
            )}
          </Field>

          <Field
            label="标识 ID"
            hint={
              editingHost
                ? "电脑标识创建后不可修改"
                : "1-32 位小写字母、数字或连字符，自动从名称生成"
            }
            error={fieldErrors.id}
          >
            {(id, describedBy) => (
              <TextInput
                id={id}
                value={form.id}
                disabled={!!editingHost}
                onChange={(e) => handleIdChange(e.target.value)}
                aria-describedby={describedBy}
                placeholder="例如：aliyun-ecs"
              />
            )}
          </Field>

          <div className="settings-form-row-2">
            <Field label="地址" error={fieldErrors.host}>
              {(id) => (
                <TextInput
                  id={id}
                  value={form.host}
                  onChange={(e) => {
                    setForm((prev) => ({ ...prev, host: e.target.value }));
                    if (fieldErrors.host) {
                      setFieldErrors((prev) => {
                        const next = { ...prev };
                        delete next.host;
                        return next;
                      });
                    }
                  }}
                  placeholder="例如：192.168.1.100 或 example.com"
                />
              )}
            </Field>

            <Field label="端口" error={fieldErrors.port}>
              {(id) => (
                <TextInput
                  id={id}
                  type="number"
                  value={String(form.port)}
                  onChange={(e) => {
                    setForm((prev) => ({ ...prev, port: Number(e.target.value) || 22 }));
                    if (fieldErrors.port) {
                      setFieldErrors((prev) => {
                        const next = { ...prev };
                        delete next.port;
                        return next;
                      });
                    }
                  }}
                  placeholder="22"
                />
              )}
            </Field>
          </div>

          <div className="settings-form-row-2">
            <Field label="用户名" error={fieldErrors.user}>
              {(id) => (
                <TextInput
                  id={id}
                  value={form.user}
                  onChange={(e) => {
                    setForm((prev) => ({ ...prev, user: e.target.value }));
                    if (fieldErrors.user) {
                      setFieldErrors((prev) => {
                        const next = { ...prev };
                        delete next.user;
                        return next;
                      });
                    }
                  }}
                  placeholder="例如：root 或 ubuntu"
                />
              )}
            </Field>

            <Field label="工作目录" hint="默认 ~（用户主目录）">
              {(id) => (
                <TextInput
                  id={id}
                  value={form.dir}
                  onChange={(e) => setForm((prev) => ({ ...prev, dir: e.target.value }))}
                  placeholder="~"
                />
              )}
            </Field>
          </div>

          <Field
            label="登录密码"
            hint={
              editingHost
                  ? `留空则不变；填写后会重新装一次 ${branding.name} 的公钥`
                  : `只用一次：${branding.name} 用它装上自己的公钥，之后用密钥登录，不保存密码`
            }
            error={fieldErrors.password}
          >
            {(id, describedBy) => (
              <TextInput
                id={id}
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => {
                  setForm((prev) => ({ ...prev, password: e.target.value }));
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => {
                      const next = { ...prev };
                      delete next.password;
                      return next;
                    });
                  }
                }}
                aria-describedby={describedBy}
                placeholder={editingHost ? "留空则不变" : "已加好公钥可留空"}
              />
            )}
          </Field>

          <div className="machine-advanced-toggle">
            <button
              type="button"
              className="settings-more-toggle"
              onClick={() => setShowAdvanced(!showAdvanced)}
              aria-expanded={showAdvanced}
            >
              <ChevronRight size={14} aria-hidden="true" className={showAdvanced ? "is-open" : undefined} />
              <span>高级设置</span>
            </button>
          </div>

          {showAdvanced && (
            <>
              <div className="machine-pubkey-command-row">
                <div className="machine-pubkey-cmd-label">
                  不想填密码：把 {branding.name} 的公钥加到那台电脑的 ~/.ssh/authorized_keys（所有电脑共用这一把）：
                </div>
                <div className="machine-pubkey-cmd-wrapper">
                  <pre className="machine-pubkey-cmd-pre">
                    <code>{publicKey || "公钥加载中…"}</code>
                  </pre>
                  <IconButton
                    icon={copiedKey ? Check : Copy}
                    label={copiedKey ? "已复制公钥" : "复制公钥"}
                    size="sm"
                    variant="ghost"
                    onClick={handleCopyKey}
                    disabled={!publicKey}
                  />
                </div>
                <div className="machine-pubkey-cmd-label">
                  或者在那台电脑上运行：
                </div>
                <div className="machine-pubkey-cmd-wrapper">
                  <pre className="machine-pubkey-cmd-pre">
                    <code>{readyCommand}</code>
                  </pre>
                  <IconButton
                    icon={copiedCmd ? Check : Copy}
                    label={copiedCmd ? "已复制配置命令" : "复制配置命令"}
                    size="sm"
                    variant="ghost"
                    onClick={handleCopyCommand}
                    disabled={!publicKey}
                  />
                </div>
              </div>
              {jumpHosts.length > 0 && (
                <Field label="经由" hint="连不上的内网机器：先连上这台，再从它跳过去">
                  {(id, describedBy) => (
                    <Select
                      id={id}
                      value={form.via}
                      onChange={(e) => setForm((prev) => ({ ...prev, via: e.target.value }))}
                      aria-describedby={describedBy}
                    >
                      <option value="">直接连接</option>
                      {jumpHosts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </Select>
                  )}
                </Field>
              )}
              <Field
                label="私钥（可选）"
                  hint={`留空则使用上面那把 ${branding.name} 自带密钥；只有想让这台电脑用别的钥匙时才粘贴私钥`}
              >
                {(id, describedBy) => (
                  <TextArea
                    id={id}
                    rows={4}
                    value={form.privateKey}
                    onChange={(e) => setForm((prev) => ({ ...prev, privateKey: e.target.value }))}
                    aria-describedby={describedBy}
                    placeholder={`留空则使用 ${branding.name} 自带密钥`}
                  />
                )}
              </Field>
            </>
          )}
        </div>
      </Modal>
    </div>
  );
};
