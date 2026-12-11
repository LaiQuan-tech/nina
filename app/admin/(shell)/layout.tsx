import { redirect } from "next/navigation";
import AdminShell from "@/components/admin/AdminShell";
import { activeAdminForThisRequest } from "@/lib/admin/adminPageGuard";

// 已登入後台頁共用外殼（側欄＋AI 小幫手）放在 layout：換頁時外殼不重新掛載、不重新 hydrate，
// 只換右側內容。login（未登入）與 scan（刻意不要 fixed 的 AI FAB 擋掃描畫面）不在這個 route group 裡。
//
// 2026-12-11：middleware 只驗 cookie 簽章與效期；這裡再 no-store 重查 admin_users.active，
// 停用的管理員就當成沒登入（導回登入頁）。查詢失敗不放行、也不誤導去登入頁，只請他稍後再試。
// ⚠️ Next 的 layout 在同一個 layout 底下「換頁」（client 端軟導航）時不會重新執行，所以 (shell) 底下每一頁
//    開頭另外 await requireActiveAdminPage()（同一個請求內與這裡共用一次查詢，見 lib/admin/adminPageGuard.ts）；
//    所有後台 API 由 authorizeAdminRequest 等每次重查。
export default async function AdminShellLayout({ children }: { children: React.ReactNode }) {
  const auth = await activeAdminForThisRequest();
  if (!auth.ok) {
    if (auth.reason === "unavailable") {
      return <p style={{ padding: 24, fontSize: 15 }}>暫時無法確認登入狀態，請稍後重新整理。</p>;
    }
    redirect("/admin/login");
  }
  return <AdminShell>{children}</AdminShell>;
}
