import { z } from "zod";
import { guidanceFromErrors, parseFilename } from "@/lib/filename/parser";
import { progressLabel } from "@/lib/members";
import type { WorkOrder } from "@/lib/workOrders";
import type { McpDeps } from "../deps";
import { errText, jsonText, ORDER_ARG, READ_ONLY, readTool, UNTRUSTED_NOTE } from "../shared";
import {
  eventView,
  ftpView,
  itemView,
  stationLabel,
  thumbnailView,
  workOrderDetailView,
  workOrderListView,
} from "../views";
import type { ToolRegistrar } from "./registrar";

const PREVIEW_URL_SECONDS = 600;
const STATUS_ENUM = z.enum(["open", "in_progress", "done"]);
const STATION_ENUM = z.enum(["output", "process", "accessory", "packed", "delivered"]);
const PAGE_ARG = z.number().int().min(1).max(100000).optional().describe("第幾頁（從 1 開始），預設 1");
const PAGE_SIZE_ARG = z.number().int().min(1).max(100).optional().describe("每頁幾筆，預設 30，最多 100");

/** 找正式工單；查不到或是 demo 一律回錯誤訊息（工具層再擋一次 demo，資料層已濾 is_demo=false）。 */
export async function loadProductionOrder(
  deps: McpDeps,
  ref: string
): Promise<{ ok: true; order: WorkOrder } | { ok: false; error: string }> {
  const order = await deps.data.findWorkOrder(ref);
  if (!order) {
    return {
      ok: false,
      error: `找不到工單「${ref}」。請用工單編號（例 CK1151211-0023）、12 碼條碼或 UUID；只查得到正式資料（demo 展示資料不開放給 AI）。`,
    };
  }
  if (order.is_demo) return { ok: false, error: "這是 demo 展示資料，MCP 只處理正式資料，已拒絕。" };
  return { ok: true, order };
}

function pageOf(page: number | undefined, size: number | undefined) {
  const pageSize = size ?? 30;
  const p = page ?? 1;
  return { pageSize, page: p, offset: (p - 1) * pageSize };
}

