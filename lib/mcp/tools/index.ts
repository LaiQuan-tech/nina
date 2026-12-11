import type { McpDeps } from "../deps";
import { registerConfirmTools } from "./confirm";
import { registerReadTools } from "./read";
import type { ToolRegistrar } from "./registrar";
import { registerWriteTools } from "./write";

/**
 * Nina MCP 的全部工具（第一版 22 支）：
 *   唯讀 14：get_overview、list_work_orders、get_work_order、list_cases、get_case、list_members、get_member、
 *           validate_filename、lookup_product、search_products、list_processing_items、list_recent_scans、
 *           list_site_images、list_mcp_audit
 *   預覽後寫入 4：update_work_order、set_work_order_items、record_station、regenerate_thumbnail
 *   兩步確認 4：mark_delivered、set_work_order_status、retry_ftp_push、get_original_file_link
 * 刻意不開放：任何刪除、管理員帳號、AI 連線授權、會員密碼與帳號、demo 模組、站圖換圖／AI 重產、從網址建工單。
 */
export const TOOL_NAMES = {
  read: [
    "get_overview",
    "list_work_orders",
    "get_work_order",
    "list_cases",
    "get_case",
    "list_members",
    "get_member",
    "validate_filename",
    "lookup_product",
    "search_products",
    "list_processing_items",
    "list_recent_scans",
    "list_site_images",
    "list_mcp_audit",
  ],
  preview: ["update_work_order", "set_work_order_items", "record_station", "regenerate_thumbnail"],
  twoStep: ["mark_delivered", "set_work_order_status", "retry_ftp_push", "get_original_file_link"],
} as const;

export function registerNinaTools(server: ToolRegistrar, deps: McpDeps) {
  registerReadTools(server, deps);
  registerWriteTools(server, deps);
  registerConfirmTools(server, deps);
}
