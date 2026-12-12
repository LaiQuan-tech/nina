// 明確 import React：測試（PreflightCard.test.tsx）走 tsx 的 classic JSX transform，見 StationBarcode.tsx 開頭註解。
import React from "react";
import { preflightCardModel } from "@/lib/preflight/view";

/**
 * 工單詳情頁的「檔案預檢」卡（伺服器元件、純顯示）：只對 .ai／.cdr／.pdf 顯示。
 * 預檢由縮圖 job 收檔後順手跑（lib/preflight/hook.ts），結果在 work_orders.preflight；null＝尚未檢查。
 * 樣式沿用 FtpStatusCard 的 adm-profile-editor／adm-panel-head。
 */
export default function PreflightCard({ applicable, preflight }: { applicable: boolean; preflight: unknown }) {
  const model = preflightCardModel(applicable, preflight);
  if (model.state === "hidden") return null;

  return (
    <div className="adm-profile-editor">
      <div className="adm-panel-head">
        <h2>檔案預檢</h2>
        {model.state === "checked" ? (
          <span
            style={{
              display: "inline-block",
              fontSize: 12.5,
              fontWeight: 700,
              padding: "4px 11px",
              borderRadius: 999,
              background: model.badge.bg,
              color: model.badge.fg,
            }}
          >
            {model.badge.label}
          </span>
        ) : (
          <span>尚未檢查</span>
        )}
      </div>

      {model.state === "pending" ? (
        <p style={{ margin: 0, color: "#64748b", fontSize: 12.5 }}>收檔後產縮圖時會自動檢查；若一直沒有結果，請美工開檔確認。</p>
      ) : (
        <>
          <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "6px 14px", margin: "0 0 12px", fontSize: 13 }}>
            {model.rows.map((r) => (
              <div key={r.label} style={{ display: "contents" }}>
                <dt style={{ color: "#64748b" }}>{r.label}</dt>
                <dd style={{ margin: 0, color: "#0f172a" }}>{r.value}</dd>
              </div>
            ))}
          </dl>
          {model.issues.length === 0 ? (
            <p style={{ margin: 0, color: "#15803d", fontSize: 12.5 }}>沒有發現問題。</p>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
              {model.issues.map((i, idx) => (
                <li key={idx} style={{ color: i.color, fontSize: 12.5, fontWeight: i.level === "info" ? 400 : 600 }}>
                  {i.message}
                </li>
              ))}
            </ul>
          )}
          {model.checkedAt && <p style={{ margin: "10px 0 0", color: "#94a3b8", fontSize: 11 }}>檢查時間：{model.checkedAt}</p>}
        </>
      )}
    </div>
  );
}
