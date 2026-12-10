import React, { useEffect, useMemo, useRef, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import type {
  ModelOption,
  ProviderId,
  ProviderView,
  ThemePreference,
  UpdateProviderRequest,
} from "@pibot/protocol";
import { api } from "../api/index.js";
import { useAuth } from "../auth/AuthContext.js";
import { useBranding } from "../branding/BrandingContext.js";
import { useNavigate } from "../router/index.js";
import { applyTheme } from "../utils/theme.js";
import { Button, Field, IconButton, Select, TextInput } from "../ui/index.js";
import { ThemeCard } from "./settings/SettingsShared.js";

interface SetupPageProps {
  setupAllowedHere: boolean;
  skipAccount?: boolean;
}

type SetupStep = "account" | "appearance" | "model";
type TestStatus = "idle" | "testing" | "success" | "error";

function providerName(provider: ProviderView): string {
  return provider.name;
}

/** The server already sends providers in display order, so the first one is the one to offer. */
function pickChatProviders(providers: ProviderView[]): ProviderView[] {
  return providers.filter((provider) => provider.kind === "chat");
}

function SetupAppearanceStep({
  initialTheme,
  onContinue,
}: {
  initialTheme: ThemePreference;
  onContinue: (theme: ThemePreference) => Promise<void>;
}) {
  const [theme, setTheme] = useState<ThemePreference>(initialTheme);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const continueWithTheme = async () => {
    setSaving(true);
    setError(null);
    try {
      await onContinue(theme);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存外观失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="auth-intro">
        <p className="auth-step-label">第 2 步 / 3</p>
        <h1>选一个顺眼的外观</h1>
        <p>之后可以随时在设置里更换。</p>
      </div>
      <div className="auth-appearance-panel">
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <div className="auth-theme-grid" role="radiogroup" aria-label="主题">
          {(["system", "light", "dark"] as const).map((value) => (
            <ThemeCard
              key={value}
              value={value}
              selected={theme === value}
              onClick={() => {
                setTheme(value);
                applyTheme(value);
              }}
            />
          ))}
        </div>
        <Button
          type="button"
          variant="primary"
          size="lg"
          block
          loading={saving}
          onClick={() => void continueWithTheme()}
        >
          继续
        </Button>
      </div>
    </>
  );
}

function SetupModelStep({
  providers,
  onFinish,
}: {
  providers: ProviderView[];
  onFinish: () => void;
}) {
  const branding = useBranding();
  const navigate = useNavigate();
  const chatProviders = useMemo(() => pickChatProviders(providers), [providers]);
  const [selectedId, setSelectedId] = useState<ProviderId | null>(
    chatProviders[0]?.id ?? null,
  );
  const selectedProvider = chatProviders.find(
    (provider) => provider.id === selectedId,
  );
  const [keyInput, setKeyInput] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [customModelInput, setCustomModelInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [testStatus, setTestStatus] = useState<TestStatus>("idle");
  const [testMessage, setTestMessage] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [savingModel, setSavingModel] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const testAttempt = useRef(0);

  const selectProvider = (id: ProviderId) => {
    testAttempt.current += 1;
    const provider = chatProviders.find((item) => item.id === id);
    setSelectedId(id);
    setKeyInput("");
    setBaseUrlInput(provider?.baseUrl ?? "");
    setCustomModelInput(provider?.model ?? "");
    setModelOptions([]);
    setSelectedModel("");
    setTestStatus("idle");
    setTestMessage(null);
    setError(null);
  };

  const testAndSave = async () => {
    if (!selectedProvider) {
      setError("请选择模型服务");
      return;
    }
    if (
      selectedProvider.id !== "custom" &&
      !keyInput.trim() &&
      !selectedProvider.apiKeySet &&
      !selectedProvider.apiKeyFromEnv
    ) {
      setError("请输入 API 密钥");
      return;
    }
    if (
      selectedProvider.id === "custom" &&
      (!baseUrlInput.trim() || !customModelInput.trim())
    ) {
      setError("请填写自定义服务的地址和模型 ID");
      return;
    }
    const attempt = ++testAttempt.current;
    setError(null);
    setTestMessage(null);
    setTestStatus("testing");
    try {
      const data: UpdateProviderRequest = {};
      if (keyInput.trim()) data.apiKey = keyInput.trim();
      if (selectedProvider.id === "custom") {
        data.baseUrl = baseUrlInput.trim();
        data.model = customModelInput.trim();
      }
      await api.updateProvider(selectedProvider.id, data);
      if (attempt !== testAttempt.current) return;
      const result = await api.testProvider(selectedProvider.id);
      if (attempt !== testAttempt.current) return;
      if (!result.ok) {
        setTestStatus("error");
        setTestMessage(result.message);
        return;
      }
      const { models } = await api.getModels();
      if (attempt !== testAttempt.current) return;
      const available = models.filter(
        (model) => model.provider === selectedProvider.id,
      );
      setModelOptions(available);
      setSelectedModel(available[0]?.id ?? "");
      if (available.length === 0) {
        setTestStatus("error");
        setTestMessage("连接成功，但服务器暂未返回可用模型");
        return;
      }
      setTestStatus("success");
      setTestMessage(
        result.latencyMs === undefined
          ? result.message
          : `连接成功 · ${result.latencyMs}ms`,
      );
    } catch (reason) {
      if (attempt !== testAttempt.current) return;
      setTestStatus("error");
      setTestMessage(reason instanceof Error ? reason.message : "连接失败，请重试");
    }
  };

  const startUsing = async () => {
    if (!selectedModel) {
      setError("请先测试连接并选择默认模型");
      return;
    }
    setSavingModel(true);
    setError(null);
    try {
      const { bots } = await api.getBots();
      const firstBot = bots[0];
      if (firstBot) await api.updateBot(firstBot.id, { model: selectedModel });
      onFinish();
      navigate("/", { replace: true });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存默认模型失败");
    } finally {
      setSavingModel(false);
    }
  };

  return (
    <>
      <div className="auth-intro auth-intro--model">
        <p className="auth-step-label">第 3 步 / 3</p>
        <h1>连接模型</h1>
        <p>连接一个模型服务，{branding.name} 就能开始回应你的消息。</p>
      </div>
      <div className="auth-model-card">
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <div className="auth-section-heading">
          <div>
            <h2>选择服务</h2>
            <p>推荐先连接 DeepSeek，也可以稍后在设置中配置。</p>
          </div>
        </div>
        {chatProviders.length > 0 && (
          <Field label="模型服务">
            {(id, describedBy) => (
              <Select
                id={id}
                value={selectedId ?? ""}
                onChange={(event) => selectProvider(event.target.value)}
                aria-describedby={describedBy}
              >
                {chatProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {providerName(provider)}{provider.id === "deepseek" ? "（推荐）" : ""}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {selectedProvider ? (
          <div className="auth-provider-form">
            <Field label="API 密钥">
              {(id, describedBy) => (
                <div className="auth-password-input">
                  <TextInput
                    id={id}
                    type={showKey ? "text" : "password"}
                    value={keyInput}
                    onChange={(event) => setKeyInput(event.target.value)}
                    placeholder={selectedProvider.apiKeyHint ?? "输入 API 密钥"}
                    autoComplete="off"
                    aria-describedby={describedBy}
                  />
                  <IconButton
                    label={showKey ? "隐藏密钥" : "显示密钥"}
                    icon={showKey ? EyeOff : Eye}
                    size="sm"
                    variant="ghost"
                    onClick={() => setShowKey((value) => !value)}
                  />
                </div>
              )}
            </Field>
            {selectedProvider.keyUrl && (
              <a
                className="auth-help-link"
                href={selectedProvider.keyUrl}
                target="_blank"
                rel="noreferrer"
              >
                如何获取
              </a>
            )}
            {selectedProvider.id === "custom" && (
              <>
                <Field label="服务地址">
                  {(id, describedBy) => (
                    <TextInput
                      id={id}
                      value={baseUrlInput}
                      onChange={(event) => setBaseUrlInput(event.target.value)}
                      placeholder="https://example.com/v1"
                      autoComplete="url"
                      aria-describedby={describedBy}
                    />
                  )}
                </Field>
                <Field label="模型 ID">
                  {(id, describedBy) => (
                    <TextInput
                      id={id}
                      value={customModelInput}
                      onChange={(event) => setCustomModelInput(event.target.value)}
                      placeholder="例如：qwen-plus"
                      aria-describedby={describedBy}
                    />
                  )}
                </Field>
              </>
            )}
            <Button
              type="button"
              variant="primary"
              block
              loading={testStatus === "testing"}
              onClick={() => void testAndSave()}
            >
              测试并保存
            </Button>
            {testStatus === "success" && testMessage && (
              <p className="auth-success" role="status">
                {testMessage}
              </p>
            )}
            {testStatus === "error" && testMessage && (
              <p className="auth-error" role="alert">
                {testMessage}
              </p>
            )}
          </div>
        ) : (
          <p className="auth-error" role="alert">
            暂时没有可配置的模型服务，请稍后重试。
          </p>
        )}
        {modelOptions.length > 0 && (
          <div className="auth-default-model">
            <Field label="默认模型" hint="这个模型会用于你的第一个助手。">
              {(id, describedBy) => (
                <Select
                  id={id}
                  value={selectedModel}
                  onChange={(event) => setSelectedModel(event.target.value)}
                  aria-describedby={describedBy}
                >
                  {modelOptions.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name || model.id}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Button
              type="button"
              variant="secondary"
              block
              loading={savingModel}
              disabled={testStatus !== "success"}
              onClick={() => void startUsing()}
            >
              开始使用
            </Button>
          </div>
        )}
      </div>
      <button
        type="button"
        className="auth-quiet-link"
        onClick={() => {
          onFinish();
          navigate("/", { replace: true });
        }}
      >
        暂不设置，进入聊天
      </button>
    </>
  );
}

export const SetupPage: React.FC<SetupPageProps> = ({ setupAllowedHere, skipAccount = false }) => {
  const { setup, finishSetupFlow, updateProfile, profile } = useAuth();
  const branding = useBranding();
  const minPasswordLength = branding.minPasswordLength;
  const navigate = useNavigate();
  const [step, setStep] = useState<SetupStep>("account");
  const [accountReady, setAccountReady] = useState(skipAccount);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [displayName, setDisplayName] = useState("管理员");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [hasConfiguredModel, setHasConfiguredModel] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!accountReady) return;
    let active = true;
    setError(null);
    void Promise.all([api.getModels(), api.getSettings()])
      .then(([{ models }, settings]) => {
        if (!active) return;
        setHasConfiguredModel(models.length > 0);
        setProviders(settings.providers);
        setStep("appearance");
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : "读取配置失败，请重试");
      });
    return () => {
      active = false;
    };
  }, [accountReady, loadAttempt]);
  const strength = useMemo(() => {
    if (!password) return { label: `至少 ${minPasswordLength} 个字符`, tone: "empty" };
    if (password.length < minPasswordLength) {
      return {
        label: `还需 ${minPasswordLength - password.length} 个字符`,
        tone: "weak",
      };
    }
    if (password.length >= 16 && /[^a-zA-Z0-9]/.test(password)) {
      return { label: "密码强度较高", tone: "strong" };
    }
    return { label: "密码长度符合要求", tone: "ok" };
  }, [password, minPasswordLength]);

  const finish = () => {
    finishSetupFlow();
  };

  const continueAfterAppearance = async (theme: ThemePreference): Promise<void> => {
    await updateProfile({ preferences: { theme } });
    if (hasConfiguredModel) {
      finish();
      navigate("/", { replace: true });
      return;
    }
    setStep("model");
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!setupAllowedHere) {
      setError("请在服务器本机打开此页面完成设置");
      return;
    }
    if (password.length < minPasswordLength) {
      setError(`密码长度至少需要 ${minPasswordLength} 个字符`);
      return;
    }
    if (password !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setSubmitting(true);
    try {
      await setup(password, displayName.trim() || undefined);
      setAccountReady(true);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "初始化失败，请稍后再试",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="auth-page">
      <div
        className={`auth-form-column${
          step === "model" ? " auth-form-column--model" : " auth-form-column--setup"
        }`}
      >
        <div className="auth-brand">
          <span className="auth-brand-mark" aria-hidden="true">
            <img src={branding.logos.svg} alt="" className="bot-mascot" draggable={false} />
          </span>
          <span>{branding.name}</span>
        </div>
        {accountReady && step === "account" ? (
          <div className="auth-loading" role="status">
            <p>正在准备首次设置…</p>
            {error && <><p className="auth-error">{error}</p><Button onClick={() => setLoadAttempt((attempt) => attempt + 1)}>重试</Button></>}
          </div>
        ) : step === "model" ? (
          <SetupModelStep providers={providers} onFinish={finish} />
        ) : step === "appearance" ? (
          <SetupAppearanceStep
            initialTheme={profile?.preferences.theme ?? "system"}
            onContinue={continueAfterAppearance}
          />
        ) : (
          <>
            <div className="auth-intro">
              <h1>首次初始化</h1>
              <p>创建管理员账户，开始使用你的自托管助手。</p>
            </div>
            {!setupAllowedHere ? (
              <div className="auth-notice" role="alert">
                <strong>第一次设密码要在服务器上完成</strong>
                <p>为了安全，这一页只在服务器本机打开时才能用。服务器上没有浏览器的话，任选一种：</p>
                <ol>
                  <li>
                    在服务器上运行这条命令设密码，设好后刷新本页登录：
                    <code>docker compose exec pibot node packages/server/dist/admin.js <span>set-password</span></code>
                    没用 Docker 的话，在 BadBot 目录里运行：
                    <code>pnpm admin <span>set-password</span></code>
                  </li>
                  <li>
                    没用 Docker 的话，也可以在你自己的电脑上连一条 SSH 隧道：
                    <code>ssh -L 8787:127.0.0.1:8787 用户名@服务器地址</code>
                    连上后在这台电脑打开：
                    <code>http://127.0.0.1:8787/setup</code>
                  </li>
                </ol>
              </div>
            ) : (
              <form className="auth-form" onSubmit={submit} noValidate>
                {error && (
                  <p className="auth-error" role="alert">
                    {error}
                  </p>
                )}
                <Field label="管理员昵称">
                  {(id, describedBy) => (
                    <TextInput
                      id={id}
                      value={displayName}
                      onChange={(event) => setDisplayName(event.target.value)}
                      placeholder="例如：管理员"
                      autoComplete="name"
                      disabled={submitting}
                      aria-describedby={describedBy}
                    />
                  )}
                </Field>
                <Field label="登录密码" hint={strength.label}>
                  {(id, describedBy) => (
                    <>
                      <div className="auth-password-input">
                        <TextInput
                          id={id}
                          type={visible ? "text" : "password"}
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          autoComplete="new-password"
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
                      {password !== "" && (
                        <div className={`auth-password-strength is-${strength.tone}`} aria-hidden="true">
                          <span />
                        </div>
                      )}
                    </>
                  )}
                </Field>
                <Field label="确认密码">
                  {(id, describedBy) => (
                    <TextInput
                      id={id}
                      type="password"
                      value={confirmPassword}
                      onChange={(event) => setConfirmPassword(event.target.value)}
                      placeholder="请再次输入密码"
                      autoComplete="new-password"
                      disabled={submitting}
                      aria-describedby={describedBy}
                    />
                  )}
                </Field>
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  block
                  loading={submitting}
                >
                  完成初始化并进入
                </Button>
              </form>
            )}
            <p className="auth-footnote">
              <strong>{branding.name} 是什么？</strong> {branding.description}
            </p>
          </>
        )}
      </div>
    </main>
  );
};
