import React, { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, Eye, EyeOff, KeyRound, ListRestart, Pencil, Plus, PlugZap } from "lucide-react";
import {
  DEFAULT_MODEL_SETTINGS,
  isModelEnabled,
  isThinkingLevel,
  THINKING_LEVELS,
  type ModelOption,
  type ModelSettings,
  type ProviderModelInfo,
  type ProviderGroup,
  type ProviderId,
  type ProviderKind,
  type ProviderView,
  type SearchEngine,
  type UpdateModelSettingsRequest,
} from "@pibot/protocol";
import { api } from "../../api/index.js";
import { useOptionalAuth } from "../../auth/AuthContext.js";
import {
  Badge,
  Button,
  IconButton,
  Field,
  Modal,
  Select,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  Switch,
  TextInput,
  cx,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import { CONTEXT_BUDGET_PRESETS, SettingsLoadError, THINKING_LABELS, formatTokens } from "./SettingsShared.js";
import { providerMarkHref } from "./providerMarks.js";

const SEARCH_ENGINES: Array<{ value: SearchEngine; label: string }> = [
  { value: "tavily", label: "Tavily" },
  { value: "brave", label: "Brave Search" },
  { value: "searxng", label: "SearXNG（自托管）" },
];

/** OpenAI-compatible slots configured by baseUrl + key + model. */
const ENDPOINT_COPY = {
  image: { title: "图片生成", short: "生图", model: "例如：gpt-image-2" },
  transcribe: {
    title: "语音转文字",
    short: "语音转文字",
    model: "例如：whisper-1",
  },
} as const;

function hasEndpoint(id: ProviderId): boolean {
  return id === "custom" || id === "qwen-token-plan-cn" || id === "image" || id === "transcribe";
}

function modelLabel(model: ModelOption): string {
  const lowerName = model.name.toLowerCase();
  if (
    model.id.includes("fake") ||
    lowerName.includes("fake") ||
    model.name.includes("离线")
  )
    return "离线演示模型";
  return model.name || model.id;
}

/** Context window as "128k" / "1M"; pi's windows are often powers of two, so round. */
function contextLabel(tokens: number): string {
  return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(1))}M` : `${Math.round(tokens / 1000)}k`;
}

/** What a model can do, as tags, and what it holds and costs, as one muted line. */
function ModelFacts({ model }: { model: { reasoning?: boolean; supportsImages?: boolean; contextWindow?: number; cost?: { input: number; output: number } } }) {
  const price = (usd: number) => `$${Number(usd.toFixed(2))}`;
  // one quiet sentence under the name: capabilities first, then size, then price
  const facts = [
    ...(model.reasoning ? ["思考"] : []),
    ...(model.supportsImages ? ["识图"] : []),
    ...(model.contextWindow !== undefined ? [`${contextLabel(model.contextWindow)} 上下文`] : []),
    ...(model.cost !== undefined ? [`${price(model.cost.input)} / ${price(model.cost.output)} 每百万 token`] : []),
  ];
  if (facts.length === 0) return null;
  const text = facts.join(" · ");
  return (
    <span className="provider-model-facts" title={model.cost !== undefined ? `${text}（输入 / 输出价格）` : text}>
      {facts.map((fact, index) => (
        // a fact never breaks inside itself: a wrapped line starts at a whole fact
        <Fragment key={fact}>
          {index > 0 && " · "}
          <span className="provider-model-facts__item">{fact}</span>
        </Fragment>
      ))}
    </span>
  );
}

/** Case-insensitive match on any of the given labels; an empty query matches everything. */
function matches(query: string, ...labels: string[]): boolean {
  const wanted = query.trim().toLowerCase();
  return wanted === "" || labels.some((label) => label.toLowerCase().includes(wanted));
}

/** Provider lists longer than this get a search box. */
const SEARCH_THRESHOLD = 8;
/** A provider with more models than this gets model search and 只看已启用. */
const MODEL_FILTER_THRESHOLD = 12;

/** The provider's brand mark, or its first letter when there is none. */
function ProviderMark({ provider }: { provider: ProviderView }) {
  const href = providerMarkHref(provider.id);
  return (
    <span className="provider-initial" aria-hidden="true">
      {href === undefined ? (
        provider.name.trim().slice(0, 1)
      ) : (
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" fillRule="evenodd" clipRule="evenodd">
          <use href={href} />
        </svg>
      )}
    </span>
  );
}

function providerStatus(provider: ProviderView): {
  label: string;
  tone: "success" | "neutral";
} {
  return provider.ready
    ? { label: "已就绪", tone: "success" }
    : { label: "未配置", tone: "neutral" };
}

function providerDisplayName(provider: ProviderView): string {
  return provider.name;
}

/** Section titles for the provider picker; the server decides which group a provider is in. */
const PROVIDER_GROUP_LABELS: Record<ProviderGroup, string> = {
  domestic: "国内",
  international: "国外",
  gateway: "聚合与订阅",
  own: "我的接口",
};

type TestOutcome = { ok: boolean; message: string };

function outcomeOf(result: { ok: boolean; message: string; latencyMs?: number }): TestOutcome {
  return { ok: result.ok, message: result.ok && result.latencyMs ? `${result.message} · ${result.latencyMs}ms` : result.message };
}

export const ModelsSettings: React.FC = () => {
  const auth = useOptionalAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelSettings, setModelSettings] = useState<ModelSettings>({ ...DEFAULT_MODEL_SETTINGS });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A failed first load must not leave editable controls that look like saved defaults.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ProviderView | null>(null);
  const [picking, setPicking] = useState(false);
  const [draftResult, setDraftResult] = useState<TestOutcome | null>(null);
  const [draftTesting, setDraftTesting] = useState(false);
  const [remoteModels, setRemoteModels] = useState<ProviderModelInfo[]>([]);
  const [keyInput, setKeyInput] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [modelSettingsSaving, setModelSettingsSaving] = useState(false);
  const [testing, setTesting] = useState<ProviderId | null>(null);
  const [expanded, setExpanded] = useState<ProviderId | null>(null);
  const [results, setResults] = useState<Partial<Record<ProviderId, TestOutcome>>>({});
  const [modelQuery, setModelQuery] = useState("");
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  // one model tested at a time, keyed by ModelOption.id
  const [modelTesting, setModelTesting] = useState<string | null>(null);
  // On a touch screen a model's 设为默认 and 测试 sit behind a tap on its name (no hover there).
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const [modelResults, setModelResults] = useState<Record<string, TestOutcome>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [settings, modelResult, modelSettingsResult] = await Promise.all([
        api.getSettings(),
        api.getModels(true),
        api.request<ModelSettings>("/settings/models"),
      ]);
      setProviders(settings.providers);
      setModels(modelResult.models);
      setModelSettings(modelSettingsResult);
      setLoadError(null);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : "无法加载模型配置");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const grouped = useMemo(() => {
    const result: Record<ProviderKind, ProviderView[]> = {
      chat: [],
      image: [],
      transcribe: [],
      search: [],
    };
    for (const provider of providers) result[provider.kind].push(provider);
    return result;
  }, [providers]);

  const modelsFor = (provider: ProviderView) =>
    models.filter((model) => model.provider === provider.id);
  const readyChatProviders = useMemo(
    () =>
      new Set(
        grouped.chat
          .filter((provider) => provider.ready)
          .map((provider) => provider.id),
      ),
    [grouped.chat],
  );
  // what a bot may switch to: ready providers' models that are switched on
  const enabledModels = useMemo(
    () => models.filter((model) => readyChatProviders.has(model.provider) && isModelEnabled(modelSettings, model)),
    [models, readyChatProviders, modelSettings],
  );
  const defaultOption = enabledModels.find((model) => model.id === modelSettings.defaultModel);
  const updateProvider = async (
    provider: ProviderView,
    data: Parameters<typeof api.updateProvider>[1],
  ) => {
    try {
      const updated = await api.updateProvider(provider.id, data);
      setProviders((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      // a key or endpoint change can add or drop that provider's models
      if (updated.kind === "chat") void api.getModels(true).then((result) => setModels(result.models)).catch(() => undefined);
      // the composer's mic follows whether speech-to-text is configured
      if (updated.kind === "transcribe") void auth?.reloadAuth();
      return updated;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更新服务配置失败");
      return null;
    }
  };

  const openEditor = (provider: ProviderView) => {
    setEditing(provider);
    setKeyInput("");
    setBaseUrlInput(provider.baseUrl ?? "");
    setModelInput(provider.model ?? "");
    setShowKey(false);
    setPicking(false);
    setDraftResult(null);
    setRemoteModels(provider.modelInfo === undefined ? [] : [provider.modelInfo]);
  };

  const draftOf = (): { apiKey?: string; baseUrl?: string; model?: string } => ({
    ...(keyInput.trim() !== "" ? { apiKey: keyInput.trim() } : {}),
    ...(baseUrlInput.trim() !== "" ? { baseUrl: baseUrlInput.trim() } : {}),
    ...(editing !== null && hasEndpoint(editing.id) ? { model: modelInput.trim() } : {}),
  });

  const testDraft = async () => {
    if (!editing) return;
    setDraftTesting(true);
    try {
      const result = await api.testProvider(editing.id, draftOf());
      setDraftResult(outcomeOf(result));
      if (result.modelDetails !== undefined) {
        setRemoteModels(result.modelDetails);
      } else if (result.models !== undefined) {
        setRemoteModels(result.models.map((id) => ({ id, name: id, reasoning: false })));
      }
    } catch (reason) {
      setDraftResult({ ok: false, message: reason instanceof Error ? reason.message : "连接失败" });
    } finally {
      setDraftTesting(false);
    }
  };

  // an empty model asks the endpoint for its catalogue instead of probing one model
  const fetchModels = async () => {
    if (!editing) return;
    setFetchingModels(true);
    try {
      const result = await api.testProvider(editing.id, { ...draftOf(), model: "" });
      const listed = result.modelDetails ?? result.models?.map((id) => ({ id, name: id, reasoning: false })) ?? [];
      // a failed fetch keeps what is known, so saving does not drop the model's saved capabilities
      if (listed.length > 0) setRemoteModels(listed);
      setDraftResult(
        !result.ok
          ? outcomeOf(result)
          : { ok: listed.length > 0, message: listed.length > 0 ? `获取到 ${listed.length} 个模型` : "接口没有返回模型列表，请手动填写模型 ID" },
      );
    } catch (reason) {
      setDraftResult({ ok: false, message: reason instanceof Error ? reason.message : "获取模型列表失败" });
    } finally {
      setFetchingModels(false);
    }
  };

  const saveEditor = async () => {
    if (!editing) return;
    setSaving(true);
    try {
      const data: Parameters<typeof api.updateProvider>[1] = {};
      if (keyInput.trim()) data.apiKey = keyInput.trim();
      if (hasEndpoint(editing.id)) {
        data.baseUrl = baseUrlInput.trim();
        data.model = modelInput.trim();
        if (editing.id === "custom" || editing.id === "qwen-token-plan-cn") {
          data.modelInfo = remoteModels.find((model) => model.id === modelInput.trim()) ?? null;
        }
      }
      if (editing.kind === "search" && editing.engine === "searxng")
        data.baseUrl = baseUrlInput.trim();
      const updated = await updateProvider(editing, data);
      if (!updated) return;
      if (updated.kind !== "chat") {
        setEditing(null);
        toast.success("服务配置已保存");
        return;
      }
      setEditing(null);
      toast.success("服务配置已保存；需要时可单独测试连接");
    } finally {
      setSaving(false);
    }
  };

  const clearKey = async (provider: ProviderView) => {
    const ok = await confirm({
      title: "清除 API 密钥？",
      description: "之后需要重新配置才能连接该服务。",
      confirmLabel: "清除密钥",
      danger: true,
    });
    if (!ok) return;
    const updated = await updateProvider(provider, { apiKey: null });
    if (updated) {
      setEditing(null);
      toast.success("密钥已清除");
    }
  };

  const test = async (provider: ProviderView) => {
    setTesting(provider.id);
    try {
      const result = await api.testProvider(provider.id);
      setResults((current) => ({ ...current, [provider.id]: outcomeOf(result) }));
    } catch (reason) {
      setResults((current) => ({
        ...current,
        [provider.id]: {
          ok: false,
          message: reason instanceof Error ? reason.message : "连接失败",
        },
      }));
    } finally {
      setTesting(null);
    }
  };

  const saveModelSettings = async (patch: UpdateModelSettingsRequest, quiet = false) => {
    setModelSettingsSaving(true);
    try {
      const updated = await api.request<ModelSettings>("/settings/models", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      setModelSettings(updated);
      if (!quiet) toast.success("已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存模型设置失败");
    } finally {
      setModelSettingsSaving(false);
    }
  };

  const testModel = async (provider: ProviderView, model: ModelOption) => {
    setModelTesting(model.id);
    try {
      const prefix = `${provider.id}/`;
      const bare = model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id;
      const result = await api.testProvider(provider.id, { model: bare });
      setModelResults((current) => ({ ...current, [model.id]: outcomeOf(result) }));
    } catch (reason) {
      setModelResults((current) => ({
        ...current,
        [model.id]: { ok: false, message: reason instanceof Error ? reason.message : "连接失败" },
      }));
    } finally {
      setModelTesting(null);
    }
  };

  const toggleModel = (provider: ProviderView, model: ModelOption, on: boolean) => {
    if (provider.kind !== "chat") return;
    const all = modelsFor(provider).map((item) => item.id);
    const current = all.filter((id) => isModelEnabled(modelSettings, { id, provider: model.provider }));
    const next = on ? [...current, model.id] : current.filter((id) => id !== model.id);
    // every model on is stored as "no list", so models pi-ai adds later show up too
    const value = all.every((id) => next.includes(id)) ? null : next;
    void saveModelSettings({ enabledModels: { [model.provider]: value } }, true);
  };

  const toggleAllModels = (provider: ProviderView, on: boolean) =>
    void saveModelSettings({ enabledModels: { [provider.id]: on ? null : [] } }, true);

  const renderStatus = (provider: ProviderView) => {
    const result = results[provider.id];
    const status = providerStatus(provider);
    return (
      <Badge tone={result && !result.ok ? "danger" : status.tone} dot>
        {result && !result.ok ? "连接失败" : status.label}
      </Badge>
    );
  };

  const renderKeyRow = (provider: ProviderView) => (
    <SettingsRow
      label="API 密钥"
      description={
        provider.apiKeyFromEnv
          ? "环境变量中的密钥只能读取。"
          : provider.apiKeySet
            ? "已保存的密钥"
            : "配置密钥后即可测试服务连接。"
      }
    >
      <div className="settings-row-actions">
        {provider.apiKeySet && (
          <code className="settings-mono">
            {provider.apiKeyHint ?? "••••••"}
          </code>
        )}
        {!provider.apiKeyFromEnv && (
          <Button
            size="sm"
            icon={KeyRound}
            onClick={() => openEditor(provider)}
          >
            {provider.apiKeySet ? "更换" : "配置"}
          </Button>
        )}
      </div>
    </SettingsRow>
  );

  const renderTestFooter = (provider: ProviderView) => {
    const result = results[provider.id];
    return (
      <div className="provider-footer">
        <Button
          size="sm"
          icon={PlugZap}
          loading={testing === provider.id}
          onClick={() => void test(provider)}
        >
          测试连接
        </Button>
        {provider.apiKeySet && !provider.apiKeyFromEnv && (
          <Button
            size="sm"
            variant="danger"
            onClick={() => void clearKey(provider)}
          >
            清除
          </Button>
        )}
        {result && (
          <span
            className={
              result.ok
                ? "settings-test-result is-ok"
                : "settings-test-result is-error"
            }
            role="status"
          >
            {result.message}
          </span>
        )}
      </div>
    );
  };

  const renderConnected = (provider: ProviderView) => {
    const result = results[provider.id];
    const providerModels = modelsFor(provider);
    const on = providerModels.filter((model) => isModelEnabled(modelSettings, model));
    const open = expanded === provider.id;
    // filters only exist on long lists, so a hidden filter can never hide models
    const filterable = providerModels.length > MODEL_FILTER_THRESHOLD;
    const shown = filterable
      ? providerModels.filter(
          (model) => (!onlyEnabled || isModelEnabled(modelSettings, model)) && matches(modelQuery, modelLabel(model), model.id),
        )
      : providerModels;
    const failed = result?.ok === false;
    const summary = [
      ...(providerModels.length > 0 ? [`已启用 ${on.length} / ${providerModels.length}`] : provider.baseUrl ? [provider.baseUrl] : []),
      ...(provider.apiKeyFromEnv ? ["密钥来自环境变量"] : provider.apiKeyHint !== undefined ? [provider.apiKeyHint] : []),
    ].join(" · ");
    const toggle = () => {
      setExpanded(open ? null : provider.id);
      setModelQuery("");
      setOnlyEnabled(false);
    };
    return (
      <div className={cx("provider-connected-item", open && "is-open")} key={provider.id}>
        <div className="provider-connected-row">
          <ProviderMark provider={provider} />
          <div className="provider-connected-row__main">
            <strong>
              <span className="provider-connected-row__name" title={providerDisplayName(provider)}>{providerDisplayName(provider)}</span>
              <span
                className={cx("provider-status-dot", failed && "is-error")}
                role="img"
                aria-label={failed ? "连接失败" : "已就绪"}
                title={failed ? "连接失败" : "已就绪"}
              />
            </strong>
            <p>
              {result ? (
                <span className={result.ok ? "settings-test-result is-ok" : "settings-test-result is-error"} role="status" title={result.message}>
                  {result.message}
                </span>
              ) : (
                summary
              )}
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={PlugZap}
            aria-label={`测试 ${providerDisplayName(provider)}`}
            title="测试连接"
            loading={testing === provider.id}
            onClick={() => void test(provider)}
          />
          <IconButton icon={Pencil} size="sm" label={`编辑 ${providerDisplayName(provider)}`} title="编辑" onClick={() => openEditor(provider)} />
          {providerModels.length > 0 && (
            <IconButton
              icon={ChevronDown}
              size="sm"
              className="provider-expand"
              label={`${providerDisplayName(provider)}的模型`}
              title={open ? "收起模型" : "展开模型"}
              aria-expanded={open}
              onClick={toggle}
            />
          )}
        </div>
        {open && (
          <div className="provider-model-list">
            <div className="provider-model-tools">
              {filterable && (
                <>
                  <TextInput
                    type="search"
                    aria-label={`搜索${providerDisplayName(provider)}的模型`}
                    placeholder="搜索模型"
                    value={modelQuery}
                    onChange={(event) => setModelQuery(event.target.value)}
                  />
                  <Button size="sm" variant="ghost" aria-pressed={onlyEnabled} className={cx(onlyEnabled && "is-pressed")} onClick={() => setOnlyEnabled((value) => !value)}>
                    只看已启用
                  </Button>
                </>
              )}
              <span className="provider-model-tools__spacer" />
              <Button
                size="sm"
                variant="ghost"
                disabled={modelSettingsSaving || on.length === providerModels.length}
                onClick={() => toggleAllModels(provider, true)}
              >
                全部开启
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={modelSettingsSaving || on.length === 0}
                onClick={() => toggleAllModels(provider, false)}
              >
                全部关闭
              </Button>
            </div>
            {shown.length === 0 && <p className="settings-muted provider-model-empty">没有符合条件的模型</p>}
            {shown.map((model) => {
              const enabled = isModelEnabled(modelSettings, model);
              const isDefault = modelSettings.defaultModel === model.id;
              return (
                <div
                  className={cx("provider-model-row", !enabled && "is-off", modelTesting === model.id && "is-busy", pickedModel === model.id && "is-picked")}
                  key={model.id}
                >
                  <div className="provider-model-row__main" onClick={() => setPickedModel((id) => (id === model.id ? null : model.id))}>
                    <span className="provider-model-row__name">
                      <span className="provider-model-row__label" title={modelLabel(model)}>{modelLabel(model)}</span>
                      {isDefault && <Badge tone="success">默认</Badge>}
                    </span>
                    {modelResults[model.id] ? (
                      <span
                        className={modelResults[model.id]?.ok ? "settings-test-result is-ok" : "settings-test-result is-error"}
                        role="status"
                        title={modelResults[model.id]?.message}
                      >
                        {modelResults[model.id]?.message}
                      </span>
                    ) : (
                      <ModelFacts model={model} />
                    )}
                  </div>
                  <div className="provider-model-row__actions">
                    {enabled && !isDefault && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="provider-model-default"
                        aria-label={`把 ${modelLabel(model)} 设为默认`}
                        disabled={modelSettingsSaving}
                        onClick={() => void saveModelSettings({ defaultModel: model.id })}
                      >
                        设为默认
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={PlugZap}
                      aria-label={`测试 ${modelLabel(model)}`}
                      title="测试这个模型"
                      loading={modelTesting === model.id}
                      disabled={modelTesting !== null && modelTesting !== model.id}
                      onClick={() => void testModel(provider, model)}
                    />
                  </div>
                  <Switch
                    label={`启用 ${modelLabel(model)}`}
                    checked={enabled}
                    disabled={modelSettingsSaving}
                    onChange={(checked) => toggleModel(provider, model, checked)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const unconfiguredChat = grouped.chat.filter((provider) => !provider.ready);
  // pi ships dozens of providers; a flat list of 30 rows is a wall, so the picker follows the
  // server's grouping and keeps the order it sent inside each section.
  const unconfiguredByGroup = useMemo(() => {
    const groups = new Map<ProviderGroup, ProviderView[]>();
    for (const provider of unconfiguredChat) {
      groups.set(provider.group, [...(groups.get(provider.group) ?? []), provider]);
    }
    return [...groups.entries()];
  }, [unconfiguredChat]);
  const pickerMatches = (provider: ProviderView) => matches(pickerQuery, providerDisplayName(provider), provider.id);
  const renderPicker = () => (
    <div className="provider-compact-list">
      {unconfiguredChat.length > SEARCH_THRESHOLD && (
        <TextInput
          className="provider-picker-search"
          type="search"
          aria-label="搜索服务商"
          placeholder="搜索服务商"
          value={pickerQuery}
          onChange={(event) => setPickerQuery(event.target.value)}
        />
      )}
      {!unconfiguredChat.some(pickerMatches) && (
        <p className="provider-picker-empty settings-muted">没有找到，可以用「自定义」接入任何 OpenAI 兼容接口。</p>
      )}
      {unconfiguredByGroup.map(([group, all]) => [group, all.filter(pickerMatches)] as const).filter(([, groupProviders]) => groupProviders.length > 0).map(([group, groupProviders]) => (
        <div key={group} className="provider-picker-group">
          <h3 className="provider-picker-group__title">{PROVIDER_GROUP_LABELS[group]}</h3>
          {groupProviders.map((provider) => (
            <button type="button" className="provider-compact-row is-button" key={provider.id} onClick={() => openEditor(provider)}>
              <ProviderMark provider={provider} />
              <div>
                <strong>{providerDisplayName(provider)}</strong>
                {provider.id === "custom" && <p>中转站、Ollama、vLLM 等</p>}
              </div>
            </button>
          ))}
        </div>
      ))}
    </div>
  );

  const renderEndpoint = (provider: ProviderView) => {
    const copy = ENDPOINT_COPY[provider.id === "transcribe" ? "transcribe" : "image"];
    return (
      <SettingsGroup
        key={provider.id}
        title={copy.title}
        actions={renderStatus(provider)}
      >
        {renderKeyRow(provider)}
        <SettingsRow label="接口地址">
          <TextInput
            aria-label={`${copy.short}接口地址`}
            defaultValue={provider.baseUrl ?? ""}
            onBlur={(event) =>
              void updateProvider(provider, { baseUrl: event.target.value })
            }
          />
        </SettingsRow>
        <SettingsRow label="默认模型">
          <TextInput
            aria-label={`${copy.short}默认模型`}
            defaultValue={provider.model ?? ""}
            onBlur={(event) =>
              void updateProvider(provider, { model: event.target.value })
            }
            placeholder={copy.model}
          />
        </SettingsRow>
        {renderTestFooter(provider)}
      </SettingsGroup>
    );
  };

  const renderSearch = (provider: ProviderView) => (
    <SettingsGroup
      key={provider.id}
      title="联网搜索"
      description="不配置也能搜：有 DeepSeek 密钥时用它，否则用免密钥的搜索引擎。"
      actions={renderStatus(provider)}
    >
      <SettingsRow label="搜索引擎">
        <Select
          aria-label="联网搜索引擎"
          value={provider.engine ?? "tavily"}
          onChange={(event) =>
            void updateProvider(provider, {
              engine: event.target.value as SearchEngine,
            })
          }
        >
          {SEARCH_ENGINES.map((engine) => (
            <option key={engine.value} value={engine.value}>
              {engine.label}
            </option>
          ))}
        </Select>
      </SettingsRow>
      {provider.engine === "searxng" && (
        <SettingsRow
          label="SearXNG 地址"
          description="自托管 SearXNG 只需要接口地址。"
        >
          <TextInput
            aria-label="SearXNG 地址"
            defaultValue={provider.baseUrl ?? ""}
            onBlur={(event) =>
              void updateProvider(provider, { baseUrl: event.target.value })
            }
            placeholder="https://search.example.com"
          />
        </SettingsRow>
      )}
      {provider.engine !== "searxng" && renderKeyRow(provider)}
      {renderTestFooter(provider)}
    </SettingsGroup>
  );

  return (
    <div className="settings-content">
      <SettingsHeader title="模型与密钥" />
      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      {loadError !== null && <SettingsLoadError message={loadError} onRetry={() => void load()} />}
      {loading ? (
        <div className="list-skeleton">
          <div className="skeleton-row">
            <div className="skeleton-avatar" />
            <div className="skeleton-content">
              <div className="skeleton-line is-title" />
              <div className="skeleton-line is-sub" />
            </div>
          </div>
          <div className="skeleton-row">
            <div className="skeleton-avatar" />
            <div className="skeleton-content">
              <div className="skeleton-line is-title" />
              <div className="skeleton-line is-sub" />
            </div>
          </div>
        </div>
      ) : (
        <fieldset className="settings-fieldset" disabled={loadError !== null}>
          {/* Providers come from the request that just failed: no picker or empty heading is shown. */}
          {loadError === null && (
            <SettingsGroup
              title="对话模型"
              actions={
                grouped.chat.some((provider) => provider.ready) && unconfiguredChat.length > 0 ? (
                  <Button
                    size="sm"
                    icon={Plus}
                    onClick={() => {
                      setPickerQuery("");
                      setPicking(true);
                    }}
                  >
                    添加服务商
                  </Button>
                ) : undefined
              }
            >
              {grouped.chat.some((provider) => provider.ready) ? (
                <div className="provider-connected-list">
                  {grouped.chat.filter((provider) => provider.ready).map(renderConnected)}
                </div>
              ) : (
                <div className="provider-picker-panel">{renderPicker()}</div>
              )}
            </SettingsGroup>
          )}
          <SettingsGroup title="默认模型与推理">
            <SettingsRow label="默认模型" description="在上面的模型列表里点「设为默认」更换；还在用旧默认模型的助手会一起换。">
              <span className="settings-default-model">
                {defaultOption !== undefined
                  ? `${modelLabel(defaultOption)} · ${defaultOption.providerName}`
                  : modelSettings.defaultModel !== null
                    ? `${modelSettings.defaultModel}（未启用）`
                    : "系统默认"}
              </span>
            </SettingsRow>
            <SettingsRow label="故障时模型" description="主模型出错时改用它，之后 10 分钟内直接用它。">
              <Select
                aria-label="备用模型"
                value={modelSettings.fallbackModel ?? ""}
                disabled={enabledModels.length < 2 || modelSettingsSaving}
                onChange={(event) => void saveModelSettings({ fallbackModel: event.target.value || null })}
              >
                <option value="">不使用备用模型</option>
                {enabledModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {modelLabel(model)}
                  </option>
                ))}
              </Select>
            </SettingsRow>
            {enabledModels.length < 2 && (
              <p className="settings-group-note settings-muted">
                至少启用两个对话模型后才能设置备用模型。
              </p>
            )}
            <SettingsRow label="默认上下文长度">
              <Select
                aria-label="默认上下文长度"
                value={modelSettings.contextBudgetTokens === null ? "" : String(modelSettings.contextBudgetTokens)}
                disabled={modelSettingsSaving}
                onChange={(event) =>
                  void saveModelSettings({
                    contextBudgetTokens: event.target.value === "" ? null : Number(event.target.value),
                  })
                }
              >
                <option value="">跟随服务器配置 (128k)</option>
                {modelSettings.contextBudgetTokens !== null &&
                  modelSettings.contextBudgetTokens !== 0 &&
                  !CONTEXT_BUDGET_PRESETS.some((preset) => preset.tokens === modelSettings.contextBudgetTokens) && (
                    <option value={String(modelSettings.contextBudgetTokens)}>
                      {formatTokens(modelSettings.contextBudgetTokens)}
                    </option>
                  )}
                {CONTEXT_BUDGET_PRESETS.map((preset) => (
                  <option key={preset.tokens} value={String(preset.tokens)}>
                    {preset.label}
                  </option>
                ))}
              </Select>
            </SettingsRow>
            <SettingsRow label="思考程度">
              <Select
                aria-label="思考程度"
                value={modelSettings.thinkingLevel}
                disabled={modelSettingsSaving}
                onChange={(event) => {
                  const value = event.target.value;
                  if (isThinkingLevel(value)) void saveModelSettings({ thinkingLevel: value });
                }}
              >
                {THINKING_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {THINKING_LABELS[level]}
                  </option>
                ))}
              </Select>
            </SettingsRow>
            <SettingsRow label="子任务思考" description="只作用于子任务，不影响主对话。默认高。">
              <Select
                aria-label="子任务思考程度"
                value={modelSettings.subagentThinkingLevel}
                disabled={modelSettingsSaving}
                onChange={(event) => {
                  const value = event.target.value;
                  if (isThinkingLevel(value)) void saveModelSettings({ subagentThinkingLevel: value });
                }}
              >
                {THINKING_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {THINKING_LABELS[level]}
                  </option>
                ))}
              </Select>
            </SettingsRow>
          </SettingsGroup>
          {loadError === null && (
            <>
              {grouped.image.map(renderEndpoint)}
              {grouped.transcribe.map(renderEndpoint)}
              {grouped.search.map(renderSearch)}
            </>
          )}
        </fieldset>
      )}
      <Modal
        open={picking}
        onClose={() => setPicking(false)}
        title="添加服务商"
        size="lg"
      >
        {renderPicker()}
      </Modal>
      <Modal
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing ? providerDisplayName(editing) : "服务"}
        footer={
          <>
            {editing?.apiKeySet && !editing.apiKeyFromEnv && (
              <Button variant="danger" className="provider-dialog-remove" onClick={() => editing && void clearKey(editing)}>
                移除
              </Button>
            )}
            <Button onClick={() => setEditing(null)}>取消</Button>
            {editing?.kind === "chat" && (
              <Button icon={PlugZap} loading={draftTesting} onClick={() => void testDraft()}>
                测试
              </Button>
            )}
            <Button variant="primary" loading={saving} onClick={() => void saveEditor()}>
              保存
            </Button>
          </>
        }
      >
        {editing && (
          <div className="settings-form-stack">
            {editing.apiKeyFromEnv ? (
              <p className="settings-muted">密钥来自服务器环境变量，这里只能读取。</p>
            ) : (
              <Field
                label="API 密钥"
                hint={
                  editing.keyUrl ? (
                    <a className="settings-key-link" href={editing.keyUrl} target="_blank" rel="noreferrer">
                      获取密钥
                    </a>
                  ) : editing.id === "custom" ? (
                    "本地服务没有密钥可以留空。"
                  ) : undefined
                }
              >
                {(id, describedBy) => (
                  <div className="settings-secret-input">
                    <TextInput
                      id={id}
                      type={showKey ? "text" : "password"}
                      value={keyInput}
                      onChange={(event) => setKeyInput(event.target.value)}
                      autoFocus
                      autoComplete="off"
                      aria-describedby={describedBy}
                      placeholder={editing.apiKeySet ? `已保存 ${editing.apiKeyHint ?? ""}，留空不修改` : "粘贴 API 密钥"}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={showKey ? EyeOff : Eye}
                      aria-label={showKey ? "隐藏" : "显示"}
                      onClick={() => setShowKey((value) => !value)}
                    />
                  </div>
                )}
              </Field>
            )}
            {(hasEndpoint(editing.id)) && (
              <Field
                label="接口地址"
                hint={
                  editing.id === "custom" && baseUrlInput.trim() !== ""
                    ? `请求地址：${baseUrlInput.trim().replace(/\/$/, "")}/chat/completions`
                    : editing.id === "custom" || editing.id === "qwen-token-plan-cn"
                      ? "支持普通百炼兼容地址（…/compatible-mode/v1）；不填则使用通义千问套餐地址。保存后需重启服务。"
                      : undefined
                }
              >
                {(id, describedBy) => (
                  <TextInput
                    id={id}
                    value={baseUrlInput}
                    onChange={(event) => setBaseUrlInput(event.target.value)}
                    aria-describedby={describedBy}
                    placeholder="https://…/v1"
                  />
                )}
              </Field>
            )}
            {(hasEndpoint(editing.id)) && (
              <Field
                label="模型"
                aside={
                  editing.kind === "chat" ? (
                    <Button size="sm" variant="ghost" icon={ListRestart} loading={fetchingModels} onClick={() => void fetchModels()}>
                      获取模型列表
                    </Button>
                  ) : undefined
                }
                hint={editing.kind === "chat" && remoteModels.length > 1 ? "输入可筛选，点一下选中；思考能力和上下文长度自动读取" : undefined}
              >
                {(id, describedBy) => (
                  <>
                    <TextInput
                      id={id}
                      value={modelInput}
                      onChange={(event) => setModelInput(event.target.value)}
                      aria-describedby={describedBy}
                      placeholder={editing.id === "custom" || editing.id === "qwen-token-plan-cn" ? "例如：qwen-plus" : editing.id === "transcribe" ? "例如：whisper-1" : "例如：gpt-image-2"}
                    />
                    {editing.kind === "chat" && remoteModels.length > 1 && (
                      <div className="provider-remote-models" role="listbox" aria-label="接口提供的模型">
                        {remoteModels
                          // a picked id shows the whole list again, so switching needs no clearing
                          .filter((model) => remoteModels.some((item) => item.id === modelInput.trim()) || matches(modelInput, model.id, model.name))
                          .map((model) => (
                            <button
                              type="button"
                              role="option"
                              aria-selected={model.id === modelInput.trim()}
                              className="provider-remote-model"
                              key={model.id}
                              onClick={() => setModelInput(model.id)}
                            >
                              <span>{model.id}</span>
                              <ModelFacts model={model} />
                            </button>
                          ))}
                      </div>
                    )}
                  </>
                )}
              </Field>
            )}
            {draftResult && (
              <p className={draftResult.ok ? "settings-test-result is-ok" : "settings-test-result is-error"} role="status">
                {draftResult.message}
              </p>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};
