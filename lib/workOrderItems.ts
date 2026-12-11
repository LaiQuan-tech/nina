import type { ProcessingItemOption } from "@/lib/erp";
import type { WorkOrderItemInput } from "@/lib/workOrders";

/**
 * 加工說明／配件明細列的 ERP 反查（2026-12-11 從 app/api/admin/order/[id]/items/route.ts 抽出，
 * 後台表單與 MCP 的 set_work_order_items 共用）。純函式：ERP 目錄由呼叫端傳入（lib/erp.ts listProcessingItems）。
 */

export type RawItemRow = { code?: unknown; name?: unknown; qty?: unknown; unit?: unknown };

/** qty：數字或「純數字字串」（可含小數）才收，其餘一律 null。 */
export function normalizeItemQty(raw: unknown): number | null {
  const s =
    typeof raw === "string" ? raw.trim() : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
  return s && /^\d+(\.\d+)?$/.test(s) ? Number(s) : null;
}

/**
 * 後台表單的規則（行為與抽出前完全相同）：
 * name 預設從 ERP 主檔（erp_processing_items）依 code 反查——多列編輯器本來就是「只能挑目錄內品項」的設計，
 * 不接受自由文字 name。code 是空字串（「（不使用）」）或查無主檔 → 整列略過，不寫入。
 *
 * 例外：表單 JS 路徑對「使用者沒動過的舊資料列」會直接帶 name 上來——為了保住 Phase 1 回填留下的 legacy 無代碼列
 * （code 是 null，name 是從舊 processing_items 文字切出來的，查不到任何 ERP 主檔）。這種列信任前端送來的 name、
 * 不比對 ERP，否則「整組原子取代」的第一次儲存就會把這些舊資料無聲刪掉。（MCP 不走這條例外，見 set_work_order_items。）
 *
 * unit：使用者有填就用使用者填的（149 筆裡 14 筆主檔 unit 是 null，必須讓人工補），沒填才 fallback 用 ERP 主檔的 unit。
 */
export function resolveItemRows(rawRows: RawItemRow[], catalog: ProcessingItemOption[]): WorkOrderItemInput[] {
  const byCode = new Map(catalog.map((item) => [item.code, item]));
  const rows: WorkOrderItemInput[] = [];
  for (const r of rawRows) {
    const code = typeof r.code === "string" ? r.code.trim() : "";
    const passThroughName = typeof r.name === "string" ? r.name.trim().slice(0, 200) : "";
    const qty = normalizeItemQty(r.qty);
    const unitRaw = typeof r.unit === "string" ? r.unit.trim() : "";

    if (passThroughName) {
      rows.push({ code: code || null, name: passThroughName, qty, unit: unitRaw || null });
      continue;
    }
    if (!code) continue;
    const item = byCode.get(code);
    if (!item) continue;
    rows.push({ code: item.code, name: item.name, qty, unit: unitRaw || item.unit || null });
  }
  return rows;
}
