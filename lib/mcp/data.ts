import { createAdminSupabase } from "@/lib/supabase";
import { taipeiDayStartIso, listMcpAudit, type AuditLogRow } from "@/lib/audit";
import { listProcessingItems, type ProcessingItemOption } from "@/lib/erp";
import type { IntakeSession } from "@/lib/intakeSessions";
import { normalizePhone } from "@/lib/members";
import { resolveProductForOrder } from "@/lib/productLookup";
import { listSiteImageRecords, type SiteImageAdminRecord } from "@/lib/site/siteImages";
import { signedPrintUrl, signedPrintUrls } from "@/lib/storage";
import { decodeBarcode, type StationKey } from "@/lib/workOrder/barcode";
import { recordScan, type RecordScanResult } from "@/lib/workOrderScans";
import {
  buildWorkOrderSearchTerm,
  listWorkOrders,
  replaceWorkOrderItems,
  type ProductResolution,
  type SessionWorkOrderRow,
  type WorkOrder,
  type WorkOrderEvent,
  type WorkOrderItem,
  type WorkOrderItemInput,
  type WorkOrderListFilters,
  type WorkOrderListResult,
} from "@/lib/workOrders";
import type { FtpAttemptOutcome, FtpRow } from "@/lib/ftp/push";
import type { ThumbnailGenerateResponse } from "@/lib/thumbnail/response";

/**
 * MCP 工具用的資料存取（service role、no-store）。🔴 規則：
 *   · 一律只碰正式資料：工單／案件／會員查詢都加 is_demo=false（工具層拿到列之後還會再檢查一次）。
 *     getWorkOrder 等既有函式不濾 demo（盤點報告 §5.2），MCP 不用它們讀工單。
 *   · 查詢錯誤一律 throw（工具層回「讀取失敗、資料沒有被改動」），不把錯誤當成「查無資料」。
 *   · 原生模組（sharp、pdfium、basic-ftp）只在真的要用時 dynamic import——任何一個載入失敗不能讓整支 /api/mcp 掛掉
 *     （快樂手 eca026b：sharp 0.35 在 Vercel 執行期載入失敗，整支 MCP 回 500）。
 * 工具透過 McpDeps.data 取用，測試換成假的實作。
 */

