import React, { useEffect, useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import type { BotId, HookView } from "@pibot/protocol";
import { api } from "../../api/index.js";
import { formatTime } from "../../utils/format.js";
import {
  Badge,
  Button,
  IconButton,
  SettingsGroup,
  SettingsRow,
  Spinner,
  Switch,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import { copyText } from "../../utils/clipboard.js";

const API_BASE = "/api/v1";

function hookUrl(botId: BotId): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}${API_BASE}/hooks/${botId}`;
}

function curlExample(url: string, token: string): string {
  return [
    `curl -X POST '${url}' \\`,
    `  -H 'Authorization: Bearer ${token}' \\`,
    "  -H 'Content-Type: text/plain' \\",
    "  --data '构建完成'",
  ].join("\n");
}

interface WebhookSectionProps {
  botId: BotId;
}

// Full tokens and in-flight responses must stay with the bot they belong to.
export const WebhookSection: React.FC<WebhookSectionProps> = (props) => <BotWebhookSection key={props.botId} {...props} />;

const BotWebhookSection: React.FC<WebhookSectionProps> = ({ botId }) => {
  const toast = useToast();
  const confirm = useConfirm();
  const [view, setView] = useState<HookView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState<"none" | "url" | "token" | "curl">("none");

  useEffect(() => {
    setLoading(true);
    api
      .getHook(botId)
      .then((result) => {
        setView(result);
        setError(null);
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "无法加载外部事件设置"),
      )
      .finally(() => setLoading(false));
  }, [botId]);

  const url = hookUrl(botId);

  const copy = async (value: string, kind: "url" | "token" | "curl") => {
    if (!(await copyText(value))) {
      toast.error("复制失败");
      return;
    }
    setCopied(kind);
    toast.success("已复制");
  };

  const enable = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.createHook(botId);
      setView(result.view);
      setToken(result.token);
      setCopied("none");
      toast.success("外部事件已开启");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "开启外部事件失败");
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async () => {
    if (busy) return;
    const ok = await confirm({
      title: "重新生成令牌？",
      description: "旧令牌会立即失效，正在使用它的外部服务需要更新。",
      confirmLabel: "重新生成",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.createHook(botId);
      setView(result.view);
      setToken(result.token);
      setCopied("none");
      toast.success("已生成新令牌");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "生成令牌失败");
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    if (busy) return;
    const ok = await confirm({
      title: "停用外部事件？",
      description: "现有链接会立即失效，外部服务将无法再叫醒助手。",
      confirmLabel: "停用",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteHook(botId);
      setView({ configured: false });
      setToken(null);
      setCopied("none");
      toast.success("外部事件已停用");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "停用外部事件失败");
    } finally {
      setBusy(false);
    }
  };

  const configured = view?.configured === true;

  return (
    <section className="settings-webhook" id="webhook">
      <SettingsGroup title="外部事件">
        {error !== null && (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <div className="settings-loading">
            <Spinner size={14} />
            <span>正在加载外部事件…</span>
          </div>
        ) : (
          <SettingsRow
            label="启用外部事件"
            description={
              configured
                ? "已开启。外部事件会附在对话末尾，排队等当前回答结束。"
                : "开启后会生成一个调用链接和令牌。"
            }
          >
            <Switch
              checked={configured}
              label="启用外部事件"
              disabled={busy}
              onChange={(value) => {
                if (value) void enable();
                else void disable();
              }}
            />
          </SettingsRow>
        )}
        {configured && (
          <>
            <SettingsRow
              label="调用链接"
              description="向这个地址 POST 文本或 JSON，最大 16 KB，每分钟最多 30 次。"
              stacked
            >
              <div className="settings-copy-path">
                <code className="settings-webhook-url">{url}</code>
                <IconButton
                  icon={copied === "url" ? Check : Copy}
                  label={copied === "url" ? "已复制" : "复制链接"}
                  size="sm"
                  onClick={() => void copy(url, "url")}
                />
              </div>
            </SettingsRow>
            <SettingsRow label="令牌" description="只显示前缀；完整令牌不会再次出现。">
              <div className="settings-copy-path">
                <code>{view?.prefix ?? "—"}</code>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={RefreshCw}
                  loading={busy}
                  onClick={() => void regenerate()}
                >
                  重新生成
                </Button>
              </div>
            </SettingsRow>
            {(view?.recent?.length ?? 0) > 0 && (
              <SettingsRow label="最近收到" description="门铃响过就记一笔，最新的在上面。" stacked>
                <ul className="settings-webhook-log">
                  {view?.recent?.map((entry) => (
                    <li key={`${String(entry.at)}:${entry.preview}`}>
                      <span className="settings-webhook-log__meta">
                        {formatTime(entry.at)}
                        {entry.source !== "webhook" ? ` · ${entry.source}` : ""}
                      </span>
                      <span className="settings-webhook-log__preview">{entry.preview}</span>
                    </li>
                  ))}
                </ul>
              </SettingsRow>
            )}
          </>
        )}
        {token !== null && (
          <div className="settings-webhook-token" role="status">
            <div className="settings-webhook-token__head">
              <Badge tone="warning">仅显示一次</Badge>
              <p>请立即复制到外部服务。离开此页后就只看得到前缀了。</p>
            </div>
            <div className="settings-webhook-token__row">
              <code>{token}</code>
              <Button
                size="sm"
                variant="primary"
                icon={copied === "token" ? Check : Copy}
                onClick={() => void copy(token, "token")}
              >
                {copied === "token" ? "已复制" : "复制令牌"}
              </Button>
            </div>
            <div className="settings-webhook-curl">
              <div className="settings-webhook-curl__head">
                <span>用 curl 试一次</span>
                <IconButton
                  icon={copied === "curl" ? Check : Copy}
                  label={copied === "curl" ? "已复制" : "复制命令"}
                  size="sm"
                  onClick={() => void copy(curlExample(url, token), "curl")}
                />
              </div>
              <pre>
                <code>{curlExample(url, token)}</code>
              </pre>
            </div>
            <p className="settings-muted">
              GitHub 等服务也可把同一令牌当作 HMAC 密钥，请求头用 X-Hub-Signature-256。
            </p>
            <p className="settings-webhook-warning">
              令牌拥有让助手工作的权限，请不要发到公开的群聊或代码仓库。
            </p>
          </div>
        )}
      </SettingsGroup>
    </section>
  );
};
