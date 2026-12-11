import DemoDashboard from "@/components/admin/DemoDashboard";
import { getDemoDashboard } from "@/lib/admin/customerKnowledge";
import { requireActiveAdminPage } from "@/lib/admin/adminPageGuard";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function AdminOverview() {
  await requireActiveAdminPage(); // 帳號停用立即失效（換頁也會檢查），見 lib/admin/adminPageGuard.ts
  return <DemoDashboard data={await getDemoDashboard()} />;
}
