import { createHash } from "node:crypto";
import { z } from "zod";
import { progressLabel } from "@/lib/members";
import { canClaimThumbnail, isThumbnailInProgress, thumbnailTries, THUMBNAIL_MAX_TRIES } from "@/lib/thumbnail/policy";
import { deriveOrderProgress } from "@/lib/workOrderStations";
import { normalizeItemQty } from "@/lib/workOrderItems";
import { validateWorkOrderPatch } from "@/lib/workOrderValidation";
import { STATION_LABELS, type StationKey } from "@/lib/workOrder/barcode";
import { EDITABLE_FIELDS, type EditableField, type WorkOrderItem, type WorkOrderItemInput } from "@/lib/workOrders";
import { aiEventName } from "../actor";
import type { McpDeps } from "../deps";
import {
  DRY_RUN_ARG,
  DRY_RUN_NOTE,
  EXPECTED_UPDATED_AT_ARG,
  ORDER_ARG,
  PREVIEW_TOKEN_ARG,
  previewThenRun,
  WRITE,
  type Plan,
} from "../shared";
import { stationLabel, thumbnailView } from "../views";
import { loadProductionOrder } from "./read";
import type { ToolRegistrar } from "./registrar";

/** update_work_order 可改的欄位＝後台 20 欄白名單扣掉 status、station（那兩個走 set_work_order_status／record_station）。 */
export const MCP_EDITABLE_FIELDS = EDITABLE_FIELDS.filter((f) => f !== "status" && f !== "station") as Exclude<
  EditableField,
  "status" | "station"
>[];

const FIELD_LABELS: Record<(typeof MCP_EDITABLE_FIELDS)[number], string> = {
  customer_no: "客戶編號",
  customer_phone: "客戶電話",
  contact_person: "聯絡人",
  delivery_date: "交貨日（YYYY-MM-DD）",
  delivery_method: "交貨方式",
  draft_count: "稿數（0-999999 整數）",
  single_qty: "單稿數量（0-999999 整數）",
  processing_items: "加工說明（單行文字）",
  receiver: "接單人員",
  machine_model: "機台",
  lamination: "護貝膜",
  ink_type: "油墨類別",
  print_method: "列印方式",
  plate_material: "版材",
  remark: "備註（2000 字內）",
  ship_name: "收件人",
  ship_phone: "收件電話（數字、+ - ( ) 空白）",
  ship_address: "寄送地址（500 字內）",
};

const fieldValue = z.union([z.string().max(2000), z.number(), z.null()]);
const FIELDS_SCHEMA = z
  .object(
    Object.fromEntries(
      MCP_EDITABLE_FIELDS.map((f) => [f, fieldValue.optional().describe(`${FIELD_LABELS[f]}；null 或空字串＝清空`)])
    ) as Record<(typeof MCP_EDITABLE_FIELDS)[number], z.ZodOptional<typeof fieldValue>>
  )
  .strict();

function same(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return String(a) === String(b);
}

function itemsFingerprint(items: WorkOrderItem[]): string {
  const canon = items
    .slice()
    .sort((x, y) => x.sort - y.sort)
    .map((i) => [i.sort, i.code, i.name, i.qty === null ? null : Number(i.qty), i.unit]);
  return createHash("sha256").update(JSON.stringify(canon)).digest("base64url").slice(0, 32);
}

const STALE = "工單在預覽之後已經被改過（可能是同事在後台改的，或另一次 AI 操作），這次沒有執行。請重新預覽（不帶 expected_* 參數）。";
const NEED_PREVIEW = "正式執行必須帶預覽回傳的 confirm_args（含 expected_updated_at）。請先用 dry_run 預覽一次。";

