"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/** 「撤銷我的所有 AI 連線」—— 按兩下確認，避免手機上誤觸（照搬快樂手 revoke-button.tsx 的防誤觸）。 */
export default function RevokeButton() {
  const router = useRouter();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  async function run() {
    setBusy(true);
    try {
      const res = await fetch("/api/admin/mcp/revoke", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      setResult({ ok: Boolean(res.ok && data.ok), message: data.message || "撤銷失敗，請稍後再試。" });
      if (res.ok && data.ok) router.refresh();
    } catch {
      setResult({ ok: false, message: "撤銷失敗，請檢查網路連線。" });
    }
    setBusy(false);
    setArmed(false);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {armed ? (
        <div style={{ display: "flex", gap: 10 }}>
          <button type="button" className="adm-action-button secondary" disabled={busy} onClick={() => setArmed(false)}>
            取消
          </button>
          <button
            type="button"
            className="adm-action-button"
            style={{ background: "#c0392b", borderColor: "#c0392b", color: "#fff" }}
            disabled={busy}
            onClick={run}
          >
            {busy ? "撤銷中…" : "確定撤銷"}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="adm-action-button secondary"
          style={{ color: "#c0392b", borderColor: "#c0392b" }}
          onClick={() => {
            setResult(null);
            setArmed(true);
          }}
        >
          撤銷我的所有 AI 連線
        </button>
      )}
      {result ? (
        <p role="status" style={{ margin: 0, fontSize: 13.5, color: result.ok ? "#0369a1" : "#c0392b" }}>
          {result.message}
        </p>
      ) : null}
    </div>
  );
}
