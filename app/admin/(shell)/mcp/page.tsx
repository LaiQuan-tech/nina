import { listMcpAudit, type AuditLogRow } from "@/lib/audit";
import { readMcpAdminRow } from "@/lib/mcp-oauth/admin";
import { currentOAuthBaseUrl } from "@/lib/mcp-oauth/base";
import { resourceFor } from "@/lib/mcp-oauth/core";
import { oauthSecret } from "@/lib/mcp-oauth/http";
import RevokeButton from "./RevokeButton";
import { requireActiveAdminPage } from "@/lib/admin/adminPageGuard";

// 「AI 連線」管理頁：連接器網址與連線步驟、撤銷我的所有 AI 連線、最近 50 筆 MCP 稽核。
// 稽核要即時：force-dynamic 擋不住 Next 14 的 Data Cache，查詢一律走 no-store 的 createAdminSupabase（lib/audit.ts）。
export const dynamic = "force-dynamic";
export const revalidate = 0;

const fmt = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function actionLabel(row: AuditLogRow): string {
  const a = row.action;
  if (a === "mcp.oauth_granted") return "授權連線";
  if (a === "mcp.oauth_denied") return "拒絕連線";
  if (a === "mcp.oauth_revoked_all") return "撤銷全部連線";
  if (a.startsWith("mcp.preview.")) return `預覽 ${a.slice("mcp.preview.".length)}`;
  if (a.startsWith("mcp.read.")) return `查詢 ${a.slice("mcp.read.".length)}`;
  return `執行 ${a.slice("mcp.".length)}`;
}

export default async function McpAdminPage() {
  const admin = await requireActiveAdminPage(); // 帳號停用立即失效（換頁也會檢查），見 lib/admin/adminPageGuard.ts
  const enabled = Boolean(oauthSecret());
  const endpoint = resourceFor(currentOAuthBaseUrl());

  let allowed: boolean | null = null;
  let rows: AuditLogRow[] = [];
  let loadError = false;
  try {
    const [me, audit] = await Promise.all([
      readMcpAdminRow(admin.id),
      listMcpAudit({ limit: 50 }),
    ]);
    allowed = Boolean(me?.mcp_allowed);
    rows = audit;
  } catch (err) {
    console.error("[admin/mcp] 載入失敗", err instanceof Error ? err.message : err);
    loadError = true;
  }

  return (
    <main style={{ maxWidth: 980, margin: "0 auto", padding: "28px 20px 60px" }}>
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: "0 0 6px" }}>AI 連線</h1>
      <p style={{ fontSize: 13.5, color: "#6b7280", margin: "0 0 18px" }}>
        讓 Claude（網頁版、手機 App）或 ChatGPT 以你的管理員身分查詢、操作收稿後台。每一筆 AI 操作都記在下方的稽核紀錄。
      </p>

      <section className="adm-panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, margin: "0 0 10px" }}>連線方式</h2>
        {!enabled ? <p style={{ color: "#c0392b", margin: "0 0 8px" }}>這個環境沒有開啟 AI 連線（只在正式站開啟）。</p> : null}
        {allowed === false ? (
          <p style={{ color: "#c0392b", margin: "0 0 8px" }}>你的帳號目前沒有 AI 連線資格，授權時會被婉拒；需要的話請工程師開通。</p>
        ) : null}
        <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 1.9, fontSize: 14 }}>
          <li>
            在 Claude 的「設定 → 連接器 → 新增自訂連接器」（ChatGPT：設定 → 連接器 → 新增）填入網址：
            <code style={{ display: "block", margin: "4px 0", padding: "6px 10px", background: "#f4f5f7", borderRadius: 8, wordBreak: "break-all" }}>
              {endpoint}
            </code>
          </li>
          <li>按「連接」，用你的後台帳號登入，勾選「是我自己剛剛發起」後按「允許」。</li>
          <li>回到對話就能請 AI 查工單、看 FTP／縮圖狀態；要改資料時 AI 會先給你預覽，你同意後才執行。</li>
        </ol>
        <p style={{ fontSize: 13, color: "#6b7280", margin: "10px 0 0" }}>
          授權最長 90 天；帳號停用、改密碼或取消 AI 連線資格時立即失效。新增工具後，連接器要重新連線（或開新對話）才看得到。
        </p>
      </section>

      <section className="adm-panel" style={{ padding: 18, marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>撤銷</h2>
        <p style={{ fontSize: 13.5, color: "#4b5563", margin: "0 0 12px" }}>
          手機或帳號遺失、懷疑被別人連上時按下面的按鈕：你之前授權出去的所有 AI 連線會立刻失效（要繼續用的話重新連線即可）。也建議同時更換登入密碼。
        </p>
        <RevokeButton />
      </section>

      <section className="adm-panel" style={{ padding: 18 }}>
        <h2 style={{ fontSize: 16, margin: "0 0 10px" }}>最近 50 筆 AI 稽核</h2>
        {loadError ? (
          <p style={{ color: "#c0392b", margin: 0 }}>稽核紀錄載入失敗，請稍後重新整理。</p>
        ) : rows.length === 0 ? (
          <p style={{ color: "#6b7280", margin: 0 }}>還沒有任何 AI 連線或操作紀錄。</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: "left", color: "#6b7280" }}>
                  <th style={{ padding: "6px 8px" }}>時間</th>
                  <th style={{ padding: "6px 8px" }}>管理員</th>
                  <th style={{ padding: "6px 8px" }}>動作</th>
                  <th style={{ padding: "6px 8px" }}>說明</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} style={{ borderTop: "1px solid rgba(0,0,0,.06)", verticalAlign: "top" }}>
                    <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{fmt.format(new Date(row.created_at))}</td>
                    <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                      {row.actor_email ?? "—"}
                      {row.actor_role === "mcp" ? <span style={{ color: "#0369a1" }}>（AI）</span> : null}
                    </td>
                    <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{actionLabel(row)}</td>
                    <td style={{ padding: "6px 8px" }}>{row.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
