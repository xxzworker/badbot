import React, { useEffect, useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import { DEFAULT_SECURITY, type ApprovalMode, type SavedSecret, type SecuritySettings } from "@pibot/protocol";
import { api } from "../../api/index.js";
import { useBranding } from "../../branding/BrandingContext.js";
import {
  Button,
  IconButton,
  Segmented,
  Select,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  Switch,
  TextInput,
  useToast,
} from "../../ui/index.js";

/** The approval modes, in the order the selector shows them, with the copy under the switch. */
function buildModes(brandName: string): ReadonlyArray<{ value: ApprovalMode; label: string; description: string }> {
  return [
    {
      value: "dangerous",
      label: "只问危险的",
      description: "只有下面列出的危险操作、会改动数据的连接器工具，和浏览器、远程桌面上的操作（每个网站或电脑问一次，付款、删除、发送每次问）才停下来问你；其余直接执行。",
    },
    {
      value: "every",
      label: "每条都问",
      description: "助手每执行一条命令、每点一下都先问你。最稳妥，也最容易打断它干活。",
    },
    {
      value: "off",
      label: "都不问",
      description: `命令直接执行，不再打断你，包括读取 ${brandName} 自己的数据库和密钥文件。只建议在你信任的机器上用。`,
    },
  ];
}

/** Plain names for the default rules, so nobody has to read the patterns. */
const RULE_LABELS: Record<string, string> = {
  "rm -rf": "删除文件和目录",
  "sudo ": "以管理员身份运行",
  "git push": "推送代码到远程",
  "git reset --hard": "丢弃本地代码改动",
  "git clean -": "删除未跟踪的文件",
  "chmod 777": "把文件开放给所有人",
  mkfs: "格式化磁盘",
  "dd if=": "直接写磁盘",
  shutdown: "关机",
  reboot: "重启机器",
  "kill -9": "强制结束进程",
  "docker rm": "删除容器",
  "/drop\\s+(table|database)/i": "删除数据库表",
  "/curl[^|]*\\|\\s*(ba|z)?sh/": "下载脚本直接运行",
};

export const SecuritySettingsPage: React.FC = () => {
  const branding = useBranding();
  const MODES = buildModes(branding.name);
  const toast = useToast();
  const [security, setSecurity] = useState<SecuritySettings | null>(null);
  const [savedSecrets, setSavedSecrets] = useState<SavedSecret[]>([]);
  const [newCommand, setNewCommand] = useState("");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api
      .getSettings()
      .then((result) => {
        setSecurity(result.security);
        setSavedSecrets(result.savedSecrets);
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "无法加载安全设置"),
      );
  }, []);

  // Every change saves at once; on failure the page goes back to what it showed before.
  const save = async (patch: Partial<SecuritySettings>) => {
    if (!security || saving) return;
    const previous = security;
    setSaving(true);
    setSecurity({ ...security, ...patch });
    try {
      setSecurity(await api.updateSecurity(patch));
      setError(null);
    } catch (reason) {
      setSecurity(previous);
      setError(reason instanceof Error ? reason.message : "保存安全设置失败");
    } finally {
      setSaving(false);
    }
  };

  const forget = async (name: string) => {
    try {
      await api.forgetSecret(name);
      setSavedSecrets((list) => list.filter((secret) => secret.name !== name));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除密钥失败");
    }
  };

  if (!security) {
    return (
      <div className="settings-content">
        <SettingsHeader title="权限与工具审批" />
        {error ? (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        ) : (
          <div className="list-skeleton">
            <div className="skeleton-row">
              <div className="skeleton-content">
                <div className="skeleton-line is-title" />
                <div className="skeleton-line is-sub" />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const rules = security.dangerousCommands;
  const setRule = (command: string, enabled: boolean) =>
    void save({
      dangerousCommands: enabled ? [...rules, command] : rules.filter((item) => item !== command),
    });
  const add = () => {
    const command = newCommand.trim();
    if (!command) return;
    if (rules.includes(command)) {
      setError("已存在相同的规则");
      return;
    }
    setNewCommand("");
    setRule(command, true);
  };
  const customRules = rules.filter((command) => !DEFAULT_SECURITY.dangerousCommands.includes(command));
  const mode = MODES.find((option) => option.value === security.approvalMode);

  return (
    <div className="settings-content">
      <SettingsHeader title="权限与工具审批" />
      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      <fieldset className="settings-fieldset" disabled={saving}>
      <SettingsGroup title="命令审批">
        <div className="security-mode">
          <Segmented
            label="审批方式"
            options={MODES.map(({ value, label }) => ({ value, label }))}
            value={security.approvalMode}
            onChange={(approvalMode) => void save({ approvalMode })}
          />
          <p className="security-mode__hint">{mode?.description}</p>
        </div>
      </SettingsGroup>

      {security.approvalMode === "dangerous" && (
        <SettingsGroup>
          <button
            type="button"
            className="settings-more-toggle"
            aria-expanded={rulesOpen}
            onClick={() => setRulesOpen(!rulesOpen)}
          >
            <ChevronRight size={14} aria-hidden="true" className={rulesOpen ? "is-open" : undefined} />
            <span>哪些算危险操作</span>
            <span className="settings-more-toggle__meta">已开启 {rules.length} 条</span>
          </button>
          {rulesOpen && (
            <>
              {DEFAULT_SECURITY.dangerousCommands.map((command) => (
                <SettingsRow key={command} label={RULE_LABELS[command] ?? command} description={<code>{command}</code>}>
                  <Switch
                    label={RULE_LABELS[command] ?? command}
                    checked={rules.includes(command)}
                    onChange={(enabled) => setRule(command, enabled)}
                  />
                </SettingsRow>
              ))}
              {customRules.map((command) => (
                <SettingsRow key={command} label={<code>{command}</code>} description="自定义规则">
                  <IconButton icon={X} size="sm" label={`删除规则 ${command}`} onClick={() => setRule(command, false)} />
                </SettingsRow>
              ))}
              <div className="security-add">
                <TextInput
                  aria-label="自定义规则"
                  value={newCommand}
                  onChange={(event) => setNewCommand(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      add();
                    }
                  }}
                  placeholder="自定义规则：命令片段或 /正则/，例如 npm publish"
                />
                <Button size="sm" icon={Plus} onClick={add} disabled={!newCommand.trim()}>
                  添加
                </Button>
              </div>
            </>
          )}
        </SettingsGroup>
      )}

      <SettingsGroup title="无人值守">
        <SettingsRow label="每个助手每天最多自动运行">
          <Select
            aria-label="每天最多自动运行"
            value={String(security.unattendedDailyRuns)}
            onChange={(event) => void save({ unattendedDailyRuns: Number(event.target.value) })}
          >
            {[...new Set([10, 20, 50, 100, 200, 500, security.unattendedDailyRuns])]
              .sort((a, b) => a - b)
              .map((runs) => (
                <option key={runs} value={String(runs)}>
                  {runs} 次
                </option>
              ))}
          </Select>
        </SettingsRow>
      </SettingsGroup>

      {savedSecrets.length > 0 && (
        <SettingsGroup title="已保存的密钥">
          {savedSecrets.map((secret) => (
            <SettingsRow key={secret.name} label={secret.name} description={secret.site === undefined ? undefined : `只在 ${secret.site} 填写`}>
              <IconButton icon={X} size="sm" label={`删除密钥 ${secret.name}`} onClick={() => void forget(secret.name)} />
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}
      </fieldset>
    </div>
  );
};
