import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getActiveAdminFromCookies } from "@/lib/admin/adminSession";
import { readMcpAdminRow } from "@/lib/mcp-oauth/admin";
import { currentOAuthBaseUrl } from "@/lib/mcp-oauth/base";
import { checkAuthorizeParams, consentToken, redirectDisplay } from "@/lib/mcp-oauth/core";
import { oauthSecret } from "@/lib/mcp-oauth/http";
import ConsentForm from "./ConsentForm";
import LogoutButton from "./LogoutButton";

/**
 * MCP 的 OAuth 授權同意頁（改寫自快樂手 app/admin/mcp/connect/page.tsx）——claude.ai／Claude App／ChatGPT 的
 * 自訂連接器按下「連接」後，管理員的瀏覽器經 /oauth/authorize 被帶到這裡（未登入先去 /admin/login 再回來）。
 *
 *   · client 或 redirect_uri 不對 → 只顯示錯誤，**不導回**（那是 open redirect）。
 *   · 其他參數錯誤 → 照 RFC 6749 導回 client 帶 error。
 *   · cookie 無效或帳號已停用 → 回登入頁（帶著完整參數）。
 *   · 沒有 AI 連線資格（admin_users.mcp_allowed=false）→ 婉拒。
 *   · 其餘 → 同意畫面；按下去由 POST /api/admin/mcp/consent 全部重驗一次（含重查 DB）再簽授權碼。
 *
 * 放在 (shell) 外面（不套側欄與 AI 小幫手，比照 /admin/scan）。防點擊劫持：next.config.mjs 對 /admin/:path*
 * 加上 X-Frame-Options: DENY 與 CSP frame-ancestors 'none'。
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const metadata: Metadata = {
  title: "授權 AI 連接後台",
  robots: { index: false, follow: false },
};

function rebuildQuery(sp: Record<string, string | string[] | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (Array.isArray(v)) for (const x of v) p.append(k, x);
    else if (typeof v === "string") p.append(k, v);
  }
  return p.toString();
}

const frameStyle: React.CSSProperties = {
  maxWidth: 460,
  margin: "40px auto",
  padding: "26px 24px",
  background: "#fff",
  borderRadius: 18,
  boxShadow: "0 8px 30px rgba(20,40,80,.08)",
  display: "flex",
  flexDirection: "column",
  gap: 16,
  lineHeight: 1.7,
  fontSize: 14.5,
  color: "#1c1c1e",
};
const h1Style: React.CSSProperties = { fontSize: 19, fontWeight: 700, margin: 0 };
const mutedStyle: React.CSSProperties = { color: "#6b7280", margin: 0 };
const warnStyle: React.CSSProperties = {
  border: "1px solid #c0392b",
  color: "#c0392b",
  borderRadius: 10,
  padding: "10px 14px",
  fontSize: 13.5,
  margin: 0,
};

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main style={{ padding: "0 16px" }}>
      <div style={frameStyle}>{children}</div>
    </main>
  );
}

export default async function McpConnectPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const secret = oauthSecret();
  if (!secret) {
    return (
      <Frame>
        <h1 style={h1Style}>這個功能目前沒有開啟</h1>
      </Frame>
    );
  }
  // 沒帶 client_id（直接點進來）→ 管理頁
  if (searchParams.client_id === undefined) redirect("/admin/mcp");

  const query = rebuildQuery(searchParams);
  const base = currentOAuthBaseUrl();
  const check = checkAuthorizeParams(query, secret, base);
  if (!check.ok && !check.fatal) redirect(check.redirectUrl);
  if (!check.ok) {
    return (
      <Frame>
        <h1 style={h1Style}>無法完成授權</h1>
        <p style={mutedStyle}>{check.message}</p>
      </Frame>
    );
  }

  const auth = await getActiveAdminFromCookies();
  if (!auth.ok) {
    if (auth.reason === "unavailable") {
      return (
        <Frame>
          <h1 style={h1Style}>暫時無法確認登入狀態</h1>
          <p style={mutedStyle}>請稍後重新整理這一頁。</p>
        </Frame>
      );
    }
    redirect(`/admin/login?next=${encodeURIComponent(`/admin/mcp/connect?${query}`)}`);
  }

  let allowed = false;
  try {
    const row = await readMcpAdminRow(auth.admin.id);
    allowed = Boolean(row?.active && row?.mcp_allowed);
  } catch {
    return (
      <Frame>
        <h1 style={h1Style}>暫時無法確認帳號資格</h1>
        <p style={mutedStyle}>請稍後重新整理這一頁。</p>
      </Frame>
    );
  }
  if (!allowed) {
    return (
      <Frame>
        <h1 style={h1Style}>這個帳號沒有 AI 連線資格</h1>
        <p style={mutedStyle}>
          你目前以 <strong>{auth.admin.email}</strong> 登入。讓 AI 連接後台需要有「AI 連線資格」的管理員帳號，請改用有資格的帳號，或請工程師開通。
        </p>
        <LogoutButton next={`/admin/mcp/connect?${query}`} />
      </Frame>
    );
  }

  const shown = redirectDisplay(check.req.redirectUri);
  const clientName = check.req.client.client_name;
  const known = /(^|\.)claude\.(ai|com)$/.test(shown.host)
    ? "Claude"
    : shown.host === "chatgpt.com"
      ? "ChatGPT"
      : shown.host === "agent.meta.ai"
        ? "Meta AI"
        : null;
  // 釣魚警示（快樂手資安審查 2026-11-15 M2）：Claude／ChatGPT 每次按「連接」都會當場註冊，
  // 所以自己發起的連線，client 一定是剛剛註冊的。註冊超過 15 分鐘＝很可能是別人準備好寄來的連結。
  const ageMinutes = Math.floor((Date.now() / 1000 - check.req.client.client_id_issued_at) / 60);
  const stale = ageMinutes > 15;

  return (
    <Frame>
      <div>
        <h1 style={h1Style}>{known ?? clientName} 想要連接美強光收稿後台</h1>
        <p style={mutedStyle}>
          以 <strong style={{ color: "#1c1c1e" }}>{auth.admin.name ? `${auth.admin.name}（${auth.admin.email}）` : auth.admin.email}</strong>{" "}
          的身分授權
        </p>
      </div>
      <dl style={{ margin: 0, background: "#f4f5f7", borderRadius: 10, padding: "10px 14px", fontSize: 13.5 }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
          <dt style={mutedStyle}>應用程式名稱</dt>
          <dd style={{ margin: 0, fontWeight: 600, wordBreak: "break-all", textAlign: "right" }}>{clientName}</dd>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
          <dt style={mutedStyle}>授權後會回到</dt>
          <dd style={{ margin: 0, fontWeight: 600, wordBreak: "break-all", textAlign: "right" }}>
            {shown.host}
            {shown.loopback ? "（這台電腦上的程式，例如 Claude Code）" : ""}
          </dd>
        </div>
      </dl>
      <div>
        <p style={{ margin: 0, fontWeight: 600 }}>授權後，AI 會以你的名義：</p>
        <ul style={{ margin: "4px 0 8px", paddingLeft: 20, color: "#4b5563" }}>
          <li>查看正式工單、收稿案件、會員（含客人姓名、電話）、ERP 商品與掃描紀錄</li>
          <li>先預覽、經你同意後執行：改工單欄位、加工／配件明細、回報站別、補產縮圖</li>
          <li>兩步確認後才做：送貨簽收、手動改狀態、重推 NAS、產生原檔下載連結（有每日上限）</li>
          <li>每一筆操作都記在稽核紀錄，記成你本人（標示為 AI／MCP）</li>
        </ul>
        <p style={{ margin: 0, fontWeight: 600 }}>它不能：</p>
        <ul style={{ margin: "4px 0 8px", paddingLeft: 20, color: "#4b5563" }}>
          <li>刪除任何資料、管理管理員帳號、授權其他 AI 連線、改會員密碼、換網站圖片</li>
        </ul>
        <p style={{ ...mutedStyle, fontSize: 13 }}>授權最長 90 天；帳號停用、改密碼或取消 AI 連線資格時立即失效。</p>
      </div>
      {stale ? (
        <p style={warnStyle}>
          注意：這個連線是{" "}
          {ageMinutes >= 1440 ? `${Math.floor(ageMinutes / 1440)} 天` : `${ageMinutes} 分鐘`}
          前建立的，不是剛剛。你自己在 Claude／ChatGPT 按「連接」時，這裡會是剛剛建立的。如果這是別人傳給你的連結，請按「拒絕」。
        </p>
      ) : null}
      {shown.loopback ? (
        <p style={warnStyle}>這個授權會交給「這台電腦上的程式」。只有在你自己剛剛從電腦上的 Claude Code 發起連線時才按允許。</p>
      ) : null}
      <ConsentForm query={query} csrf={consentToken(auth.admin.id, query, secret)} />
    </Frame>
  );
}
