import { progressLabel } from "@/lib/members";
import { asThumbnailMeta, canAutoGenerateThumbnail, isThumbnailInProgress, thumbnailTries } from "@/lib/thumbnail/policy";
import { STATION_LABELS, type StationKey } from "@/lib/workOrder/barcode";
import type { WorkOrder, WorkOrderEvent, WorkOrderItem, WorkOrderListRow } from "@/lib/workOrders";
import { asFtpMeta, ftpTries } from "@/lib/ftp/push";
import { PRODUCTION_ORIGIN } from "@/lib/mcp-oauth/core";
import { asPreflight } from "@/lib/preflight/types";

/**
 * 給 AI 看的投影：跟後台畫面看到的差不多，但**不給**
 *   · storage_path（指向客人機密原檔；原檔連結只走兩步確認的 get_original_file_link）
 *   · parsed／erp_enrich／thumbnail_meta 原始大 jsonb（改成摘要）
 *   · is_demo（MCP 本來就只看得到正式資料）
 */

export function stationLabel(station: string | null | undefined): string | null {
  if (!station) return null;
  return STATION_LABELS[station as StationKey] ?? station;
}

export function adminOrderUrl(id: string): string {
  return `${PRODUCTION_ORIGIN}/admin/orders/${id}`;
}

export function workOrderListView(row: WorkOrderListRow) {
  return {
    ...row,
    status_label: progressLabel(row.status),
    station_label: stationLabel(row.station),
  };
}

export function ftpView(order: Pick<WorkOrder, "ftp_status" | "ftp_path" | "ftp_meta">) {
  const meta = asFtpMeta(order.ftp_meta);
  return {
    status: order.ftp_status,
    path: order.ftp_path,
    tries: ftpTries(meta),
    last_error: typeof meta.last_error === "string" ? meta.last_error : null,
    last_try_at: typeof meta.last_try_at === "string" ? meta.last_try_at : null,
    pushed_at: typeof meta.pushed_at === "string" ? meta.pushed_at : null,
    note:
      order.ftp_status === null
        ? "舊工單（推送功能上線前建立），不會自動推送"
        : order.ftp_status === "pending"
          ? "待推送：每日排程會再試；連續失敗 5 次會停在 failed"
          : order.ftp_status === "failed"
            ? "連續失敗已達上限，不再自動重試；可用 retry_ftp_push（兩步確認）重推"
            : null,
  };
}

export function thumbnailView(order: Pick<WorkOrder, "thumbnail_path" | "thumbnail_status" | "thumbnail_meta" | "diagram_path">) {
  const meta = asThumbnailMeta(order.thumbnail_meta);
  return {
    status: order.thumbnail_status,
    has_thumbnail: Boolean(order.thumbnail_path),
    has_diagram: Boolean(order.diagram_path),
    tries: thumbnailTries(meta),
    reason: typeof meta.reason === "string" ? meta.reason : null,
    last_error: typeof meta.last_error === "string" ? meta.last_error : null,
    in_progress: isThumbnailInProgress(order),
    auto_generation_possible: canAutoGenerateThumbnail(order),
  };
}

/**
 * 檔案預檢摘要（精簡：status、kind、appVersion、trimMm、issues）。null＝尚未檢查（舊單、非 ai/cdr/pdf、
 * preflight 欄位還沒套到資料庫、或寫入失敗）。jsonb 被改壞也只回 null，不會讓工具出錯。
 */
export function preflightView(order: Pick<WorkOrder, "preflight">) {
  const pf = asPreflight(order.preflight);
  if (!pf) return null;
  return {
    status: pf.status,
    kind: pf.kind,
    appVersion: pf.appVersion ?? null,
    trimMm: pf.trimMm ?? null,
    issues: pf.issues,
  };
}

export function itemView(item: WorkOrderItem) {
  return { sort: item.sort, code: item.code, name: item.name, qty: item.qty, unit: item.unit };
}

export function eventView(e: WorkOrderEvent) {
  return {
    station: e.station,
    station_label: stationLabel(e.station),
    scanned_at: e.scanned_at,
    admin_name: e.admin_name,
    note: e.note,
  };
}

export function workOrderDetailView(order: WorkOrder) {
  return {
    id: order.id,
    order_no: order.order_no,
    admin_url: adminOrderUrl(order.id),
    status: order.status,
    status_label: progressLabel(order.status),
    station: order.station,
    station_label: stationLabel(order.station),
    file_name: order.file_name,
    file_ext: order.file_ext,
    serial: order.serial,
    payment_type: order.payment_type,
    customer_name: order.customer_name,
    customer_no: order.customer_no,
    customer_phone: order.customer_phone,
    contact_person: order.contact_person,
    category_no: order.category_no,
    file_date: order.file_date,
    owner_code: order.owner_code,
    design_name: order.design_name,
    size: { w: order.size_w, h: order.size_h, unit: order.size_unit },
    preflight: preflightView(order),
    material_raw: order.material_raw,
    material_spec: order.material_spec,
    product_name: order.product_name,
    product_code: order.product_code,
    product_matched: order.product_matched,
    total_qty: order.total_qty,
    draft_count: order.draft_count,
    single_qty: order.single_qty,
    received_at: order.received_at,
    delivery_date: order.delivery_date,
    delivery_method: order.delivery_method,
    receiver: order.receiver,
    processing_items_text: order.processing_items,
    machine_model: order.machine_model,
    lamination: order.lamination,
    ink_type: order.ink_type,
    print_method: order.print_method,
    plate_material: order.plate_material,
    remark: order.remark,
    ship_name: order.ship_name,
    ship_phone: order.ship_phone,
    ship_address: order.ship_address,
    session_id: order.session_id,
    member_id: order.member_id,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}
