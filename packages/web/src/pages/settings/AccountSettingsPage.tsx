import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, KeyRound, LogOut, MonitorOff, Trash2 } from "lucide-react";
import type {
  ApiTokenView,
  AuthSessionView,
} from "@pibot/protocol";
import { api } from "../../api/index.js";
import { useAuth } from "../../auth/AuthContext.js";
import { useBranding } from "../../branding/BrandingContext.js";
import { formatTime } from "../../utils/format.js";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Modal,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  TextInput,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import { copyText } from "../../utils/clipboard.js";
import type { TotpEnrollment } from "@pibot/protocol";

export const AccountSettingsPage: React.FC = () => {
  const { logout, profile, reloadAuth } = useAuth();
  const branding = useBranding();
  const minPasswordLength = branding.minPasswordLength;
  // A local owner who came in through the one-time link sets a first password instead.
  const passwordless = profile?.passwordless === true;
  const confirm = useConfirm();
  const toast = useToast();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [sessions, setSessions] = useState<AuthSessionView[]>([]);
  const [tokens, setTokens] = useState<ApiTokenView[]>([]);
  const [loading, setLoading] = useState(true);
  const [tokenLabel, setTokenLabel] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const tokenCreating = useRef(false);
  const [creatingToken, setCreatingToken] = useState(false);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [totpModalOpen, setTotpModalOpen] = useState(false);
  const [totpEnrollment, setTotpEnrollment] = useState<TotpEnrollment | null>(null);
  const [totpPassword, setTotpPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [totpError, setTotpError] = useState<string | null>(null);
  const [totpSaving, setTotpSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [sessionResult, tokenResult, totpResult] = await Promise.all([
        api.getSessions(),
        api.getTokens(),
        api.getTotpStatus(),
      ]);
      setSessions(sessionResult.sessions);
      setTokens(tokenResult.tokens);
      setTotpEnabled(totpResult.enabled);
    } catch (reason) {
      toast.error(
        reason instanceof Error ? reason.message : "无法加载账户信息",
      );
    } finally {
      setLoading(false);
    }
  };

  const closeTotpModal = () => {
    setTotpModalOpen(false);
    setTotpEnrollment(null);
    setTotpPassword("");
    setTotpCode("");
    setTotpError(null);
  };

  const submitTotp = async () => {
    setTotpError(null);
    if (!totpPassword) {
      setTotpError("请输入当前密码");
      return;
    }
    if (totpEnabled && !totpCode) {
      setTotpError("请输入验证码");
      return;
    }
    setTotpSaving(true);
    try {
      if (totpEnabled) {
        await api.disableTotp({ currentPassword: totpPassword, code: totpCode });
        setTotpEnabled(false);
        closeTotpModal();
        toast.success("两步验证已关闭");
      } else if (totpEnrollment === null) {
        setTotpEnrollment(await api.enrollTotp({ currentPassword: totpPassword }));
      } else {
        if (!totpCode) {
          setTotpError("请输入验证码");
          return;
        }
        await api.enableTotp({ currentPassword: totpPassword, code: totpCode });
        setTotpEnabled(true);
        closeTotpModal();
        toast.success("两步验证已开启，其他设备已退出");
        await load();
      }
    } catch (reason) {
      setTotpError(reason instanceof Error ? reason.message : "操作失败");
    } finally {
      setTotpSaving(false);
    }
  };

  const copyTotpSecret = async () => {
    if (totpEnrollment === null || !(await copyText(totpEnrollment.secret))) {
      toast.error("复制失败");
      return;
    }
    toast.success("密钥已复制");
  };
  useEffect(() => {
    void load();
  }, []);

  const handleClosePasswordModal = () => {
    setPasswordModalOpen(false);
    setPasswordError(null);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
  };

  const handlePasswordSubmit = async () => {
    setPasswordError(null);
    if (!passwordless && !currentPassword) {
      setPasswordError("请输入当前密码");
      return;
    }
    if (newPassword.length < minPasswordLength) {
      setPasswordError(`新密码长度至少需要 ${minPasswordLength} 个字符`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("两次输入的新密码不一致");
      return;
    }
    setPasswordSaving(true);
    try {
      await api.changePassword({ currentPassword, newPassword });
      handleClosePasswordModal();
      toast.success(passwordless ? "密码已设置" : "密码已更新，其他设备已退出");
      if (passwordless) await reloadAuth();
      await load();
    } catch (reason) {
      setPasswordError(
        reason instanceof Error ? reason.message : "修改密码失败",
      );
    } finally {
      setPasswordSaving(false);
    }
  };

  const revoke = async (session: AuthSessionView) => {
    const ok = await confirm({
      title: "下线此设备？",
      description: "该设备上的会话会立即失效。",
      confirmLabel: "下线设备",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSession(session.id);
      setSessions((current) =>
        current.filter((item) => item.id !== session.id),
      );
      toast.success("设备已下线");
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "操作失败");
    }
  };

  const createToken = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!tokenLabel.trim() || tokenCreating.current) return;
    tokenCreating.current = true;
    setCreatingToken(true);
    try {
      const result = await api.createToken({ label: tokenLabel.trim() });
      setTokens((current) => [result.view, ...current]);
      setNewToken(result.token);
      setTokenLabel("");
      setTokenCopied(false);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "创建令牌失败");
    } finally {
      tokenCreating.current = false;
      setCreatingToken(false);
    }
  };

  const deleteToken = async (token: ApiTokenView) => {
    const ok = await confirm({
      title: "删除 API 令牌？",
      description: `使用它的脚本将无法继续访问 ${branding.name}。`,
      confirmLabel: "删除令牌",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteToken(token.id);
      setTokens((current) => current.filter((item) => item.id !== token.id));
      toast.success("令牌已删除");
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "删除失败");
    }
  };

  const copyToken = async () => {
    if (!newToken) return;
    if (!(await copyText(newToken))) {
      toast.error("复制失败");
      return;
    }
    setTokenCopied(true);
    toast.success("令牌已复制");
  };

  return (
    <div className="settings-content">
      <SettingsHeader title="登录与安全" />

      <SettingsGroup title="密码与凭证">
        <SettingsRow
          label="登录密码"
          description={
            passwordless
              ? "现在只能在这台电脑上打开。设了密码，才能从手机或其他电脑登录。"
              : "用于保护管理面板与服务访问。修改后其他已登录设备将自动下线。"
          }
        >
          <Button onClick={() => setPasswordModalOpen(true)}>
            {passwordless ? "设置密码" : "修改密码"}
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="两步验证">
        <SettingsRow
          label={totpEnabled ? "已开启" : "未开启"}
          description={totpEnabled ? "登录时还需要身份验证器代码。" : "使用身份验证器为密码登录增加一层保护。"}
        >
          <Button onClick={() => setTotpModalOpen(true)}>{totpEnabled ? "关闭两步验证" : "开启两步验证"}</Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="已登录设备"
      >
        {loading ? (
          <p className="settings-group-note settings-muted">正在加载设备列表…</p>
        ) : sessions.length === 0 ? (
          <EmptyState
            compact
            title="没有其他登录设备"
            description="在别的浏览器或手机上登录后，会出现在这里，可以随时下线。"
          />
        ) : (
          sessions.map((session) => (
            <SettingsRow
              key={session.id}
              label={
                <>
                  {session.label}
                  {session.current && <Badge tone="success">当前设备</Badge>}
                </>
              }
              description={`${session.ip ?? "未知地址"} · 最近活跃 ${formatTime(session.lastSeenAt)}`}
            >
              {!session.current && (
                <Button size="sm" variant="danger-ghost" icon={MonitorOff} onClick={() => void revoke(session)}>
                  下线此设备
                </Button>
              )}
            </SettingsRow>
          ))
        )}
      </SettingsGroup>

      <SettingsGroup title="API 令牌">
        {newToken && (
          <div className="settings-token-reveal" role="status">
            <div>
              <Badge tone="warning">仅显示一次</Badge>
              <p>请立即复制完整令牌。</p>
            </div>
            <code>{newToken}</code>
            <Button
              size="sm"
              variant="primary"
              icon={tokenCopied ? Check : Copy}
              onClick={() => void copyToken()}
            >
              {tokenCopied ? "已复制" : "复制令牌"}
            </Button>
          </div>
        )}
        <form className="settings-token-create" onSubmit={createToken}>
          <TextInput
            aria-label="令牌用途"
            placeholder="请输入新令牌用途描述，例如：GitHub Action 脚本"
            value={tokenLabel}
            disabled={creatingToken}
            onChange={(event) => setTokenLabel(event.target.value)}
          />
          <Button type="submit" variant="primary" icon={KeyRound} loading={creatingToken}>
            生成新令牌
          </Button>
        </form>
        {loading ? (
          <p className="settings-group-note settings-muted">正在加载令牌…</p>
        ) : tokens.length === 0 ? (
          <EmptyState
            compact
            title="还没有 API 令牌"
            description={`生成令牌后，脚本可以用它访问 ${branding.name} 的 HTTP API。`}
          />
        ) : (
          tokens.map((token) => (
            <SettingsRow
              key={token.id}
              label={token.label}
              description={
                <>
                  <code>{token.prefix}…</code> · 创建于 {formatTime(token.createdAt)} ·{" "}
                  {token.lastUsedAt ? `最近使用 ${formatTime(token.lastUsedAt)}` : "从未使用"}
                </>
              }
            >
              <Button size="sm" variant="danger-ghost" icon={Trash2} onClick={() => void deleteToken(token)}>
                删除
              </Button>
            </SettingsRow>
          ))
        )}
      </SettingsGroup>

      <SettingsGroup title="会话">
        <SettingsRow
          label="退出登录"
          description={`退出当前浏览器的 ${branding.name} 会话。`}
        >
          <Button
            size="sm"
            variant="danger-ghost"
            icon={LogOut}
            onClick={async () => {
              const ok = await confirm({
                title: "退出登录？",
                description: "退出后需要重新输入密码。",
                confirmLabel: "退出登录",
                danger: true,
              });
              if (ok) await logout();
            }}
          >
            退出登录
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <Modal
        open={passwordModalOpen}
        onClose={handleClosePasswordModal}
        title={passwordless ? "设置密码" : "修改密码"}
        {...(passwordless ? {} : { description: "更新后其他已登录设备的会话将自动失效。" })}
        size="sm"
        footer={
          <>
            <Button onClick={handleClosePasswordModal}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={passwordSaving}
              onClick={() => void handlePasswordSubmit()}
            >
              {passwordless ? "保存密码" : "更新密码"}
            </Button>
          </>
        }
      >
        <form
          className="settings-form-stack"
          style={{ padding: "8px 0" }}
          onSubmit={(e) => {
            e.preventDefault();
            void handlePasswordSubmit();
          }}
        >
          {passwordError !== null && (
            <p className="settings-inline-error" role="alert">
              {passwordError}
            </p>
          )}
          {!passwordless && (
            <Field label="当前密码">
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  type="password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  autoComplete="current-password"
                  aria-describedby={describedBy}
                  placeholder="请输入当前密码"
                  autoFocus
                />
              )}
            </Field>
          )}
          <Field label="新密码" hint={`至少 ${minPasswordLength} 个字符`}>
            {(id, describedBy) => (
              <TextInput
                id={id}
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                aria-describedby={describedBy}
                placeholder={`请输入新密码（至少 ${minPasswordLength} 位）`}
                autoFocus={passwordless}
              />
            )}
          </Field>
          <Field label="确认新密码">
            {(id, describedBy) => (
              <TextInput
                id={id}
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                aria-describedby={describedBy}
                placeholder="请再次输入新密码"
              />
            )}
          </Field>
        </form>
      </Modal>

      <Modal
        open={totpModalOpen}
        onClose={closeTotpModal}
        title={totpEnabled ? "关闭两步验证" : "开启两步验证"}
        {...(!totpEnabled && totpEnrollment === null
          ? { description: "手机丢了的话，在服务器上的 BadBot 目录里运行 pnpm admin disable-2fa 关掉。" }
          : {})}
        size="sm"
        footer={
          <>
            <Button onClick={closeTotpModal}>取消</Button>
            <Button variant="primary" loading={totpSaving} onClick={() => void submitTotp()}>
              {totpEnabled ? "关闭两步验证" : totpEnrollment === null ? "继续" : "确认开启"}
            </Button>
          </>
        }
      >
        <form
          className="settings-form-stack"
          style={{ padding: "8px 0" }}
          onSubmit={(event) => {
            event.preventDefault();
            void submitTotp();
          }}
        >
          {totpError !== null && <p className="settings-inline-error" role="alert">{totpError}</p>}
          <Field label="当前密码">
            {(id, describedBy) => (
              <TextInput
                id={id}
                type="password"
                value={totpPassword}
                onChange={(event) => setTotpPassword(event.target.value)}
                autoComplete="current-password"
                placeholder="请输入当前密码"
                autoFocus
                aria-describedby={describedBy}
              />
            )}
          </Field>
          {totpEnrollment !== null && (
            <>
              <p>请用身份验证器扫描二维码，或手动输入密钥。</p>
              <div className="settings-totp-qr">
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(totpEnrollment.qrSvg)}`}
                  alt="两步验证二维码"
                  width={180}
                  height={180}
                />
              </div>
              <div className="settings-totp-secret settings-row-actions">
                <code>{totpEnrollment.secret.match(/.{1,4}/g)?.join(" ") ?? totpEnrollment.secret}</code>
                <Button type="button" size="sm" icon={Copy} onClick={() => void copyTotpSecret()}>复制密钥</Button>
              </div>
            </>
          )}
          {(totpEnrollment !== null || totpEnabled) && (
            <Field label="验证码" hint="请输入身份验证器中的 6 位代码">
              {(id, describedBy) => (
                <TextInput
                  id={id}
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  aria-describedby={describedBy}
                />
              )}
            </Field>
          )}
        </form>
      </Modal>
    </div>
  );
};