function db() {
  const client = createAdminSupabase();
  if (!client) throw new Error("db_not_configured");
  return client;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER_NO_RE = /^CK\d{7}-\d{4,}$/;

export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/** 工單參照（UUID、工單編號 CK1150923-0001、或 12 碼條碼）→ 查詢條件。看不懂回 null。 */
export function parseWorkOrderRef(ref: string): { column: "id" | "order_no"; value: string } | null {
  const s = String(ref ?? "").trim();
  if (!s) return null;
  if (UUID_RE.test(s)) return { column: "id", value: s.toLowerCase() };
  const decoded = /^\d{12}$/.test(s) ? decodeBarcode(s) : null;
  if (decoded) return { column: "order_no", value: decoded.orderNo };
  const upper = s.replace(/^\*+|\*+$/g, "").toUpperCase();
  if (ORDER_NO_RE.test(upper)) return { column: "order_no", value: upper };
  return null;
}

export type Overview = {
  generated_at: string;
  work_orders: {
    total: number;
    created_today: number;
    created_last_7_days: number;
    created_last_30_days: number;
    by_status: Record<string, number>;
    by_station: Record<string, number>;
    unmatched_product: number;
  };
  ftp: { pending: number; failed: number; ok: number };
  thumbnails: { pending: number; failed: number; unsupported: number };
  cases: { total: number; created_today: number; submitted: number };
  recent_scans: RecentScan[];
};

export type RecentScan = {
  order_no: string | null;
  customer_name: string | null;
  station: StationKey;
  scanned_at: string;
  admin_name: string | null;
  note: string | null;
};

type CountQuery = PromiseLike<{ count: number | null; error: { message: string } | null }>;

async function counts<K extends string>(queries: Record<K, CountQuery>): Promise<Record<K, number>> {
  const keys = Object.keys(queries) as K[];
  const results = await Promise.all(keys.map((k) => queries[k]));
  const out = {} as Record<K, number>;
  results.forEach((r, i) => {
    if (r.error) throw new Error(`count ${keys[i]} failed: ${r.error.message}`);
    out[keys[i]] = r.count ?? 0;
  });
  return out;
}

export async function overview(now: Date): Promise<Overview> {
  const client = db();
  const dayStart = taipeiDayStartIso(now);
  const dayMs = 24 * 60 * 60 * 1000;
  const since7 = new Date(Date.parse(dayStart) - 6 * dayMs).toISOString();
  const since30 = new Date(Date.parse(dayStart) - 29 * dayMs).toISOString();
  const wo = () => client.from("work_orders").select("id", { count: "exact", head: true }).eq("is_demo", false);
  const cs = () => client.from("intake_sessions").select("id", { count: "exact", head: true }).eq("is_demo", false);
  const c = await counts({
    total: wo(),
    today: wo().gte("created_at", dayStart),
    d7: wo().gte("created_at", since7),
    d30: wo().gte("created_at", since30),
    st_open: wo().eq("status", "open"),
    st_in_progress: wo().eq("status", "in_progress"),
    st_done: wo().eq("status", "done"),
    sn_none: wo().is("station", null),
    sn_output: wo().eq("station", "output"),
    sn_process: wo().eq("station", "process"),
    sn_accessory: wo().eq("station", "accessory"),
    sn_packed: wo().eq("station", "packed"),
    sn_delivered: wo().eq("station", "delivered"),
    unmatched: wo().eq("product_matched", false),
    ftp_pending: wo().eq("ftp_status", "pending"),
    ftp_failed: wo().eq("ftp_status", "failed"),
    ftp_ok: wo().eq("ftp_status", "ok"),
    th_pending: wo().eq("thumbnail_status", "pending"),
    th_failed: wo().eq("thumbnail_status", "failed"),
    th_unsupported: wo().eq("thumbnail_status", "unsupported"),
    cases_total: cs(),
    cases_today: cs().gte("created_at", dayStart),
    cases_submitted: cs().eq("status", "submitted"),
  });
  return {
    generated_at: now.toISOString(),
    work_orders: {
      total: c.total,
      created_today: c.today,
      created_last_7_days: c.d7,
      created_last_30_days: c.d30,
      by_status: { open: c.st_open, in_progress: c.st_in_progress, done: c.st_done },
      by_station: {
        none: c.sn_none,
        output: c.sn_output,
        process: c.sn_process,
        accessory: c.sn_accessory,
        packed: c.sn_packed,
        delivered: c.sn_delivered,
      },
      unmatched_product: c.unmatched,
    },
    ftp: { pending: c.ftp_pending, failed: c.ftp_failed, ok: c.ftp_ok },
    thumbnails: { pending: c.th_pending, failed: c.th_failed, unsupported: c.th_unsupported },
    cases: { total: c.cases_total, created_today: c.cases_today, submitted: c.cases_submitted },
    recent_scans: await recentScans(5),
  };
}

/** 跨工單的最近掃描事件，只含正式工單（inner join work_orders 並濾 is_demo=false）。 */
export async function recentScans(limit: number): Promise<RecentScan[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (db() as any)
    .from("work_order_events")
    .select("station, scanned_at, admin_name, note, work_orders!inner(order_no, customer_name, is_demo)")
    .eq("work_orders.is_demo", false)
    .order("scanned_at", { ascending: false })
    .limit(Math.min(Math.max(Math.trunc(limit), 1), 100));
  if (error) throw new Error(`recent scans failed: ${error.message}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map((row) => {
    const order = Array.isArray(row.work_orders) ? row.work_orders[0] : row.work_orders;
    return {
      order_no: order?.order_no ?? null,
      customer_name: order?.customer_name ?? null,
      station: row.station as StationKey,
      scanned_at: row.scanned_at,
      admin_name: row.admin_name ?? null,
      note: row.note ?? null,
    };
  });
}

export async function listProductionWorkOrders(filters: WorkOrderListFilters): Promise<WorkOrderListResult> {
  return listWorkOrders({ ...filters, includeDemo: false }, { throwOnError: true });
}

/** 依參照找正式工單（demo 一律查不到）。參照看不懂回 null。 */
export async function findWorkOrder(ref: string): Promise<WorkOrder | null> {
  const parsed = parseWorkOrderRef(ref);
  if (!parsed) return null;
  const { data, error } = await db()
    .from("work_orders")
    .select("*")
    .eq(parsed.column, parsed.value)
    .eq("is_demo", false)
    .maybeSingle();
  if (error) throw new Error(`work_orders lookup failed: ${error.message}`);
  return (data as WorkOrder | null) ?? null;
}

export async function workOrderItems(orderId: string): Promise<WorkOrderItem[]> {
  const { data, error } = await db()
    .from("work_order_items")
    .select("*")
    .eq("work_order_id", orderId)
    .order("kind", { ascending: true })
    .order("sort", { ascending: true });
  if (error) throw new Error(`work_order_items failed: ${error.message}`);
  return (data as WorkOrderItem[] | null) ?? [];
}

export async function workOrderEvents(orderId: string, limit = 200): Promise<WorkOrderEvent[]> {
  const { data, error } = await db()
    .from("work_order_events")
    .select("*")
    .eq("work_order_id", orderId)
    .order("scanned_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`work_order_events failed: ${error.message}`);
  return (data as WorkOrderEvent[] | null) ?? [];
}

export async function signPreviewUrls(paths: Array<string | null>, seconds: number): Promise<Array<string | null>> {
  return signedPrintUrls(paths, seconds);
}

/* ------------------------------------------------------------------ 案件／會員 */

const CASE_COLUMNS =
  "id, contact_name, contact_email, contact_phone, status, message_count, submitted_count, last_file_name, member_id, created_at, updated_at";

export type CaseListRow = Pick<
  IntakeSession,
  | "id"
  | "contact_name"
  | "contact_email"
  | "contact_phone"
  | "status"
  | "message_count"
  | "submitted_count"
  | "last_file_name"
  | "created_at"
  | "updated_at"
> & { member_id: string | null };

export async function listCases(opts: {
  q?: string | null;
  status?: string | null;
  limit: number;
  offset: number;
}): Promise<{ rows: CaseListRow[]; total: number }> {
  let query = db().from("intake_sessions").select(CASE_COLUMNS, { count: "exact" }).eq("is_demo", false);
  if (opts.status) query = query.eq("status", opts.status);
  const term = buildWorkOrderSearchTerm(opts.q);
  if (term) {
    const p = `%${term}%`;
    query = query.or(
      [`contact_name.ilike.${p}`, `contact_email.ilike.${p}`, `contact_phone.ilike.${p}`, `last_file_name.ilike.${p}`].join(",")
    );
  }
  const { data, count, error } = await query
    .order("updated_at", { ascending: false })
    .range(opts.offset, opts.offset + opts.limit - 1);
  if (error) throw new Error(`intake_sessions list failed: ${error.message}`);
  return { rows: (data as CaseListRow[] | null) ?? [], total: count ?? 0 };
}

export type CaseDetail = Pick<
  IntakeSession,
  | "id"
  | "session_id"
  | "contact_name"
  | "contact_email"
  | "contact_phone"
  | "messages"
  | "message_count"
  | "submitted_count"
  | "status"
  | "last_file_name"
  | "created_at"
  | "updated_at"
  | "is_demo"
> & { member_id: string | null };

/** 正式案件（不選 user_ip／user_agent）。id 不是 UUID 直接回 null；查詢失敗 throw。 */
export async function getCase(id: string): Promise<CaseDetail | null> {
  if (!UUID_RE.test(id)) return null;
  const { data, error } = await db()
    .from("intake_sessions")
    .select(
      "id, session_id, contact_name, contact_email, contact_phone, messages, message_count, submitted_count, status, last_file_name, member_id, created_at, updated_at, is_demo"
    )
    .eq("id", id)
    .eq("is_demo", false)
    .maybeSingle();
  if (error) throw new Error(`intake_sessions lookup failed: ${error.message}`);
  return (data as CaseDetail | null) ?? null;
}

export type CaseOrderRow = SessionWorkOrderRow & { status: string; station: string | null; created_at: string };

/**
 * 案件底下的正式工單。⚠️ 參數是 intake_sessions.session_id（前端產生的那組，建單時存進 work_orders.session_id），
 * 不是 intake_sessions.id——後台案件頁同樣用 c.session_id（app/admin/(shell)/cases/[id]/page.tsx）。查詢失敗 throw。
 */
export async function caseOrders(sessionKey: string): Promise<CaseOrderRow[]> {
  const { data, error } = await db()
    .from("work_orders")
    .select("id, order_no, product_name, material_raw, product_matched, file_name, status, station, created_at")
    .eq("session_id", sessionKey)
    .eq("is_demo", false)
    .order("created_at", { ascending: false });
  if (error) throw new Error(`case orders failed: ${error.message}`);
  return (data as CaseOrderRow[] | null) ?? [];
}

const MEMBER_COLUMNS =
  "id, phone, phone_display, name, company, email, address, status, credit_status, payment_terms, paid_order_count, first_paid_at, last_order_at, last_login_at, created_at";

export type MemberRow = {
  id: string;
  phone: string;
  phone_display: string | null;
  name: string;
  company: string | null;
  email: string | null;
  address: string | null;
  status: string;
  credit_status: string | null;
  payment_terms: string | null;
  paid_order_count: number | null;
  first_paid_at: string | null;
  last_order_at: string | null;
  last_login_at: string | null;
  created_at: string;
};

export async function listMembers(opts: {
  q?: string | null;
  status?: string | null;
  limit: number;
  offset: number;
}): Promise<{ rows: MemberRow[]; total: number }> {
  let query = db().from("members").select(MEMBER_COLUMNS, { count: "exact" }).eq("is_demo", false);
  if (opts.status) query = query.eq("status", opts.status);
  const term = buildWorkOrderSearchTerm(opts.q);
  if (term) {
    const p = `%${term}%`;
    const parts = [`name.ilike.${p}`, `company.ilike.${p}`, `email.ilike.${p}`, `phone_display.ilike.${p}`, `phone.ilike.${p}`];
    const digits = term.replace(/\D/g, "");
    if (digits) parts.push(`phone.ilike.%${digits}%`);
    query = query.or(parts.join(","));
  }
  const { data, count, error } = await query
    .order("created_at", { ascending: false })
    .range(opts.offset, opts.offset + opts.limit - 1);
  if (error) throw new Error(`members list failed: ${error.message}`);
  return { rows: (data as MemberRow[] | null) ?? [], total: count ?? 0 };
}

/** 會員 id（UUID）或手機號碼 → 正式會員（不含密碼、重設 token 等欄位）。 */
export async function getMember(ref: string): Promise<MemberRow | null> {
  const s = String(ref ?? "").trim();
  if (!s) return null;
  let query = db().from("members").select(MEMBER_COLUMNS).eq("is_demo", false);
  if (UUID_RE.test(s)) query = query.eq("id", s);
  else {
    const phone = normalizePhone(s);
    if (!/^\d{8,15}$/.test(phone)) return null;
    query = query.eq("phone", phone);
  }
  const { data, error } = await query.maybeSingle();
  if (error) throw new Error(`members lookup failed: ${error.message}`);
  return (data as MemberRow | null) ?? null;
}

export type MemberOrderRow = {
  id: string;
  order_no: string | null;
  file_name: string;
  design_name: string | null;
  product_name: string | null;
  total_qty: number | null;
  status: string;
  station: string | null;
  delivery_date: string | null;
  ftp_status: string | null;
  created_at: string;
};

export async function memberOrders(memberId: string, limit: number): Promise<MemberOrderRow[]> {
  const { data, error } = await db()
    .from("work_orders")
    .select("id, order_no, file_name, design_name, product_name, total_qty, status, station, delivery_date, ftp_status, created_at")
    .eq("member_id", memberId)
    .eq("is_demo", false)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`member orders failed: ${error.message}`);
  return (data as MemberOrderRow[] | null) ?? [];
}

/* ------------------------------------------------------------------ ERP */

export async function lookupProduct(spec: string): Promise<ProductResolution> {
  return resolveProductForOrder(spec, "", { throwOnError: true });
}

export type ProductSearchRow = {
  code: string;
  name: string | null;
  subcategory_code: string | null;
  unit: string | null;
  sides: string | null;
  size_l: number | null;
  size_w: number | null;
  work_days: number | null;
  active: number | null;
  web_sellable: number | null;
  note: string | null;
};

/** ERP 商品主檔關鍵字搜尋（名稱或商品碼）。刻意不選 base_unit_price：主檔有大量 888／8888 哨兵值，不能拿來報價。 */
export async function searchProducts(q: string, limit: number): Promise<ProductSearchRow[]> {
  const term = buildWorkOrderSearchTerm(q);
  if (!term) return [];
  const p = `%${term}%`;
  const { data, error } = await db()
    .from("erp_product_master")
    .select("code, name, subcategory_code, unit, sides, size_l, size_w, work_days, active, web_sellable, note")
    .or(`name.ilike.${p},code.ilike.${p}`)
    .order("code", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`erp_product_master search failed: ${error.message}`);
  return (data as ProductSearchRow[] | null) ?? [];
}

export async function processingItems(): Promise<ProcessingItemOption[]> {
  return listProcessingItems();
}

export async function siteImages(): Promise<SiteImageAdminRecord[]> {
  return listSiteImageRecords();
}

export async function myMcpAudit(adminId: string, limit: number): Promise<AuditLogRow[]> {
  return listMcpAudit({ actorId: adminId, limit, mcpOnly: true });
}

/* ------------------------------------------------------------------ 寫入 */

export type ConditionalUpdate = { ok: true; row: WorkOrder } | { ok: false; reason: "conflict" | "error"; message?: string };

/**
 * 條件式更新正式工單：updated_at 必須仍等於預覽時看到的值（樂觀鎖；work_orders 的 trigger 每次 update 都會改 updated_at），
 * 不符＝這段時間有人（或另一個 AI 呼叫）改過 → conflict，什麼都不寫。
 */
export async function updateWorkOrderIfUnchanged(
  id: string,
  values: Record<string, unknown>,
  expectedUpdatedAt: string
): Promise<ConditionalUpdate> {
  const { data, error } = await db()
    .from("work_orders")
    .update(values)
    .eq("id", id)
    .eq("is_demo", false)
    .eq("updated_at", expectedUpdatedAt)
    .select("*");
  if (error) return { ok: false, reason: "error", message: error.message };
  const row = ((data ?? []) as WorkOrder[])[0];
  if (!row) return { ok: false, reason: "conflict" };
  return { ok: true, row };
}

export async function replaceItems(
  orderId: string,
  kind: "processing" | "accessory",
  rows: WorkOrderItemInput[]
): Promise<WorkOrderItem[] | null> {
  return replaceWorkOrderItems(orderId, kind, rows);
}

export async function recordStationScan(input: {
  orderNo: string;
  station: StationKey;
  adminId: string;
  adminName: string;
}): Promise<RecordScanResult> {
  return recordScan({ raw: input.orderNo, fallbackStation: input.station, adminId: input.adminId, adminName: input.adminName });
}

/** 手動補一筆站別事件（set_work_order_status 用，note 寫明是手動改狀態）。回 false＝沒寫進去。 */
export async function insertStationEvent(input: {
  workOrderId: string;
  station: StationKey;
  adminId: string;
  adminName: string;
  note: string;
}): Promise<boolean> {
  const { error } = await db().from("work_order_events").insert({
    work_order_id: input.workOrderId,
    station: input.station,
    admin_id: input.adminId,
    admin_name: input.adminName,
    note: input.note.slice(0, 300),
  });
  if (error) console.error("[mcp] 補站別事件失敗", error.message);
  return !error;
}

/** 走既有租約搶佔產一次縮圖（產圖模組 dynamic import，只有真的要產才載入 sharp／PDFium）。 */
export async function regenerateThumbnail(order: WorkOrder): Promise<ThumbnailGenerateResponse & { thumbnail_path: string | null }> {
  const [{ ensureThumbnail }, { thumbnailGenerateResponse }] = await Promise.all([
    import("@/lib/thumbnail/generate"),
    import("@/lib/thumbnail/response"),
  ]);
  const result = await ensureThumbnail(order);
  return { ...thumbnailGenerateResponse(result), thumbnail_path: result.confirmed ? result.row.thumbnail_path : null };
}

export async function ftpRow(orderId: string): Promise<FtpRow | null | undefined> {
  const { readFtpRow } = await import("@/lib/ftp/push");
  return readFtpRow(orderId);
}

/** 人工／MCP 重推：與後台「重推 NAS」同一個狀態機（tries 歸 0 再推一次）。basic-ftp 在推的時候才載入。 */
export async function retryFtp(row: FtpRow): Promise<FtpAttemptOutcome> {
  const { attemptFtpPush } = await import("@/lib/ftp/push");
  return attemptFtpPush(row, { resetTries: true });
}

export async function ftpPreviewPath(order: Pick<WorkOrder, "storage_path" | "file_name" | "customer_name">) {
  const { previewFtpRemotePath } = await import("@/lib/ftp/push");
  return previewFtpRemotePath(order);
}

export async function signOriginal(path: string, fileName: string, seconds: number): Promise<string | null> {
  return signedPrintUrl(path, seconds, fileName);
}

export const productionData = {
  overview,
  recentScans,
  listWorkOrders: listProductionWorkOrders,
  findWorkOrder,
  workOrderItems,
  workOrderEvents,
  signPreviewUrls,
  listCases,
  getCase,
  caseOrders,
  listMembers,
  getMember,
  memberOrders,
  lookupProduct,
  searchProducts,
  processingItems,
  siteImages,
  myMcpAudit,
  updateWorkOrderIfUnchanged,
  replaceItems,
  recordStationScan,
  insertStationEvent,
  regenerateThumbnail,
  ftpRow,
  retryFtp,
  ftpPreviewPath,
  signOriginal,
};

export type McpData = typeof productionData;
