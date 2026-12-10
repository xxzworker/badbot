import React, { useEffect, useState } from "react";
import { Archive, Check, ChevronRight, Copy, Database } from "lucide-react";
import type { DataInfo } from "@pibot/protocol";
import { api } from "../../api/index.js";
import {
  Button,
  EmptyState,
  IconButton,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  Switch,
  useToast,
} from "../../ui/index.js";
import { ErrorNote } from "./SettingsShared.js";
import { copyText } from "../../utils/clipboard.js";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

const BACKUP_COMMAND = "pnpm admin backup ./pibot-backup.tgz";

export function isDesktopLocalMode(): boolean {
  if (typeof window === "undefined" || window.pibotDesktop?.isDesktop !== true) return false;
  const hostname = window.location.hostname;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

import { useBranding } from "../../branding/BrandingContext.js";

export const DataSettingsPage: React.FC = () => {
  const branding = useBranding();
  const toast = useToast();
  const [data, setData] = useState<DataInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [dailySaving, setDailySaving] = useState(false);
  const desktopLocal = isDesktopLocalMode();

  useEffect(() => {
    api
      .getSettings()
      .then((result) => setData(result.data))
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "无法加载存储信息"),
      );
  }, []);

  const backup = async () => {
    if (data === null) return;
    setBackingUp(true);
    try {
      const lastBackup = await api.backup();
      setData((current) => current === null ? current : { ...current, lastBackup });
      setError(null);
      toast.success("备份完成");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "备份失败");
    } finally {
      setBackingUp(false);
    }
  };

  const setDaily = async (daily: boolean) => {
    if (data === null || dailySaving) return;
    const previous = data.dailyBackup;
    setDailySaving(true);
    setData((current) => current === null ? current : { ...current, dailyBackup: daily });
    try {
      await api.setDailyBackup(daily);
      setError(null);
    } catch (reason) {
      setData((current) => current === null ? current : { ...current, dailyBackup: previous });
      setError(reason instanceof Error ? reason.message : "保存失败");
    } finally {
      setDailySaving(false);
    }
  };

  const copy = async (value: string) => {
    if (!(await copyText(value))) {
      toast.error("复制失败");
      return;
    }
    setCopied(value);
    toast.success("已复制到剪贴板");
    window.setTimeout(() => setCopied(null), 1800);
  };
  const copyButton = (value: string, label: string) => (
    <IconButton
      icon={copied === value ? Check : Copy}
      label={label}
      size="sm"
      disabled={value === ""}
      onClick={() => void copy(value)}
    />
  );
  const commandLine = (value: string) => (
    <div className="settings-command">
      <code>{value}</code>
      {copyButton(value, "复制命令")}
    </div>
  );
  return (
    <div className="settings-content">
      <SettingsHeader title="存储与备份" />
      <ErrorNote message={error} />
      {data === null ? (
        <EmptyState
          icon={Database}
          title="暂时无法加载存储信息"
          description="请检查服务是否正常运行后重试。"
        />
      ) : (
        <>
          <SettingsGroup title="存储" defaultOpen>
            <SettingsRow
              className="settings-row--inline"
              label="数据目录"
              description={<code className="data-path">{data.dataDir}</code>}
            >
              {copyButton(data.dataDir, "复制数据目录")}
            </SettingsRow>
            <SettingsRow
              className="settings-row--inline"
              label="工作区目录"
              description={<code className="data-path">{data.workspaceDir || "未配置"}</code>}
            >
              {copyButton(data.workspaceDir, "复制工作区目录")}
            </SettingsRow>
            <SettingsRow
              label="占用空间"
              description={
                <span className="data-value">
                  {formatBytes(data.sizeBytes)} · {data.sessionFiles} 个会话文件
                </span>
              }
            />
            {data.version !== undefined && (
              <SettingsRow
                label="版本"
                description={
                  <>
                    <code className="data-value">{data.version}</code>{" · "}
                    {desktopLocal
                      ? `随 ${branding.name} 桌面版更新。`
                      : "更新：git pull 后重新 pnpm install、pnpm build 再重启；Docker 重新构建镜像。"}
                  </>
                }
              />
            )}
          </SettingsGroup>
          <SettingsGroup title="备份" defaultOpen>
            <SettingsRow className="settings-row--inline" label="每天自动备份" description="服务运行时每天一次，只保留最近 5 份。">
              <Switch label="每天自动备份" checked={data.dailyBackup} disabled={dailySaving} onChange={(on) => void setDaily(on)} />
            </SettingsRow>
            <SettingsRow
              className="settings-row--inline"
              label="立即备份"
              description={
                data.lastBackup === undefined
                  ? "还没有备份。数据库、会话、上传文件和密钥会打包存在服务器上。"
                  : `上次：${new Date(data.lastBackup.createdAt).toLocaleString()} · ${formatBytes(data.lastBackup.sizeBytes)}`
              }
            >
              <Button size="sm" variant="primary" icon={Archive} loading={backingUp} onClick={() => void backup()}>
                备份
              </Button>
            </SettingsRow>
            {!desktopLocal && (
              <>
                <button
                  type="button"
                  className="settings-more-toggle"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen(!moreOpen)}
                >
                  <ChevronRight size={14} aria-hidden="true" className={moreOpen ? "is-open" : undefined} />
                  <span>恢复与定时备份</span>
                </button>
                {moreOpen && (
                  <div className="settings-more">
                    <p>备份里有密钥，只保存在服务器上。要拷到别处，或用 cron 定时备份，在服务器上运行：</p>
                    {commandLine(BACKUP_COMMAND)}
                    {data.lastBackup !== undefined && (
                      <>
                        <p className="settings-more__warn">恢复会覆盖现有数据，要先停止 {branding.name}，再在服务器上运行：</p>
                        {commandLine(`pnpm admin restore ${data.lastBackup.path} --force`)}
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </SettingsGroup>
        </>
      )}
    </div>
  );
};
