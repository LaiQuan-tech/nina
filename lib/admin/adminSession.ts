import { cookies } from "next/headers";
import { ADMIN_COOKIE, readSessionToken } from "@/lib/adminAuth";
import { createAdminSupabase } from "@/lib/supabase";

/**
 * 後台「這個 cookie 的主人現在還能用嗎」——2026-12-11 修：以前 nina_admin cookie 只驗簽章與 exp，
 * 被停用的管理員手上的 cookie 到期前（最多 7 天）照樣能操作。現在凡是用到這支的地方
 * （authorizeAdminRequest、後台 (shell) layout、/admin/scan、其他只靠 middleware 的後台 API）
 * 都會用 service role、no-store 重查 admin_users.active，停用就當成沒登入。
 *
 * 查詢一律走 createAdminSupabase()（預設 no-store）——🔴 不可以傳 allowNextCache：Next 14 的 Data Cache
 * 一旦存到 active=true，停用就不會即時生效。
 * 查詢失敗回 "unavailable"（呼叫端回 503／顯示稍後再試），不可以當成「大概還是有效」放行。
 */

export type AdminAccount = { id: string; email: string; name: string | null; active: boolean };

/** 依 id 查管理員帳號狀態（不含密碼）。查無回 null；查詢失敗 throw。 */
export type AdminAccountLookup = (adminId: string) => Promise<AdminAccount | null>;

export type ActiveAdminResult =
  | { ok: true; admin: AdminAccount }
  | { ok: false; reason: "no_session" | "inactive" | "unavailable" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const loadAdminAccount: AdminAccountLookup = async (adminId) => {
  if (!UUID_RE.test(adminId)) return null;
  const db = createAdminSupabase();
  if (!db) throw new Error("db_not_configured");
  const { data, error } = await db
    .from("admin_users")
    .select("id, email, name, active")
    .eq("id", adminId)
    .maybeSingle();
  if (error) throw new Error(`admin_users lookup failed: ${error.message}`);
  return (data as AdminAccount | null) ?? null;
};

/** cookie 值 → 目前有效的管理員。純組裝（lookup 可注入），單元測試直接打這支。 */
export async function resolveActiveAdmin(
  token: string | undefined | null,
  secret: string | undefined | null,
  lookup: AdminAccountLookup = loadAdminAccount
): Promise<ActiveAdminResult> {
  const session = token && secret ? await readSessionToken(token, secret) : null;
  if (!session?.sub) return { ok: false, reason: "no_session" };
  let account: AdminAccount | null;
  try {
    account = await lookup(session.sub);
  } catch (err) {
    console.error("[adminSession] admin_users 查詢失敗", err instanceof Error ? err.message : err);
    return { ok: false, reason: "unavailable" };
  }
  if (!account || account.active !== true) return { ok: false, reason: "inactive" };
  return { ok: true, admin: account };
}

/** 從這次請求的 nina_admin cookie 解出目前有效的管理員（route handler、server component 用）。 */
export async function getActiveAdminFromCookies(lookup?: AdminAccountLookup): Promise<ActiveAdminResult> {
  return resolveActiveAdmin(cookies().get(ADMIN_COOKIE)?.value, process.env.ADMIN_SESSION_SECRET, lookup);
}

/** 後台 API 被擋時的 HTTP 回應內容：查詢失敗 503（稍後再試），其餘一律 401（等同沒登入）。 */
export function adminDenial(reason: "no_session" | "inactive" | "unavailable"): {
  status: 401 | 503;
  error: "unauthorized" | "unavailable";
} {
  return reason === "unavailable" ? { status: 503, error: "unavailable" } : { status: 401, error: "unauthorized" };
}

/** 顯示用名稱（事件、稽核）：name 優先，否則 email。 */
export function adminDisplayName(admin: { name: string | null; email: string }): string {
  return admin.name?.trim() || admin.email;
}
