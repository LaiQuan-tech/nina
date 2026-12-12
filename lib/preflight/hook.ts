// 縮圖 job 下載完原檔後順手跑檔案預檢、寫 work_orders.preflight。
// 依賴（DB、預檢函式）由呼叫端注入：真的接 generate.ts，測試接假的。這支本身不 import pdf-lib。
//
// 寫入刻意跟縮圖寫回分開：只 update preflight 一欄、WHERE 只有 id，不碰 thumbnail_*；
// 縮圖的 compare-and-swap 只比對 thumbnail_* 三欄，兩邊不會互相覆蓋或讓對方的條件失敗。
import type { SupabaseClient } from "@supabase/supabase-js";
import { fileExtOf, shouldPreflight, type PreflightInput, type PreflightResult } from "./types";

export const PREFLIGHT_ORDER_COLUMNS = "id, file_name, file_ext, size_w, size_h, size_unit";

type PreflightOrderRow = {
  id: string;
  file_name: string | null;
  file_ext: string | null;
  size_w: number | null;
  size_h: number | null;
  size_unit: string | null;
};

/** 該工單的檔案要不要預檢：file_ext 優先，其次原始檔名、storage 路徑的副檔名。 */
export function preflightExtFor(row: { file_ext?: string | null; file_name?: string | null; storage_path?: string | null }): string {
  const fromCol = String(row.file_ext ?? "").trim().toLowerCase().replace(/^\./, "");
  return fromCol || fileExtOf(row.file_name) || fileExtOf(row.storage_path);
}

export type PreflightHookDeps = {
  db: SupabaseClient;
  runPreflight(input: PreflightInput): Promise<PreflightResult>;
};

/**
 * 回傳給 runThumbnailJob 的 afterDownload：只對 ai／cdr／pdf 跑。
 * 讀不到工單、預檢或寫入失敗都只記 log；job 那邊另外包了 try／逾時，這裡就算 throw 也不影響縮圖。
 */
export function createPreflightHook(deps: PreflightHookDeps) {
  return async (row: { id: string; storage_path: string }, bytes: Uint8Array): Promise<void> => {
    const { data, error } = await deps.db.from("work_orders").select(PREFLIGHT_ORDER_COLUMNS).eq("id", row.id);
    if (error) {
      console.error("[preflight] read order failed:", error.message);
      return;
    }
    const order = ((data ?? []) as PreflightOrderRow[])[0];
    if (!order) return;
    if (!shouldPreflight(preflightExtFor({ ...order, storage_path: row.storage_path }))) return;

    const ext = preflightExtFor({ ...order, storage_path: row.storage_path });
    const result = await deps.runPreflight({
      bytes,
      // 檔名只用來區分 .ai／.pdf，用工單記的副檔名組一個，避免中文檔名被淨化後失去副檔名
      fileName: `${order.file_name ?? "file"}`.toLowerCase().endsWith(`.${ext}`) ? (order.file_name as string) : `file.${ext}`,
      orderSize: { w: order.size_w, h: order.size_h, unit: order.size_unit },
    });
    const { error: writeError } = await deps.db.from("work_orders").update({ preflight: result }).eq("id", row.id);
    if (writeError) console.error("[preflight] write failed:", writeError.message);
  };
}
