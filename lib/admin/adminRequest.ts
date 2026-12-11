import { cookies } from "next/headers";
import { ADMIN_COOKIE } from "@/lib/adminAuth";
import { adminDenial, resolveActiveAdmin, type AdminAccount, type AdminAccountLookup } from "@/lib/admin/adminSession";

export type AdminAuthorization =
  | { ok: true; adminId: string; admin: AdminAccount }
  | { ok: false; status: 401 | 403 | 503; error: "unauthorized" | "bad_origin" | "unavailable" };

export function hasSameAdminOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  return origin !== null && origin === new URL(req.url).origin;
}

/** 測試用注入點；正式呼叫一律不帶（讀這次請求的 cookie、查正式 admin_users）。 */
export type AdminRequestDeps = { token?: () => string | undefined; lookup?: AdminAccountLookup };

/**
 * 後台寫入 API 的閘門：必須帶同源 Origin（CSRF 第一層）＋有效的 nina_admin cookie＋
 * 帳號**現在**仍是啟用狀態（每次 no-store 重查 admin_users；停用＝401，查詢失敗＝503）。
 */
export async function authorizeAdminRequest(req: Request, deps: AdminRequestDeps = {}): Promise<AdminAuthorization> {
  if (!hasSameAdminOrigin(req)) return { ok: false, status: 403, error: "bad_origin" };
  const token = deps.token ? deps.token() : cookies().get(ADMIN_COOKIE)?.value;
  const result = await resolveActiveAdmin(token, process.env.ADMIN_SESSION_SECRET, deps.lookup);
  if (!result.ok) return { ok: false, ...adminDenial(result.reason) };
  return { ok: true, adminId: result.admin.id, admin: result.admin };
}
