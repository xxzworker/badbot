import React, { useEffect, useState } from "react";
import type { BotConfigView } from "@pibot/protocol";
import { api } from "../../api/index.js";
import { EmptyState, SettingsHeader } from "../../ui/index.js";
import { Brain } from "lucide-react";
import { MemorySection } from "../../components/MemorySection.js";
import { SkillsSection } from "../../components/SkillsSection.js";
import { SettingsLoadError } from "./SettingsShared.js";

export const MemorySettingsPage: React.FC = () => {
  const [bots, setBots] = useState<BotConfigView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    setBots(null);
    setError(null);
    await api
      .getBots()
      .then((result) => setBots(result.bots))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "无法加载助手列表"));
  };
  useEffect(() => {
    void load();
  }, []);
  return (
    <div className="settings-content">
      <SettingsHeader title="长期记忆" />
      {error !== null ? (
        <SettingsLoadError message={error} onRetry={() => void load()} />
      ) : bots === null ? (
        <p className="settings-muted" role="status">正在加载助手…</p>
      ) : bots.length === 0 ? (
        <EmptyState
          icon={Brain}
          title="还没有助手"
          description="创建一个助手后，就可以管理它的长期记忆。"
        />
      ) : (
        <MemorySection bots={bots} />
      )}
      <SkillsSection />
    </div>
  );
};
