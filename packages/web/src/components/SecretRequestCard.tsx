import React, { useEffect, useState } from "react";
import type { SecretRequestItem } from "../types.js";
import { Button } from "../ui/index.js";
import { useCardResponse } from "../hooks/useCardResponse.js";

interface SecretRequestCardProps {
  item: SecretRequestItem;
  onRespond: (secretId: string, decision: "provided" | "cancelled", value?: string) => Promise<void>;
}

export const SecretRequestCard: React.FC<SecretRequestCardProps> = ({ item, onRespond }) => {
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<"pending" | "saved" | "cancelled">("pending");
  const response = useCardResponse(item.secretId);
  useEffect(() => {
    if (item.decision !== undefined) setValue("");
  }, [item.decision]);
  const resolvedStatus = item.decision === "provided"
    ? "saved"
    : item.decision !== undefined
      ? "cancelled"
      : status;

  const submit = async () => {
    if (resolvedStatus !== "pending" || value.trim() === "") return;
    if (await response.run(() => onRespond(item.secretId, "provided", value))) {
      setStatus("saved");
      setValue("");
    }
  };

  const cancel = async () => {
    if (resolvedStatus !== "pending") return;
    if (await response.run(() => onRespond(item.secretId, "cancelled"))) {
      setStatus("cancelled");
      setValue("");
    }
  };

  return (
    <div className="secret-request-card" role="group" aria-label="请求提供密钥" aria-busy={response.pending}>
      <p className="secret-request-title">{item.keyName}</p>
      {item.reason !== undefined && item.reason !== "" && <p className="secret-request-reason">{item.reason}</p>}
      {resolvedStatus !== "pending" ? (
        <p className="secret-request-saved" role="status">{resolvedStatus === "saved" ? "已保存，无需再填" : "未提供"}</p>
      ) : (
        <>
          <input
            className="secret-request-input"
            type="password"
            value={value}
            autoComplete="off"
            placeholder="粘贴到这里"
            aria-label={item.keyName}
            disabled={response.pending}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
          />
          <div className="secret-request-actions">
            <Button variant="primary" size="sm" disabled={response.pending || value.trim() === ""} onClick={() => void submit()}>保存</Button>
            <Button variant="secondary" size="sm" disabled={response.pending} onClick={() => void cancel()}>取消</Button>
          </div>
        </>
      )}
      {resolvedStatus === "pending" && response.pending && <p role="status">正在提交…</p>}
      {resolvedStatus === "pending" && response.error && <p role="alert">{response.error}</p>}
    </div>
  );
};
