import { redirect } from "next/navigation";
import { getActiveAdminFromCookies } from "@/lib/admin/adminSession";
import { listRecentScans } from "@/lib/workOrders";
import ScanStation from "@/components/admin/ScanStation";

// 現場掃描站：故意放在 app/admin/(shell) 外、不套 AdminShell——AdminShell 有 fixed 定位的 AI 助理 FAB，
// 手機直向畫面會被擋住一角，這頁自己畫一條極簡頁首就好（見 ScanStation.tsx）。
export const dynamic = "force-dynamic";
// Next 14 的 force-dynamic 擋不住 supabase-js 的 fetch 被 Data Cache 快取（工單詳情頁已在正式站
// 實測到數小時前的舊資料），「最近掃描」必須即時，比照其他後台頁補 revalidate = 0。
export const revalidate = 0;

export default async function ScanPage() {
  // cookie 有效之外還要帳號現在仍啟用（2026-12-11：停用的管理員要立刻失效，見 lib/admin/adminSession.ts）。
  const auth = await getActiveAdminFromCookies();
  if (!auth.ok) {
    if (auth.reason === "unavailable") {
      return <p style={{ padding: 24, fontSize: 15 }}>暫時無法確認登入狀態，請稍後重新整理。</p>;
    }
    redirect("/admin/login");
  }

  const initialRecent = await listRecentScans(20);
  const adminLabel = auth.admin.name || auth.admin.email;

  return <ScanStation adminLabel={adminLabel} initialRecent={initialRecent} />;
}
