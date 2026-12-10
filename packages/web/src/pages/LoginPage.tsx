import React, { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { useAuth } from "../auth/AuthContext.js";
import { ApiRequestError } from "../api/index.js";
import { useBranding } from "../branding/BrandingContext.js";
import { useNavigate } from "../router/index.js";
import { Button, Field, IconButton, TextInput } from "../ui/index.js";

export const LoginPage: React.FC = () => {
  const { login, passwordless } = useAuth();
  const branding = useBranding();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [totpRequired, setTotpRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [visible, setVisible] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!password.trim()) {
      setError("请输入密码");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await login(password, totpRequired ? code : undefined);
      navigate("/", { replace: true });
    } catch (reason) {
      if (reason instanceof ApiRequestError && reason.code === "totp_required") {
        setTotpRequired(true);
        setError(null);
      } else {
        setError(reason instanceof Error ? reason.message : "登录失败，请重试");
      }
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <main className="auth-page">
      <div className="auth-form-column">
        <div className="auth-brand">
          <span className="auth-brand-mark" aria-hidden="true">
            <img src={branding.logos.svg} alt="" className="bot-mascot" draggable={false} />
          </span>
          <span>{branding.name}</span>
        </div>
        <div className="auth-intro">
          <h1>登录</h1>
          <p>
            {passwordless
              ? `这台电脑上的 ${branding.name} 还没有设密码。重新运行命令行或桌面端就会自动登录；登录后可以在「设置 → 登录与安全」设一个密码。`
              : "继续管理你的助手与对话。"}
          </p>
        </div>
        {!passwordless && (
          <form className="auth-form" onSubmit={submit} noValidate>
            <Field label="密码" error={!totpRequired ? error ?? undefined : undefined}>
              {(id, describedBy) => (
                <div className="auth-password-input">
                  <TextInput
                    id={id}
                    type={visible ? "text" : "password"}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder="请输入密码"
                    autoComplete="current-password"
                    autoFocus
                    disabled={submitting}
                    aria-describedby={describedBy}
                  />
                  <IconButton
                    label={visible ? "隐藏" : "显示"}
                    icon={visible ? EyeOff : Eye}
                    size="sm"
                    variant="ghost"
                    onClick={() => setVisible((value) => !value)}
                  />
                </div>
              )}
            </Field>
            {totpRequired && (
              <Field label="验证码" error={totpRequired ? error ?? undefined : undefined} hint="请输入身份验证器中的 6 位代码">
                {(id, describedBy) => (
                  <TextInput
                    id={id}
                    type="text"
                    value={code}
                    onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    autoFocus
                    disabled={submitting}
                    aria-describedby={describedBy}
                  />
                )}
              </Field>
            )}
            <Button
              type="submit"
              variant="primary"
              size="lg"
              block
              loading={submitting}
            >
              登录
            </Button>
          </form>
        )}
        <p className="auth-footnote">
          你的数据保存在当前 {branding.name} 服务的数据目录中。
        </p>
      </div>
    </main>
  );
};
