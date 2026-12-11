import type { McpDeps } from "../deps";
import { registerConfirmTools } from "./confirm";
import { registerFromUrlTools } from "./fromUrl";
import { registerReadTools } from "./read";
import type { ToolRegistrar } from "./registrar";
import { registerSiteImageTools } from "./siteImages";
import { registerWriteTools } from "./write";

/**
 * Nina MCP 的全部工具（26 支＝第一批 22＋第二批 4）：
 *   唯讀 14：get_overview、list_work_orders、get_work_order、list_cases、get_case、list_members、get_member、
 *           validate_filename、lookup_product、search_products、list_processing_items、list_recent_scans、
 *           list_site_images、list_mcp_audit
 *   預覽後寫入 5：update_work_order、set_work_order_items、record_station、regenerate_thumbnail、update_site_image_alt
 *   兩步確認 7：mark_delivered、set_work_order_status、retry_ftp_push、get_original_file_link、
 *             create_work_order_from_url、replace_site_image_from_url、regenerate_site_image
 * 刻意不開放：任何刪除、管理員帳號、AI 連線授權、會員密碼與帳號、demo 模組。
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
  preview: ["update_work_order", "set_work_order_items", "record_station", "regenerate_thumbnail", "update_site_image_alt"],
  twoStep: [
    "mark_delivered",
    "set_work_order_status",
    "retry_ftp_push",
    "get_original_file_link",
    "create_work_order_from_url",
    "replace_site_image_from_url",
    "regenerate_site_image",
  ],
} as const;

export function registerNinaTools(server: ToolRegistrar, deps: McpDeps) {
  registerReadTools(server, deps);
  registerWriteTools(server, deps);
  registerConfirmTools(server, deps);
  registerFromUrlTools(server, deps);
  registerSiteImageTools(server, deps);
}
