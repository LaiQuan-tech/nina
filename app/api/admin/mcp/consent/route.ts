import { NextResponse } from "next/server";
import { authorizeAdminRequest } from "@/lib/admin/adminRequest";
import { writeAudit } from "@/lib/audit";
import { readMcpAdminRow } from "@/lib/mcp-oauth/admin";
import {
  approvalRedirect,
  checkAuthorizeParams,
  clientHash,
  denialRedirect,
  mintCode,
  oauthBaseUrl,
  redirectDisplay,
  verifyConsentToken,
} from "@/lib/mcp-oauth/core";
import { oauthSecret } from "@/lib/mcp-oauth/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 同意頁按下「允許」／「拒絕」（改寫自快樂手 app/admin/mcp/connect/actions.ts 的 decideMcpConnect；
 * Nina 沒有 server action 慣例，改成 API route，前端拿回 URL 自己導頁）。
 *
 * **全部重驗一次**：同源 Origin＋nina_admin cookie＋帳號仍啟用（authorizeAdminRequest）、OAuth 開著、
 * 重查 admin_users 的 mcp_allowed 與目前 epoch、參數（client／redirect_uri 白名單／PKCE／resource）、
 * CSRF（綁這位管理員＋這一組參數＋15 分鐘）。全部通過才簽出 5 分鐘的授權碼。
 * 🔴 這支只收真人 cookie；MCP 的 bearer token 進不來（/api/admin 由 middleware 要求 cookie），AI 不能替自己授權。
 */
export async function POST(req: Request) {
  const auth = await authorizeAdminRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error, message: "請重新登入後台再試一次。" }, { status: auth.status });
  }
  const secret = oauthSecret();
  if (!secret) return NextResponse.json({ ok: false, message: "這個功能目前沒有開啟。" }, { status: 404 });

  const body = (await req.json().catch(() => null)) as { query?: unknown; csrf?: unknown; allow?: unknown } | null;
  const query = body?.query;
  const csrf = body?.csrf;
  if (typeof query !== "string" || query.length > 8192 || typeof csrf !== "string") {
    return NextResponse.json({ ok: false, message: "授權參數不正確，請回到 Claude／ChatGPT 重新連線。" }, { status: 400 });
  }

  let row;
  try {
    row = await readMcpAdminRow(auth.adminId);
  } catch (err) {
    console.error("[mcp-oauth] 同意時讀取 admin_users 失敗", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, message: "暫時無法完成授權，請稍後再試一次。" }, { status: 503 });
  }
  if (!row || !row.active || !row.mcp_allowed) {
    return NextResponse.json({ ok: false, message: "這個帳號沒有 AI 連線資格，無法授權。" }, { status: 403 });
  }

  const base = oauthBaseUrl(req.url);
  const check = checkAuthorizeParams(query, secret, base);
  if (!check.ok) {
    return NextResponse.json(
      { ok: false, message: check.fatal ? check.message : "授權參數不正確，請回到 Claude／ChatGPT 重新連線。" },
      { status: 400 }
    );
  }
  if (!verifyConsentToken(csrf, auth.adminId, query, secret)) {
    return NextResponse.json(
      { ok: false, message: "這個授權畫面已經過期或不是由你開啟的，請重新整理頁面再試一次。" },
      { status: 400 }
    );
  }

  const host = redirectDisplay(check.req.redirectUri).host;
  const actor = { id: auth.adminId, email: auth.admin.email, role: "admin" as const };
  const cid = clientHash(check.req.client.client_id);
  if (body?.allow !== true) {
    await writeAudit(actor, {
      action: "mcp.oauth_denied",
      entity: "admin_user",
      entityId: auth.adminId,
      summary: `管理員拒絕「${check.req.client.client_name}」連接後台（回到 ${host}）`,
      diff: { client: check.req.client.client_name, cid, redirect_host: host },
    });
    return NextResponse.json({ ok: true, url: denialRedirect(check.req, base) });
  }

  const code = mintCode(check.req, auth.adminId, row.mcp_oauth_epoch, secret);
  console.info(`[mcp-oauth] consent granted by=${auth.adminId} cid=${cid} redirect_host=${host}`);
  await writeAudit(actor, {
    action: "mcp.oauth_granted",
    entity: "admin_user",
    entityId: auth.adminId,
    summary: `管理員授權「${check.req.client.client_name}」透過 MCP 以自己的身分操作後台（授權後回到 ${host}，最長 90 天）`,
    diff: { client: check.req.client.client_name, cid, redirect_host: host, epoch: row.mcp_oauth_epoch },
  });
  return NextResponse.json({ ok: true, url: approvalRedirect(check.req, code, base) });
}