export function registerReadTools(server: ToolRegistrar, deps: McpDeps) {
  server.registerTool(
    "get_overview",
    {
      title: "營運概況（正式資料）",
      description:
        "美強光收稿系統的正式營運數字（只含正式資料，不含後台首頁的 demo 示範數字）：今日／近 7 日／近 30 日新工單數、" +
        "各狀態（已收件 open／製作中 in_progress／已完成 done）與各站別工單數、ERP 未比對到商品的工單數、" +
        "NAS 推送 pending／failed、縮圖 pending／failed／unsupported、收稿案件數，以及最近 5 筆掃描。日期以台北時間計。",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      readTool(deps, "get_overview", { entity: "system", summary: "營運概況" }, async () => {
        const o = await deps.data.overview(deps.now());
        return jsonText({ data_kind: "production", timezone: "Asia/Taipei", ...o });
      })
  );

  server.registerTool(
    "list_work_orders",
    {
      title: "工單列表",
      description:
        "搜尋／篩選正式工單（跟後台「所有工單」同一套查詢），每頁 50 筆。q 比對工單編號、客戶名稱、客戶編號、電話、聯絡人、" +
        "案名、檔名、商品名稱。回傳含客人姓名與電話。" +
        UNTRUSTED_NOTE,
      inputSchema: z.object({
        q: z.string().max(60).optional().describe("關鍵字（最多 40 字，特殊符號會被濾掉）"),
        status: STATUS_ENUM.optional().describe("狀態：open 已收件／in_progress 製作中／done 已完成"),
        station: STATION_ENUM.optional().describe("目前站別：output 輸出／process 加工／accessory 配件／packed 包裝完成／delivered 送貨簽收"),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("接單日下限 YYYY-MM-DD（台北時間）"),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("接單日上限 YYYY-MM-DD（台北時間）"),
        unmatched: z.boolean().optional().describe("true＝只看 ERP 沒比對到商品的工單"),
        sort: z
          .enum(["received_desc", "received_asc", "delivery_asc", "delivery_desc", "order_no_desc"])
          .optional()
          .describe("排序，預設 received_desc（接單日新到舊）"),
        page: PAGE_ARG,
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      readTool(
        deps,
        "list_work_orders",
        { entity: "work_order", summary: "工單列表", diff: { filters: args } },
        async () => {
          const r = await deps.data.listWorkOrders({
            q: args.q ?? null,
            status: args.status ?? null,
            station: args.station ?? null,
            from: args.from ?? null,
            to: args.to ?? null,
            unmatched: args.unmatched ?? null,
            sort: args.sort ?? null,
            page: args.page ?? 1,
            includeDemo: false, // 🔴 只看正式資料（資料層也會再強制一次）
          });
          return jsonText({
            data_kind: "production",
            total: r.total,
            page: r.page,
            page_count: r.pageCount,
            page_size: r.pageSize,
            rows: r.rows.map(workOrderListView),
            more: r.page < r.pageCount ? `還有下一頁（共 ${r.pageCount} 頁），用 page=${r.page + 1} 繼續` : null,
          });
        }
      )
  );

  server.registerTool(
    "get_work_order",
    {
      title: "工單明細",
      description:
        "用工單編號（CK…）、12 碼條碼或 UUID 查一張正式工單：手動欄位、寄送資訊、加工說明／配件明細、站別事件（新到舊 50 筆）、" +
        "NAS 推送狀態、縮圖狀態，以及縮圖／加工示意圖的 10 分鐘預覽網址（只是預覽圖；客人原檔請用 get_original_file_link）。" +
        UNTRUSTED_NOTE,
      inputSchema: z.object({ order: ORDER_ARG }),
      annotations: READ_ONLY,
    },
    async ({ order: ref }) => {
      let entityId: string | null = null;
      return readTool(
        deps,
        "get_work_order",
        {
          entity: "work_order",
          get entityId() {
            return entityId;
          },
          summary: `工單 ${ref}`,
        },
        async () => {
          const found = await loadProductionOrder(deps, ref);
          if (!found.ok) return errText(found.error);
          const order = found.order;
          entityId = order.id;
          const [items, events, urls] = await Promise.all([
            deps.data.workOrderItems(order.id),
            deps.data.workOrderEvents(order.id, 50),
            deps.data.signPreviewUrls([order.thumbnail_path, order.diagram_path], PREVIEW_URL_SECONDS),
          ]);
          return jsonText({
            data_kind: "production",
            work_order: workOrderDetailView(order),
            items: {
              processing: items.filter((i) => i.kind === "processing").map(itemView),
              accessory: items.filter((i) => i.kind === "accessory").map(itemView),
            },
            events: events.map(eventView),
            ftp: ftpView(order),
            thumbnail: thumbnailView(order),
            preview_urls: {
              thumbnail: urls[0] ?? null,
              diagram: urls[1] ?? null,
              expires_in_seconds: PREVIEW_URL_SECONDS,
            },
          });
        }
      );
    }
  );

  server.registerTool(
    "list_cases",
    {
      title: "收稿案件列表",
      description:
        "列出正式收稿案件（客人在官網上傳稿件時建立的對話案件），新到舊。q 比對聯絡人姓名、Email、電話、最後上傳的檔名。" +
        "回傳含聯絡人個資。" +
        UNTRUSTED_NOTE,
      inputSchema: z.object({
        q: z.string().max(60).optional().describe("關鍵字"),
        status: z.string().max(30).optional().describe("案件狀態，例如 submitted（已送件）"),
        page: PAGE_ARG,
        page_size: PAGE_SIZE_ARG,
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      readTool(deps, "list_cases", { entity: "intake_session", summary: "收稿案件列表", diff: { filters: args } }, async () => {
        const { page, pageSize, offset } = pageOf(args.page, args.page_size);
        const r = await deps.data.listCases({ q: args.q ?? null, status: args.status ?? null, limit: pageSize, offset });
        return jsonText({
          data_kind: "production",
          total: r.total,
          page,
          page_size: pageSize,
          rows: r.rows,
          more: offset + r.rows.length < r.total ? `還有更多，用 page=${page + 1} 繼續` : null,
        });
      })
  );

  server.registerTool(
    "get_case",
    {
      title: "收稿案件明細",
      description:
        "查一個正式收稿案件：聯絡資料、狀態、送件數、這個案件建立的工單；include_transcript=true 時附上客人與 AI 收稿助理的對話" +
        "（每則最多 2000 字，最多最近 transcript_max_messages 則）。不提供客人的 IP 與瀏覽器資訊。" +
        UNTRUSTED_NOTE,
      inputSchema: z.object({
        case_id: z.string().uuid().describe("案件 UUID（list_cases 的 id）"),
        include_transcript: z.boolean().optional().describe("要不要附對話紀錄，預設 false"),
        transcript_max_messages: z.number().int().min(1).max(200).optional().describe("最多幾則（取最近的），預設 50"),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      readTool(
        deps,
        "get_case",
        {
          entity: "intake_session",
          entityId: args.case_id,
          summary: `案件 ${args.case_id}${args.include_transcript ? "（含對話）" : ""}`,
        },
        async () => {
          const c = await deps.data.getCase(args.case_id);
          if (!c || c.is_demo) return errText("找不到這個案件（只查得到正式資料）。");
          // 工單的 session_id 存的是前端那組 session_id，不是案件主鍵（跟後台案件頁一樣）
          const orders = await deps.data.caseOrders(c.session_id);
          const max = args.transcript_max_messages ?? 50;
          const messages = Array.isArray(c.messages) ? c.messages : [];
          return jsonText({
            data_kind: "production",
            case: {
              id: c.id,
              contact_name: c.contact_name,
              contact_email: c.contact_email,
              contact_phone: c.contact_phone,
              status: c.status,
              message_count: c.message_count,
              submitted_count: c.submitted_count,
              last_file_name: c.last_file_name,
              member_id: c.member_id ?? null,
              created_at: c.created_at,
              updated_at: c.updated_at,
            },
            work_orders: orders,
            ...(args.include_transcript
              ? {
                  transcript_note: UNTRUSTED_NOTE,
                  transcript_total: messages.length,
                  transcript: messages.slice(-max).map((m) => ({
                    role: m.role === "user" ? "customer" : "assistant",
                    text: String(m.text ?? "").slice(0, 2000),
                  })),
                }
              : {}),
          });
        }
      )
  );

  server.registerTool(
    "list_members",
    {
      title: "會員列表",
      description:
        "列出正式會員（不含 demo），新到舊。q 比對姓名、公司、Email、手機。回傳含個資，不含密碼與重設連結。" + UNTRUSTED_NOTE,
      inputSchema: z.object({
        q: z.string().max(60).optional().describe("關鍵字"),
        status: z.enum(["guest", "active", "disabled"]).optional().describe("guest 無痛入會／active 已設密碼／disabled 停用"),
        page: PAGE_ARG,
        page_size: PAGE_SIZE_ARG,
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      readTool(deps, "list_members", { entity: "member", summary: "會員列表", diff: { filters: args } }, async () => {
        const { page, pageSize, offset } = pageOf(args.page, args.page_size);
        const r = await deps.data.listMembers({ q: args.q ?? null, status: args.status ?? null, limit: pageSize, offset });
        return jsonText({
          data_kind: "production",
          total: r.total,
          page,
          page_size: pageSize,
          rows: r.rows,
          more: offset + r.rows.length < r.total ? `還有更多，用 page=${page + 1} 繼續` : null,
        });
      })
  );

  server.registerTool(
    "get_member",
    {
      title: "會員明細",
      description: "用會員 UUID 或手機號碼查一位正式會員，附上他最近 50 張工單。不含密碼與重設連結。" + UNTRUSTED_NOTE,
      inputSchema: z.object({ member: z.string().trim().min(1).max(60).describe("會員 UUID 或手機號碼") }),
      annotations: READ_ONLY,
    },
    async ({ member: ref }) =>
      readTool(deps, "get_member", { entity: "member", summary: `會員 ${ref}` }, async () => {
        const m = await deps.data.getMember(ref);
        if (!m) return errText(`找不到會員「${ref}」（只查得到正式會員）。`);
        const orders = await deps.data.memberOrders(m.id, 50);
        return jsonText({
          data_kind: "production",
          member: m,
          work_orders: orders.map((o) => ({ ...o, status_label: progressLabel(o.status), station_label: stationLabel(o.station) })),
        });
      })
  );

  server.registerTool(
    "validate_filename",
    {
      title: "驗證印刷檔名",
      description:
        "用收稿系統唯一的檔名規則（跟客人上傳時伺服器驗證同一份）檢查一個檔名：逐段拆解（流水號、客戶、案名、尺寸、材質、數量、規格、副檔名），" +
        "錯在哪一段、應該長什麼樣子。不碰資料庫。",
      inputSchema: z.object({ file_name: z.string().min(1).max(300).describe("完整檔名（含副檔名）") }),
      annotations: READ_ONLY,
    },
    async ({ file_name }) =>
      readTool(deps, "validate_filename", { entity: "filename", summary: "驗證檔名" }, async () => {
        const r = parseFilename(file_name);
        return jsonText({ ok: r.ok, segments: r.segments, errors: r.errors, guidance: guidanceFromErrors(r) });
      })
  );

  server.registerTool(
    "lookup_product",
    {
      title: "ERP 商品比對",
      description:
        "用規格碼（檔名最後一段，例 CCPVC720N10M）比對 ERP 商品主檔（先完全相符，否則最長前綴，跟建單時同一個 match_product_v2），" +
        "回商品碼、名稱，以及推測的護貝膜／油墨類別／列印方式／版材。不提供單價（主檔單價有大量哨兵值，不可用來報價）。",
      inputSchema: z.object({ spec: z.string().trim().min(1).max(60).describe("規格碼") }),
      annotations: READ_ONLY,
    },
    async ({ spec }) =>
      readTool(deps, "lookup_product", { entity: "erp_product", entityId: spec, summary: `商品比對 ${spec}` }, async () => {
        const r = await deps.data.lookupProduct(spec);
        if (!r.matched) return jsonText({ matched: false, spec, message: "ERP 商品主檔找不到符合的商品碼（建單時會標「非標準商品」）。" });
        return jsonText({
          matched: true,
          spec,
          product_code: r.productCode,
          product_name: r.productName,
          derived: {
            lamination: r.lamination ?? null,
            ink_type: r.inkType ?? null,
            print_method: r.printMethod ?? null,
            plate_material: r.plateMaterial ?? null,
          },
          erp: r.erpEnrich ?? null,
        });
      })
  );

  server.registerTool(
    "search_products",
    {
      title: "ERP 商品搜尋",
      description: "用關鍵字（商品名稱或商品碼片段）搜尋 ERP 商品主檔，最多 50 筆。不提供單價。",
      inputSchema: z.object({
        q: z.string().trim().min(1).max(60).describe("關鍵字，例「帆布」或「CCPVC」"),
        limit: z.number().int().min(1).max(50).optional().describe("最多幾筆，預設 20"),
      }),
      annotations: READ_ONLY,
    },
    async ({ q, limit }) =>
      readTool(deps, "search_products", { entity: "erp_product", summary: `商品搜尋 ${q}` }, async () => {
        const rows = await deps.data.searchProducts(q, limit ?? 20);
        return jsonText({ count: rows.length, rows });
      })
  );

  server.registerTool(
    "list_processing_items",
    {
      title: "加工／配件主檔",
      description:
        "ERP 加工項目主檔（加工說明與配件明細共用同一份），含代碼、名稱、預設單位、分類。set_work_order_items 只收這裡的代碼。",
      inputSchema: z.object({
        q: z.string().trim().max(40).optional().describe("名稱或代碼關鍵字（不填＝全部）"),
        group: z.string().trim().max(20).optional().describe("分類，例：帆布加工、海報加工"),
      }),
      annotations: READ_ONLY,
    },
    async ({ q, group }) =>
      readTool(deps, "list_processing_items", { entity: "erp_processing_item", summary: "加工／配件主檔" }, async () => {
        const all = await deps.data.processingItems();
        if (all.length === 0) return errText("ERP 加工主檔讀不到（可能暫時異常），請稍後再試。");
        const kw = (q ?? "").toLowerCase();
        const rows = all.filter(
          (i) => (!kw || i.name.toLowerCase().includes(kw) || i.code.toLowerCase().includes(kw)) && (!group || i.group === group)
        );
        return jsonText({ count: rows.length, groups: [...new Set(all.map((i) => i.group))], rows });
      })
  );

  server.registerTool(
    "list_recent_scans",
    {
      title: "最近掃描",
      description: "跨所有正式工單的最近站別掃描事件（新到舊），含工單編號、客戶、站別、時間、回報人與備註。",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional().describe("幾筆，預設 20") }),
      annotations: READ_ONLY,
    },
    async ({ limit }) =>
      readTool(deps, "list_recent_scans", { entity: "work_order_event", summary: "最近掃描" }, async () => {
        const rows = await deps.data.recentScans(limit ?? 20);
        return jsonText({ count: rows.length, rows: rows.map((r) => ({ ...r, station_label: stationLabel(r.station) })) });
      })
  );

  server.registerTool(
    "list_site_images",
    {
      title: "網站圖片圖位",
      description:
        "官網各圖位的現況（圖位、用途說明、替代文字 alt、公開網址、尺寸、來源、狀態、更新時間）。" +
        "換圖用 replace_site_image_from_url、AI 重產用 regenerate_site_image、改替代文字用 update_site_image_alt。",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      readTool(deps, "list_site_images", { entity: "site_image", summary: "網站圖片圖位" }, async () => {
        const rows = await deps.data.siteImages();
        return jsonText({ count: rows.length, rows });
      })
  );

  server.registerTool(
    "list_mcp_audit",
    {
      title: "我的 AI 操作紀錄",
      description: "目前這位管理員最近透過 MCP（AI）做過的查詢、預覽與執行紀錄（新到舊）。",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional().describe("幾筆，預設 30") }),
      annotations: READ_ONLY,
    },
    async ({ limit }) =>
      readTool(deps, "list_mcp_audit", { entity: "audit_log", summary: "我的 AI 操作紀錄" }, async () => {
        const actor = deps.actor();
        const rows = await deps.data.myMcpAudit(actor.adminId, limit ?? 30);
        return jsonText({
          admin: actor.email,
          count: rows.length,
          rows: rows.map((r) => ({
            created_at: r.created_at,
            action: r.action,
            entity: r.entity,
            entity_id: r.entity_id,
            summary: r.summary,
          })),
        });
      })
  );
}
