import { cache } from "react";
import { redirect } from "next/navigation";
import { getActiveAdminFromCookies, type ActiveAdminResult, type AdminAccount } from "@/lib/admin/adminSession";

/**
 * 後台頁面（server component）用的「帳號現在仍啟用」閘門。
 *
 * 為什麼每一頁都要呼叫、不能只靠 (shell) layout：Next 的 layout 在同一個 layout 底下換頁（client 端軟導航、
 * 帶 RSC 標頭的請求）時不會重新執行，只有 page 會——被停用的管理員若分頁還開著，點側欄就能繼續讀資料。
 * 所以 (shell) 底下每一個 page 開頭都 await requireActiveAdminPage()。
 *
 * React cache：同一個請求內 layout 與 page 共用一次查詢（整頁載入時不會查兩次）；換頁是新的請求，一定重查。
 */
export const activeAdminForThisRequest = cache((): Promise<ActiveAdminResult> => getActiveAdminFromCookies());

export async function requireActiveAdminPage(): Promise<AdminAccount> {
  const auth = await activeAdminForThisRequest();
  if (auth.ok) return auth.admin;
  // 查詢失敗：不放行，也不誤導去登入頁（交給錯誤頁，重新整理即可）。
  if (auth.reason === "unavailable") throw new Error("暫時無法確認登入狀態，請稍後重新整理。");
  redirect("/admin/login");
}
