import { NextResponse } from "next/server";
import { authorizeAdminRequest } from "@/lib/admin/adminRequest";
import { writeAudit } from "@/lib/audit";
import { bumpMcpEpoch } from "@/lib/mcp-oauth/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 「撤銷我的所有 AI 連線」：admin_users.mcp_oauth_epoch 原子 +1（RPC bump_admin_mcp_epoch），
 * 這位管理員之前授權出去的所有 OAuth token（claude.ai、手機 App、ChatGPT…）下一個請求就失效。
 * 🔴 只收真人 cookie（authorizeAdminRequest：同源＋cookie＋帳號仍啟用）；AI 不能替管理員撤銷或操作這件事。
 */
export async function POST(req: Request) {
  const auth = await authorizeAdminRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error, message: "請重新登入後台再試一次。" }, { status: auth.status });
  }
  let epoch: number;
  try {
    epoch = await bumpMcpEpoch(auth.adminId);
  } catch (err) {
    console.error("[mcp-oauth] 撤銷失敗", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, message: "撤銷失敗，請稍後再試；仍失敗請聯絡工程師。" }, { status: 503 });
  }
  await writeAudit(
    { id: auth.adminId, email: auth.admin.email, role: "admin" },
    {
      action: "mcp.oauth_revoked_all",
      entity: "admin_user",
      entityId: auth.adminId,
      summary: "管理員撤銷了自己所有的 AI（MCP OAuth）連線，之前授權的連接器都要重新連線",
      diff: { epoch },
    }
  );
  return NextResponse.json({
    ok: true,
    epoch,
    message:
      "已撤銷。之前連上的 Claude／ChatGPT 下一次使用時就會失效，要繼續用請重新連線。若懷疑帳號外洩，請同時更換登入密碼。",
  });
}