export function registerWriteTools(server: ToolRegistrar, deps: McpDeps) {
  /* ---------------------------------------------------------- update_work_order */
  server.registerTool(
    "update_work_order",
    {
      title: "修改工單欄位",
      description:
        "修改一張正式工單的手動欄位（客戶編號、電話、聯絡人、交貨日／方式、稿數、單稿數量、加工說明文字、接單人員、機台、護貝膜、油墨、" +
        "列印方式、版材、備註、收件人、收件電話、寄送地址）。不能改狀態與站別（請用 set_work_order_status／record_station）。" +
        "驗證規則跟後台表單同一份。" +
        DRY_RUN_NOTE,
      inputSchema: z.object({
        order: ORDER_ARG,
        fields: FIELDS_SCHEMA.describe("要改的欄位與新值（只帶要改的）"),
        expected_updated_at: EXPECTED_UPDATED_AT_ARG,
        preview_token: PREVIEW_TOKEN_ARG,
        dry_run: DRY_RUN_ARG,
      }),
      annotations: WRITE,
    },
    async (args) =>
      previewThenRun(deps, "update_work_order", args, async (): Promise<Plan> => {
        const found = await loadProductionOrder(deps, args.order);
        if (!found.ok) return found;
        const order = found.order;
        const fields = (args.fields ?? {}) as Record<string, unknown>;
        if (Object.keys(fields).length === 0) return { ok: false, error: "沒有指定要改的欄位。" };
        const v = validateWorkOrderPatch(fields);
        if (!v.ok) {
          return {
            ok: false,
            error: `欄位驗證失敗：${Object.entries(v.errors)
              .map(([k, m]) => `${k}：${m}`)
              .join("；")}`,
          };
        }
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        const values: Record<string, unknown> = {};
        for (const [k, to] of Object.entries(v.values)) {
          const from = (order as unknown as Record<string, unknown>)[k];
          if (same(from, to)) continue;
          changes[k] = { from: from ?? null, to };
          values[k] = to;
        }
        const ref = `${order.order_no ?? order.id}`;
        const stale = args.expected_updated_at !== undefined && args.expected_updated_at !== order.updated_at;
        const nothing = Object.keys(values).length === 0;
        return {
          ok: true,
          ref,
          entity: "work_order",
          entityId: order.id,
          current: Object.fromEntries(Object.keys(fields).map((k) => [k, (order as unknown as Record<string, unknown>)[k] ?? null])),
          changes,
          warnings: [],
          willExecute: !nothing && !stale && (args.dry_run !== false || args.expected_updated_at !== undefined),
          blockedReason: stale ? STALE : nothing ? "所有欄位都跟目前一樣，沒有東西要改。" : NEED_PREVIEW,
          confirmArgs: { order: order.id, fields: values, expected_updated_at: order.updated_at },
          execute: async () => {
            const r = await deps.data.updateWorkOrderIfUnchanged(order.id, values, order.updated_at);
            if (!r.ok) return { ok: false, error: r.reason === "conflict" ? STALE : "寫入失敗，資料沒有被改動。請稍後再試。" };
            return {
              ok: true,
              result: { changed: changes, updated_at: r.row.updated_at },
              auditDiff: { updated_at: r.row.updated_at },
            };
          },
        };
      })
  );

  /* ---------------------------------------------------------- set_work_order_items */
  server.registerTool(
    "set_work_order_items",
    {
      title: "設定加工說明／配件明細",
      description:
        "整組取代一張正式工單的加工說明（kind=processing）或配件明細（kind=accessory）。每列只收 ERP 加工主檔的代碼" +
        "（先用 list_processing_items 查），名稱由主檔帶入；單位沒填就用主檔的。既有的「舊資料列」（沒有代碼）要保留的話，" +
        "用 legacy_name 原樣帶回它的名稱；沒帶到的列會被移除（預覽會列出）。最多 30 列。" +
        DRY_RUN_NOTE,
      inputSchema: z.object({
        order: ORDER_ARG,
        kind: z.enum(["processing", "accessory"]).describe("processing 加工說明／accessory 配件明細"),
        items: z
          .array(
            z
              .object({
                code: z.string().trim().min(1).max(40).optional().describe("ERP 加工主檔代碼，例 ZA0024"),
                legacy_name: z.string().trim().min(1).max(200).optional().describe("保留既有的無代碼舊資料列時，帶它的名稱"),
                qty: z.union([z.number().min(0).max(999999), z.string().max(20), z.null()]).optional().describe("數量"),
                unit: z.string().trim().max(20).nullable().optional().describe("單位，不填用主檔的"),
              })
              .strict()
          )
          .max(30)
          .describe("新的完整清單（空陣列＝清空）"),
        expected_items_hash: z.string().max(64).optional().describe("預覽回傳的 confirm_args 裡的值，原樣帶回即可"),
        preview_token: PREVIEW_TOKEN_ARG,
        dry_run: DRY_RUN_ARG,
      }),
      annotations: WRITE,
    },
    async (args) =>
      previewThenRun(deps, "set_work_order_items", args, async (): Promise<Plan> => {
        const found = await loadProductionOrder(deps, args.order);
        if (!found.ok) return found;
        const order = found.order;
        const kind = args.kind as "processing" | "accessory";
        const [allItems, catalog] = await Promise.all([deps.data.workOrderItems(order.id), deps.data.processingItems()]);
        if (catalog.length === 0) return { ok: false, error: "ERP 加工主檔讀不到（可能暫時異常），請稍後再試。資料沒有被改動。" };
        const current = allItems.filter((i) => i.kind === kind);
        const byCode = new Map(catalog.map((c) => [c.code, c]));
        const legacyNames = new Set(current.filter((i) => !i.code).map((i) => i.name));
        const rows: WorkOrderItemInput[] = [];
        const problems: string[] = [];
        (args.items as Array<{ code?: string; legacy_name?: string; qty?: number | string | null; unit?: string | null }>).forEach(
          (r, idx) => {
            const qty = normalizeItemQty(r.qty);
            const unit = typeof r.unit === "string" && r.unit.trim() ? r.unit.trim() : null;
            if (r.code && r.legacy_name) {
              problems.push(`第 ${idx + 1} 列：code 與 legacy_name 只能擇一`);
            } else if (r.code) {
              const c = byCode.get(r.code);
              if (!c) problems.push(`第 ${idx + 1} 列：ERP 加工主檔沒有代碼「${r.code}」`);
              else rows.push({ code: c.code, name: c.name, qty, unit: unit ?? c.unit ?? null });
            } else if (r.legacy_name) {
              if (!legacyNames.has(r.legacy_name)) problems.push(`第 ${idx + 1} 列：「${r.legacy_name}」不是這張工單既有的無代碼舊資料列`);
              else rows.push({ code: null, name: r.legacy_name, qty, unit });
            } else {
              problems.push(`第 ${idx + 1} 列：要帶 code（或保留舊資料列用 legacy_name）`);
            }
          }
        );
        if (problems.length) return { ok: false, error: problems.join("；") };

        const view = (i: { code?: string | null; name: string; qty?: number | string | null; unit?: string | null }) => ({
          code: i.code ?? null,
          name: i.name,
          qty: i.qty === null || i.qty === undefined || i.qty === "" ? null : Number(i.qty),
          unit: i.unit ?? null,
        });
        const before = current.map(view);
        const after = rows.map(view);
        const key = (i: { code: string | null; name: string }) => `${i.code ?? ""}|${i.name}`;
        const afterKeys = new Set(after.map(key));
        const beforeKeys = new Set(before.map(key));
        const removed = before.filter((i) => !afterKeys.has(key(i)));
        const added = after.filter((i) => !beforeKeys.has(key(i)));
        const unchanged = JSON.stringify(before) === JSON.stringify(after);
        const hash = itemsFingerprint(current);
        const stale = args.expected_items_hash !== undefined && args.expected_items_hash !== hash;
        const warnings: string[] = [];
        if (removed.length) warnings.push(`會移除 ${removed.length} 列：${removed.map((i) => i.name).join("、")}`);
        const label = kind === "processing" ? "加工說明" : "配件明細";
        return {
          ok: true,
          ref: `${order.order_no ?? order.id} 的${label}`,
          entity: "work_order",
          entityId: order.id,
          current: before,
          changes: { kind, before, after, added, removed },
          warnings,
          willExecute: !unchanged && !stale && (args.dry_run !== false || args.expected_items_hash !== undefined),
          blockedReason: stale
            ? STALE
            : unchanged
              ? "新清單跟目前完全一樣，沒有東西要改。"
              : "正式執行必須帶預覽回傳的 confirm_args（含 expected_items_hash）。請先用 dry_run 預覽一次。",
          confirmArgs: {
            order: order.id,
            kind,
            items: args.items,
            expected_items_hash: hash,
          },
          execute: async () => {
            // 執行前再比一次（另一個請求可能剛好在 plan 之後改了明細）
            const latest = (await deps.data.workOrderItems(order.id)).filter((i) => i.kind === kind);
            if (itemsFingerprint(latest) !== hash) return { ok: false, error: STALE };
            const saved = await deps.data.replaceItems(order.id, kind, rows);
            if (!saved) return { ok: false, error: "寫入失敗，明細沒有被改動。請稍後再試。" };
            return { ok: true, result: { kind, items: saved.map(view) }, auditDiff: { count: saved.length } };
          },
        };
      })
  );

  /* ---------------------------------------------------------- record_station */
  server.registerTool(
    "record_station",
    {
      title: "回報站別（代替掃描）",
      description:
        "代替現場掃描槍，替一張正式工單記一筆站別事件：output 輸出／process 加工／accessory 配件／packed 包裝完成，" +
        "並依全部事件重算目前站別與狀態（客人在會員頁會看到「製作中」）。事件的回報人會記成「你的名字（AI）」。" +
        "送貨簽收請用 mark_delivered（兩步確認）。同一站重複回報照樣記一筆、標示重複。" +
        DRY_RUN_NOTE,
      inputSchema: z.object({
        order: ORDER_ARG,
        station: z.enum(["output", "process", "accessory", "packed"]).describe("站別"),
        expected_updated_at: EXPECTED_UPDATED_AT_ARG,
        preview_token: PREVIEW_TOKEN_ARG,
        dry_run: DRY_RUN_ARG,
      }),
      annotations: WRITE,
    },
    async (args) =>
      previewThenRun(deps, "record_station", args, async (): Promise<Plan> => {
        const found = await loadProductionOrder(deps, args.order);
        if (!found.ok) return found;
        const order = found.order;
        if (!order.order_no) return { ok: false, error: "這張工單沒有工單編號，無法記錄站別。" };
        const station = args.station as StationKey;
        const events = await deps.data.workOrderEvents(order.id, 1000);
        const now = deps.now().toISOString();
        const next = deriveOrderProgress([...events.map((e) => ({ station: e.station, scanned_at: e.scanned_at })), { station, scanned_at: now }]);
        const duplicate = events.some((e) => e.station === station);
        const stale = args.expected_updated_at !== undefined && args.expected_updated_at !== order.updated_at;
        const actor = deps.actor();
        const warnings: string[] = [];
        if (duplicate) warnings.push(`這張工單已經回報過「${STATION_LABELS[station]}」，再記一次會標示為重複。`);
        if (order.status !== next.status) warnings.push(`客人看到的狀態會從「${progressLabel(order.status)}」變成「${progressLabel(next.status)}」。`);
        return {
          ok: true,
          ref: `${order.order_no} → ${STATION_LABELS[station]}`,
          entity: "work_order",
          entityId: order.id,
          current: { station: order.station, station_label: stationLabel(order.station), status: order.status, status_label: progressLabel(order.status) },
          changes: {
            new_event: { station, station_label: STATION_LABELS[station], admin_name: aiEventName(actor) },
            station: { from: order.station, to: next.station },
            status: { from: order.status, to: next.status },
            duplicate,
          },
          warnings,
          willExecute: !stale && (args.dry_run !== false || args.expected_updated_at !== undefined),
          blockedReason: stale ? STALE : NEED_PREVIEW,
          confirmArgs: { order: order.order_no, station, expected_updated_at: order.updated_at },
          execute: async () => {
            const r = await deps.data.recordStationScan({
              orderNo: order.order_no as string,
              station,
              adminId: actor.adminId,
              adminName: aiEventName(actor),
            });
            if (!r.ok) {
              const msg: Record<string, string> = {
                order_not_found: "找不到這張工單。",
                demo_read_only: "這是 demo 展示資料，已拒絕。",
                bad_payload: "工單編號或站別格式不正確。",
                scan_failed: "記錄失敗（資料庫暫時異常），請稍後再試。",
              };
              return { ok: false, error: msg[r.error] ?? "記錄失敗。" };
            }
            return {
              ok: true,
              result: {
                station: r.station,
                station_label: r.stationLabel,
                duplicate: r.duplicate,
                progress: { ...r.progress, status_label: progressLabel(r.progress.status) },
              },
              auditDiff: { station, duplicate: r.duplicate, progress: r.progress },
            };
          },
        };
      })
  );

  /* ---------------------------------------------------------- regenerate_thumbnail */
  server.registerTool(
    "regenerate_thumbnail",
    {
      title: "補產縮圖",
      description:
        "替還沒有縮圖的正式工單產一次縮圖（跟收檔背景、工單頁用同一套：先搶產圖租約，別人正在產就不重複產；" +
        `已有縮圖、人工補的圖、不支援的格式、或自動產圖已試滿 ${THUMBNAIL_MAX_TRIES} 次都不會再產，需要人工在後台補圖）。` +
        "可能要 5–30 秒。" +
        DRY_RUN_NOTE,
      inputSchema: z.object({ order: ORDER_ARG, preview_token: PREVIEW_TOKEN_ARG, dry_run: DRY_RUN_ARG }),
      annotations: WRITE,
    },
    async (args) =>
      previewThenRun(deps, "regenerate_thumbnail", args, async (): Promise<Plan> => {
        const found = await loadProductionOrder(deps, args.order);
        if (!found.ok) return found;
        const order = found.order;
        const claimable = canClaimThumbnail(order);
        let blocked = "";
        if (!claimable) {
          if (order.thumbnail_path) blocked = order.thumbnail_status === "manual" ? "這張工單的縮圖是人工補的，不會被自動產圖覆蓋。" : "這張工單已經有縮圖了。";
          else if (order.thumbnail_status === "unsupported") blocked = "原始檔格式不支援自動產縮圖（或檔案太大），請在後台人工補圖。";
          else if (isThumbnailInProgress(order)) blocked = "別人（收檔背景或工單頁）正在產這張的縮圖，請稍後用 get_work_order 看結果。";
          else if (thumbnailTries(order.thumbnail_meta) >= THUMBNAIL_MAX_TRIES) blocked = `自動產圖已試滿 ${THUMBNAIL_MAX_TRIES} 次，不會再自動產，請在後台人工補圖。`;
          else blocked = "目前狀態不能自動產縮圖。";
        }
        return {
          ok: true,
          ref: `${order.order_no ?? order.id} 的縮圖`,
          entity: "work_order",
          entityId: order.id,
          current: thumbnailView(order),
          changes: claimable ? { action: "搶產圖租約後產一次縮圖（JPEG，長邊 1200px）" } : {},
          warnings: [],
          willExecute: claimable,
          blockedReason: blocked,
          confirmArgs: { order: order.id },
          execute: async () => {
            const r = await deps.data.regenerateThumbnail(order);
            const urls = r.thumbnail_path ? await deps.data.signPreviewUrls([r.thumbnail_path], 600) : [null];
            if (r.inProgress && !r.hasThumbnail) {
              return { ok: true, result: { has_thumbnail: false, in_progress: true, message: "別人正在產這張的縮圖，請稍後再看。" } };
            }
            return {
              ok: true,
              result: {
                has_thumbnail: r.hasThumbnail,
                status: r.status,
                reason: r.reason,
                retryable: r.retryable,
                preview_url: urls[0] ?? null,
                preview_expires_in_seconds: urls[0] ? 600 : null,
                message: r.hasThumbnail ? "縮圖已產生。" : "這次沒有產出縮圖（見 status／reason）。",
              },
              auditDiff: { has_thumbnail: r.hasThumbnail, status: r.status, reason: r.reason },
            };
          },
        };
      })
  );
}

