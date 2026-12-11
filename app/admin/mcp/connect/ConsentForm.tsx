"use client";

import { useState } from "react";

/**
 * 同意頁的按鈕（改寫自快樂手 consent-form.tsx；server action 換成 fetch，Nina 沒有 server action 慣例）。
 *
 * 釣魚防線：別人可以在**他自己的** Claude／ChatGPT 帳號按「連接」，再把這條授權網址寄給管理員。
 * PKCE、CSRF 都擋不住（按允許的真的是管理員本人），所以要先勾「是我自己剛剛發起的」，允許才按得下去。
 * 不在這裡 302 到 client：fetch 跟著跨站轉址會失敗，所以 API 回 URL、由瀏覽器自己導頁。
 */
export default function ConsentForm({ query, csrf }: { query: string; csrf: string }) {
  const [busy, setBusy] = useState<null | "allow" | "deny">(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  async function decide(allow: boolean) {
    setBusy(allow ? "allow" : "deny");
    setError(null);
    try {
      const res = await fetch("/api/admin/mcp/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, csrf, allow }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: string; message?: string };
      if (res.ok && data.ok && typeof data.url === "string") {
        window.location.assign(data.url);
        return;
      }
      setError(data.message || "授權失敗，請重新整理頁面再試一次。");
    } catch {
      setError("連線出了點問題，請稍後再試一次。");
    }
    setBusy(null);
  }

  const btn: React.CSSProperties = {
    flex: 1,
    minHeight: 46,
    borderRadius: 12,
    fontSize: 15,
    fontWeight: 600,
    cursor: "pointer",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ border: "1px solid rgba(0,0,0,.14)", borderRadius: 12, padding: "12px 14px", background: "#f9fafb" }}>
        <p style={{ margin: 0, fontWeight: 600 }}>如果這不是你自己剛剛在 Claude／ChatGPT 按下「連接」打開的頁面，請按「拒絕」。</p>
        <p style={{ margin: "4px 0 8px", fontSize: 13, color: "#6b7280" }}>
          別人寄來的授權連結，按下允許會讓<strong>對方的</strong> AI 帳號取得後台的操作權限。
        </p>
        <label style={{ display: "flex", gap: 10, alignItems: "flex-start", minHeight: 40, cursor: "pointer" }}>
          <input
            type="checkbox"
            style={{ width: 20, height: 20, marginTop: 3 }}
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          <span>我確認是我自己剛剛發起這個連線</span>
        </label>
      </div>
      {error ? (
        <p role="alert" style={{ margin: 0, color: "#c0392b", background: "#fdecea", padding: "10px 14px", borderRadius: 10 }}>
          {error}
        </p>
      ) : null}
      <div style={{ display: "flex", gap: 12 }}>
        <button
          type="button"
          style={{ ...btn, background: "#fff", border: "1px solid rgba(0,0,0,.18)", color: "#1c1c1e" }}
          disabled={busy !== null}
          onClick={() => decide(false)}
        >
          {busy === "deny" ? "處理中…" : "拒絕"}
        </button>
        <button
          type="button"
          style={{
            ...btn,
            border: "none",
            background: "#2563eb",
            color: "#fff",
            opacity: busy !== null || !confirmed ? 0.5 : 1,
            cursor: busy !== null || !confirmed ? "not-allowed" : "pointer",
          }}
          disabled={busy !== null || !confirmed}
          onClick={() => decide(true)}
        >
          {busy === "allow" ? "授權中…" : "允許"}
        </button>
      </div>
    </div>
  );
}
