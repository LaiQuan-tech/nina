/**
 * Nina MCP 工具與閘門的單元測試（不連資料庫：McpDeps 換成記憶體假資料）。
 * 涵蓋：工具清單、dry_run 不寫入、confirm_args／樂觀鎖、confirm token 綁定與失效（人、工具、參數、狀態、效期、只能用一次）、
 * 每日上限、demo 資料被排除、稽核不記簽名網址、/api/mcp 閘門（Origin、401 resource_metadata、epoch／停用／mcp_allowed 失效、DB 失敗回 503）。
 */
import assert from "node:assert/strict";
import test from "node:test";

process.env.MCP_OAUTH_DEV = "1";
delete process.env.VERCEL_ENV;

import type { AuditEntry } from "@/lib/audit";
import type { WorkOrder, WorkOrderEvent, WorkOrderItem } from "@/lib/workOrders";
import { currentMcpActor, runMcpRequest, type McpActor } from "./actor";
import { signConfirmToken, verifyConfirmToken, CONFIRM_TTL_SECONDS } from "./confirmToken";
import type { McpDeps } from "./deps";
import { authenticateMcp, originAllowed } from "./gate";
import { registerNinaTools, TOOL_NAMES } from "./tools";
import type { ToolConfig, ToolHandler } from "./tools/registrar";
import { mcpAdminDecision, type McpAdminRow } from "@/lib/mcp-oauth/admin";
import {
  exchangeToken,
  mintCode,
  checkAuthorizeParams,
  pkceChallengeFor,
  PRODUCTION_ORIGIN,
  registerClient,
  resourceFor,
  __TEST_ONLY__,
} from "@/lib/mcp-oauth/core";

const ADMIN_A = "11111111-2222-4333-8444-555555555555";
const ADMIN_B = "99999999-2222-4333-8444-555555555555";
const AUD = `${PRODUCTION_ORIGIN}/api/mcp`;
const KEY = Buffer.alloc(32, 7);
const T0 = new Date("2026-12-11T06:00:00Z");

/* ------------------------------------------------------------------ 假資料 */

function order(over: Partial<WorkOrder> = {}): WorkOrder {
  return {
    id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    order_no: "CK1151211-0099",
    serial: "069871",
    payment_type: "月匯",
    customer_name: "百陽廣告",
    category_no: "78",
    file_date: "20261211",
    owner_code: "WG",
    design_name: "TESTONLY",
    size_w: 90,
    size_h: 100,
    size_unit: "cm",
    material_raw: "pvc",
    product_name: "高遮PVC+霧",
    total_qty: 1,
    material_spec: "CCPVC720N10M",
    product_code: "CCPVC720N",
    product_matched: true,
    file_ext: "pdf",
    file_name: "069871_{(月匯)百陽廣告}_(78)20261211WGTESTONLY90x100cmpvc-1CCPVC720N10M.pdf",
    storage_path: "orders/202612/abc-test.pdf",
    session_id: null,
    member_id: null,
    is_demo: false,
    parsed: {},
    customer_no: null,
    customer_phone: "0912345678",
    contact_person: null,
    received_at: "2026-12-11T05:00:00Z",
    delivery_date: null,
    delivery_method: null,
    draft_count: null,
    single_qty: null,
    processing_items: "四邊切齊",
    receiver: null,
    status: "open",
    created_at: "2026-12-11T05:00:00Z",
    updated_at: "2026-12-11T05:00:00.123456+00:00",
    machine_model: null,
    lamination: null,
    ink_type: null,
    print_method: null,
    plate_material: null,
    remark: null,
    ship_name: null,
    ship_phone: null,
    ship_address: null,
    thumbnail_path: null,
    diagram_path: null,
    station: null,
    thumbnail_status: "pending",
    thumbnail_meta: {},
    erp_enrich: {},
    ftp_status: null,
    ftp_path: null,
    ftp_meta: {},
    ...over,
  };
}

type Harness = {
  deps: McpDeps;
  tools: Map<string, { config: ToolConfig; handler: ToolHandler }>;
  audits: AuditEntry[];
  strictAudits: AuditEntry[];
  writes: string[];
  usedNonces: Set<string>;
  state: { order: WorkOrder; events: WorkOrderEvent[]; items: WorkOrderItem[]; countToday: number | Error; strictOk: boolean };
  setActor(a: Partial<McpActor>): void;
  setNow(d: Date): void;
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }>;
};

function harness(initial: Partial<WorkOrder> = {}): Harness {
  const audits: AuditEntry[] = [];
  const strictAudits: AuditEntry[] = [];
  const writes: string[] = [];
  const usedNonces = new Set<string>();
  let actor: McpActor = {
    adminId: ADMIN_A,
    email: "a@chengsheng.tw",
    name: "小美",
    displayName: "小美",
    client: "cidAAAAAAAAAAAAAAAAAAA",
    aud: AUD,
  };
  let now = T0;
  const state = {
    order: order(initial),
    events: [] as WorkOrderEvent[],
    items: [
      { id: "i1", work_order_id: "x", kind: "processing", sort: 0, code: "ZA0024", name: "四邊切齊", qty: null, unit: null, created_at: "" },
      { id: "i2", work_order_id: "x", kind: "processing", sort: 1, code: null, name: "舊資料列", qty: 2, unit: "個", created_at: "" },
    ] as WorkOrderItem[],
    countToday: 0 as number | Error,
    strictOk: true,
  };
  const bump = () => {
    state.order = { ...state.order, updated_at: new Date(now.getTime() + writes.length * 1000).toISOString() };
  };
  const data = {
    overview: async () => ({ generated_at: now.toISOString() }) as never,
    recentScans: async () => [],
    listWorkOrders: async (f: Record<string, unknown>) => {
      writes.push(`(read) listWorkOrders includeDemo=${String(f.includeDemo)}`);
      return { rows: [], total: 0, page: 1, pageSize: 50, pageCount: 1 };
    },
    findWorkOrder: async (ref: string) =>
      ref === state.order.id || ref === state.order.order_no ? state.order : null,
    workOrderItems: async () => state.items,
    workOrderEvents: async () => state.events,
    signPreviewUrls: async (paths: Array<string | null>) => paths.map((p) => (p ? `https://signed.example/${p}?token=SECRET` : null)),
    listCases: async () => ({ rows: [], total: 0 }),
    getCase: async (id: string) =>
      id === "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        ? { id, session_id: "front-session-key", contact_name: "王", contact_email: null, contact_phone: null, messages: [], message_count: 0, submitted_count: 1, status: "submitted", last_file_name: null, member_id: null, created_at: "", updated_at: "", is_demo: false }
        : null,
    caseOrders: async (key: string) => {
      writes.push(`(read) caseOrders ${key}`);
      return [];
    },
    listMembers: async () => ({ rows: [], total: 0 }),
    getMember: async () => null,
    memberOrders: async () => [],
    lookupProduct: async () => ({ productName: "", productCode: null, matched: false }),
    searchProducts: async () => [],
    processingItems: async () => [
      { code: "ZA0024", name: "四邊切齊", unit: "式", group: "其他加工" },
      { code: "ZB0001", name: "打孔", unit: null, group: "帆布加工" },
    ],
    siteImages: async () => [],
    myMcpAudit: async () => [],
    updateWorkOrderIfUnchanged: async (id: string, values: Record<string, unknown>, expected: string) => {
      if (expected !== state.order.updated_at) return { ok: false as const, reason: "conflict" as const };
      writes.push(`update ${id} ${JSON.stringify(values)}`);
      state.order = { ...state.order, ...(values as Partial<WorkOrder>) };
      bump();
      return { ok: true as const, row: state.order };
    },
    replaceItems: async (id: string, kind: string, rows: unknown[]) => {
      writes.push(`replaceItems ${id} ${kind} ${JSON.stringify(rows)}`);
      return rows.map((r, i) => ({ ...(r as object), sort: i })) as never;
    },
    recordStationScan: async (input: { orderNo: string; station: string; adminId: string; adminName: string }) => {
      writes.push(`scan ${input.orderNo} ${input.station} ${input.adminId} ${input.adminName}`);
      state.events = [
        ...state.events,
        { id: `e${writes.length}`, work_order_id: state.order.id, station: input.station as never, admin_id: input.adminId, admin_name: input.adminName, scanned_at: now.toISOString(), note: null },
      ];
      bump();
      return {
        ok: true as const,
        order: { order_no: input.orderNo, customer_name: null, product_name: null },
        station: input.station as never,
        stationLabel: input.station,
        duplicate: false,
        progress: { station: input.station as never, status: input.station === "delivered" ? ("done" as const) : ("in_progress" as const) },
      };
    },
    insertStationEvent: async (input: { note: string; adminName: string }) => {
      writes.push(`event ${input.adminName} ${input.note}`);
      return true;
    },
    regenerateThumbnail: async () => {
      writes.push("thumbnail");
      return { ok: true as const, status: "ok", hasThumbnail: true, inProgress: false, retryable: false, reason: null, thumbnail_path: "thumbs/x.jpg" };
    },
    ftpRow: async () => ({ ...state.order }),
    retryFtp: async () => {
      writes.push("ftp");
      return { result: "ok" as const, ftp_status: "ok" as const, remotePath: "/網站收稿/百陽廣告/x.pdf" };
    },
    ftpPreviewPath: async () => ({ configured: false, filePath: "/網站收稿/百陽廣告/x.pdf" }),
    signOriginal: async (path: string) => {
      writes.push(`signOriginal ${path}`);
      return `https://signed.example/${path}?token=SECRET-ORIGINAL`;
    },
  };
  const deps: McpDeps = {
    actor: () => actor,
    now: () => now,
    confirmKey: () => KEY,
    audit: async (e) => {
      audits.push(e);
    },
    auditStrict: async (e) => {
      if (!state.strictOk) return false;
      strictAudits.push(e);
      return true;
    },
    countToday: async (action) => {
      if (state.countToday instanceof Error) throw state.countToday;
      // 跟真的 audit_log 一樣：已經寫進去的 mcp.<工具> 執行紀錄也算
      return state.countToday + strictAudits.filter((a) => a.action === action).length;
    },
    consumeConfirmNonce: async (nonce) => {
      if (usedNonces.has(nonce)) return false;
      usedNonces.add(nonce);
      return true;
    },
    data: data as unknown as McpDeps["data"],
  };
  const tools = new Map<string, { config: ToolConfig; handler: ToolHandler }>();
  registerNinaTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, deps);
  return {
    deps,
    tools,
    audits,
    strictAudits,
    writes,
    usedNonces,
    state,
    setActor: (a) => {
      actor = { ...actor, ...a };
    },
    setNow: (d) => {
      now = d;
    },
    call: async (name, args) => {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      // 跟 SDK 一樣先用 zod 驗輸入（parse 後的值才交給 handler）
      const schema = t.config.inputSchema as { parse(v: unknown): Record<string, unknown> };
      const parsed = schema.parse(args);
      const r = await t.handler(parsed);
      const text = r.content[0].text;
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { isError: Boolean(r.isError), text, json };
    },
  };
}

const realWrites = (h: Harness) => h.writes.filter((w) => !w.startsWith("(read)"));

/* ------------------------------------------------------------------ 工具清單 */

test("工具清單：26 支（唯讀 14、預覽後寫入 5、兩步確認 7），描述是中文、都有 annotations；沒有刪除／帳號／demo 工具", () => {
  const h = harness();
  const all = [...TOOL_NAMES.read, ...TOOL_NAMES.preview, ...TOOL_NAMES.twoStep];
  assert.equal(all.length, 26);
  assert.deepEqual([...h.tools.keys()].sort(), [...all].sort());
  for (const [name, t] of h.tools) {
    assert.match(t.config.description, /[一-鿿]/, `${name} 描述要是中文`);
    assert.equal(typeof t.config.annotations.readOnlyHint, "boolean", name);
    assert.equal(t.config.annotations.readOnlyHint, (TOOL_NAMES.read as readonly string[]).includes(name), name);
  }
  for (const banned of ["delete", "admin_user", "password", "demo", "site_image_upload", "member_account"]) {
    assert.ok(![...h.tools.keys()].some((n) => n.includes(banned) && n !== "list_site_images"), banned);
  }
});

/* ------------------------------------------------------------------ dry_run */

test("🔴 dry_run 預設不寫入：update_work_order 預覽只記 mcp.preview 稽核，回 目前→新 差異與 confirm_args", async () => {
  const h = harness();
  const r = await h.call("update_work_order", { order: "CK1151211-0099", fields: { remark: "急件", delivery_date: "2026-12-20" } });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json?.dry_run, true);
  assert.equal(r.json?.executed, false);
  assert.deepEqual(realWrites(h), [], "預覽不可以寫入任何資料");
  assert.deepEqual(r.json?.changes, { remark: { from: null, to: "急件" }, delivery_date: { from: null, to: "2026-12-20" } });
  const ca = r.json?.confirm_args as Record<string, unknown>;
  assert.equal(ca.dry_run, false);
  assert.equal(ca.expected_updated_at, h.state.order.updated_at);
  assert.deepEqual(
    h.audits.map((a) => a.action),
    ["mcp.preview.update_work_order"]
  );

  // 原樣帶回 confirm_args → 執行（帶樂觀鎖）
  const done = await h.call("update_work_order", ca);
  assert.equal(done.isError, false, done.text);
  assert.equal(done.json?.executed, true);
  assert.equal(realWrites(h).length, 1);
  assert.match(realWrites(h)[0], /"remark":"急件"/);
  assert.equal(h.audits.at(-1)?.action, "mcp.update_work_order");

  // 同一組 confirm_args 再送一次：updated_at 已變 → 拒絕、不寫
  const again = await h.call("update_work_order", ca);
  assert.equal(again.isError, true);
  assert.match(again.text, /已經被改過/);
  assert.equal(realWrites(h).length, 1);
});

test("🔴 dry_run=false 但沒先預覽（沒帶 expected_updated_at）一律拒絕；status／station 不在 update_work_order 的欄位裡", async () => {
  const h = harness();
  const r = await h.call("update_work_order", { order: "CK1151211-0099", fields: { remark: "x" }, dry_run: false });
  assert.equal(r.isError, true);
  assert.match(r.text, /confirm_args/);
  assert.deepEqual(realWrites(h), []);
  assert.throws(() => h.tools.get("update_work_order")!.config.inputSchema && (h.tools.get("update_work_order")!.config.inputSchema as { parse(v: unknown): unknown }).parse({ order: "x", fields: { status: "done" } }));
  assert.throws(() => (h.tools.get("update_work_order")!.config.inputSchema as { parse(v: unknown): unknown }).parse({ order: "x", fields: { station: "packed" } }));
  // 驗證規則跟後台同一份：假日期被擋
  const bad = await h.call("update_work_order", { order: "CK1151211-0099", fields: { delivery_date: "2026-02-31" } });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /delivery_date/);
});

test("set_work_order_items：只收 ERP 代碼；舊無代碼列要明確帶回才保留；預覽列出會移除的列；執行時明細被改過就拒絕", async () => {
  const h = harness();
  const bad = await h.call("set_work_order_items", { order: "CK1151211-0099", kind: "processing", items: [{ code: "NOPE" }] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /沒有代碼「NOPE」/);
  const fake = await h.call("set_work_order_items", { order: "CK1151211-0099", kind: "processing", items: [{ legacy_name: "自己編的" }] });
  assert.equal(fake.isError, true);

  const p = await h.call("set_work_order_items", { order: "CK1151211-0099", kind: "processing", items: [{ code: "ZB0001", qty: 4 }] });
  assert.equal(p.isError, false, p.text);
  assert.deepEqual(realWrites(h), []);
  const changes = p.json?.changes as { removed: Array<{ name: string }>; added: Array<{ code: string; unit: string | null }> };
  assert.deepEqual(changes.removed.map((i) => i.name), ["四邊切齊", "舊資料列"]);
  assert.equal(changes.added[0].code, "ZB0001");
  assert.ok((p.json?.warnings as string[])[0].includes("會移除 2 列"));
  const ca = p.json?.confirm_args as Record<string, unknown>;

  // 預覽之後有人改了明細 → 執行被拒
  const saved = h.state.items;
  h.state.items = [...saved, { ...saved[0], id: "i3", sort: 2, code: "ZB0001", name: "打孔" }];
  const stale = await h.call("set_work_order_items", ca);
  assert.equal(stale.isError, true);
  assert.deepEqual(realWrites(h), []);
  h.state.items = saved;

  const ok = await h.call("set_work_order_items", ca);
  assert.equal(ok.isError, false, ok.text);
  assert.equal(realWrites(h).length, 1);
  assert.match(realWrites(h)[0], /"code":"ZB0001","name":"打孔","qty":4,"unit":null/);
});

test("record_station：預覽不寫入；執行以「姓名（AI）」記事件；不能用它記送貨簽收", async () => {
  const h = harness();
  const p = await h.call("record_station", { order: "CK1151211-0099", station: "output" });
  assert.equal(p.isError, false, p.text);
  assert.deepEqual(realWrites(h), []);
  const ca = p.json?.confirm_args as Record<string, unknown>;
  const ok = await h.call("record_station", ca);
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(realWrites(h), [`scan CK1151211-0099 output ${ADMIN_A} 小美（AI）`]);
  assert.throws(() => (h.tools.get("record_station")!.config.inputSchema as { parse(v: unknown): unknown }).parse({ order: "x", station: "delivered" }));
});

test("regenerate_thumbnail：已有縮圖／人工圖／試滿 3 次 → 預覽就說不行；可以產時才產", async () => {
  const has = harness({ thumbnail_path: "thumbs/x.jpg", thumbnail_status: "manual" });
  const r1 = await has.call("regenerate_thumbnail", { order: "CK1151211-0099" });
  assert.equal(r1.json?.will_execute, false);
  assert.match(String(r1.json?.blocked_reason), /人工補/);
  const r1x = await has.call("regenerate_thumbnail", { order: "CK1151211-0099", dry_run: false });
  assert.equal(r1x.isError, true);
  assert.deepEqual(realWrites(has), []);
  const tired = harness({ thumbnail_status: "failed", thumbnail_meta: { tries: 3 } });
  assert.equal((await tired.call("regenerate_thumbnail", { order: "CK1151211-0099" })).json?.will_execute, false);
  const h = harness();
  const p = await h.call("regenerate_thumbnail", { order: "CK1151211-0099" });
  assert.equal(p.json?.will_execute, true);
  assert.deepEqual(realWrites(h), []);
  const ok = await h.call("regenerate_thumbnail", p.json?.confirm_args as Record<string, unknown>);
  assert.equal(ok.json?.executed, true);
  assert.deepEqual(realWrites(h), ["thumbnail"]);
});

/* ------------------------------------------------------------------ demo */

test("🔴 demo 資料被排除：查詢、預覽寫入、兩步確認都拒絕，什麼都不寫；列表一律 includeDemo=false", async () => {
  const h = harness({ is_demo: true });
  for (const [tool, args] of [
    ["get_work_order", { order: "CK1151211-0099" }],
    ["update_work_order", { order: "CK1151211-0099", fields: { remark: "x" } }],
    ["record_station", { order: "CK1151211-0099", station: "packed" }],
    ["mark_delivered", { order: "CK1151211-0099" }],
    ["get_original_file_link", { order: "CK1151211-0099" }],
    ["retry_ftp_push", { order: "CK1151211-0099" }],
  ] as const) {
    const r = await h.call(tool, args);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /demo/, tool);
  }
  assert.deepEqual(realWrites(h), []);
  assert.equal(h.usedNonces.size, 0);
});

/* ------------------------------------------------------------------ 兩步確認 */

async function firstStep(h: Harness, tool: string, args: Record<string, unknown>) {
  const r = await h.call(tool, args);
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json?.status, "needs_confirmation");
  return String(r.json?.confirm_token);
}

test("🔴 兩步確認：第一步零寫入；第二步才執行；同一個 token 不能用第二次", async () => {
  const h = harness();
  const token = await firstStep(h, "mark_delivered", { order: "CK1151211-0099" });
  assert.deepEqual(realWrites(h), [], "第一步不可以寫入");
  assert.deepEqual(h.audits.map((a) => a.action), ["mcp.preview.mark_delivered"]);
  const ok = await h.call("mark_delivered", { order: "CK1151211-0099", confirm_token: token });
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(realWrites(h), [`scan CK1151211-0099 delivered ${ADMIN_A} 小美（AI）`]);
  assert.deepEqual(h.strictAudits.map((a) => a.action), ["mcp.mark_delivered"]);
  const replay = await h.call("mark_delivered", { order: "CK1151211-0099", confirm_token: token });
  assert.equal(replay.isError, true);
  assert.equal(realWrites(h).length, 1);
});

test("🔴 confirm token 綁定：換人、換參數、換工具、狀態變了、過期、竄改 → 全部拒絕且不寫入", async () => {
  // 換人：A 拿到的 token，B 的連線不能用
  const h = harness();
  const tokenA = await firstStep(h, "set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件" });
  h.setActor({ adminId: ADMIN_B, email: "b@x.tw", displayName: "B" });
  const asB = await h.call("set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件", confirm_token: tokenA });
  assert.equal(asB.isError, true);
  assert.match(asB.text, /不是發給目前這位管理員/);
  h.setActor({ adminId: ADMIN_A, email: "a@chengsheng.tw", displayName: "小美" });

  // 換參數（狀態改成 in_progress）
  const changed = await h.call("set_work_order_status", { order: "CK1151211-0099", status: "in_progress", note: "客人來電已取件", confirm_token: tokenA });
  assert.equal(changed.isError, true);
  assert.match(changed.text, /參數與產生 confirm_token 時不同/);

  // 換工具
  const wrongTool = await h.call("mark_delivered", { order: "CK1151211-0099", confirm_token: tokenA });
  assert.equal(wrongTool.isError, true);

  // 竄改
  const tampered = tokenA.slice(0, -2) + (tokenA.endsWith("A") ? "BB" : "AA");
  assert.equal((await h.call("set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件", confirm_token: tampered })).isError, true);

  // 過期（10 分鐘）
  h.setNow(new Date(T0.getTime() + (CONFIRM_TTL_SECONDS + 1) * 1000));
  const expired = await h.call("set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件", confirm_token: tokenA });
  assert.equal(expired.isError, true);
  assert.match(expired.text, /過期/);
  h.setNow(T0);

  // 狀態變了（預覽後有人掃描 → updated_at 變）
  h.state.order = { ...h.state.order, updated_at: "2026-12-11T05:30:00.000001+00:00" };
  const stale = await h.call("set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件", confirm_token: tokenA });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /變動過/);

  assert.deepEqual(realWrites(h), []);
  assert.equal(h.usedNonces.size, 0, "驗證沒過的 token 不會被燒掉");

  // 正常流程：補一筆「姓名（AI）」事件（有站別時）
  const h2 = harness({ station: "packed" });
  const t2 = await firstStep(h2, "set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件" });
  const ok = await h2.call("set_work_order_status", { order: "CK1151211-0099", status: "done", note: "客人來電已取件", confirm_token: t2 });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(realWrites(h2).length, 2);
  assert.match(realWrites(h2)[1], /^event 小美（AI） AI 手動改狀態：已收件→已完成；原因：客人來電已取件$/);
});

test("🔴 每日上限：get_original_file_link 30 次、retry_ftp_push 20 次、set_work_order_status 50 次；計數失敗也拒絕", async () => {
  const h = harness();
  h.state.countToday = 30;
  const r = await h.call("get_original_file_link", { order: "CK1151211-0099" });
  assert.equal(r.isError, true);
  assert.match(r.text, /每日上限 30 次/);
  h.state.countToday = 20;
  assert.match((await h.call("retry_ftp_push", { order: "CK1151211-0099" })).text, /每日上限 20 次/);
  h.state.countToday = 50;
  assert.match((await h.call("set_work_order_status", { order: "CK1151211-0099", status: "done", note: "測試上限" })).text, /每日上限 50 次/);
  h.state.countToday = new Error("db down");
  assert.match((await h.call("get_original_file_link", { order: "CK1151211-0099" })).text, /無法確認今天的使用次數/);
  assert.deepEqual(realWrites(h), []);

  // 29 次：可以；拿到 token 後若同時用到第 30 次，第二步也會擋
  h.state.countToday = 29;
  const token = await firstStep(h, "get_original_file_link", { order: "CK1151211-0099" });
  h.state.countToday = 30;
  const blocked = await h.call("get_original_file_link", { order: "CK1151211-0099", confirm_token: token });
  assert.equal(blocked.isError, true);
  assert.deepEqual(realWrites(h), []);
  h.state.countToday = 29;
  const ok = await h.call("get_original_file_link", { order: "CK1151211-0099", confirm_token: token });
  assert.equal(ok.isError, false, ok.text);
  assert.match(String(ok.json?.download_url), /^https:\/\/signed\.example\//);
  // 🔴 稽核不記簽名網址
  const allAudit = JSON.stringify([...h.audits, ...h.strictAudits]);
  assert.equal(allAudit.includes("SECRET-ORIGINAL"), false);
  assert.equal(allAudit.includes("signed.example"), false);
});

test("🔴 兩步確認：稽核寫不進去或沒有確認金鑰 → 不執行", async () => {
  const h = harness();
  const token = await firstStep(h, "retry_ftp_push", { order: "CK1151211-0099" });
  h.state.strictOk = false;
  const r = await h.call("retry_ftp_push", { order: "CK1151211-0099", confirm_token: token });
  assert.equal(r.isError, true);
  assert.match(r.text, /稽核紀錄寫入失敗/);
  assert.deepEqual(realWrites(h), []);
  const noKey = harness();
  noKey.deps.confirmKey = () => null;
  assert.equal((await noKey.call("mark_delivered", { order: "CK1151211-0099" })).isError, true);
});

test("唯讀工具：每次記一筆 mcp.read.* 精簡稽核；get_work_order 的預覽網址不進稽核；列表一律只查正式資料", async () => {
  const h = harness({ thumbnail_path: "thumbs/x.jpg", thumbnail_status: "ok" });
  const r = await h.call("get_work_order", { order: "CK1151211-0099" });
  assert.equal(r.isError, false, r.text);
  const preview = (r.json?.preview_urls as Record<string, unknown>).thumbnail;
  assert.match(String(preview), /signed\.example/);
  assert.equal("storage_path" in (r.json?.work_order as object), false, "不給原檔路徑");
  assert.equal(h.audits.at(-1)?.action, "mcp.read.get_work_order");
  assert.equal(h.audits.at(-1)?.entityId, h.state.order.id);
  assert.equal(JSON.stringify(h.audits).includes("signed.example"), false);
  await h.call("list_work_orders", { q: "百陽" });
  assert.ok(h.writes.includes("(read) listWorkOrders includeDemo=false"), "列表一律 includeDemo=false");
  assert.equal(h.audits.at(-1)?.action, "mcp.read.list_work_orders");
  const fn = await h.call("validate_filename", { file_name: "bad.pdf" });
  assert.equal(fn.json?.ok, false);
});

test("get_work_order：preflight 摘要（status／kind／appVersion／trimMm／issues）；沒預檢或壞資料 → null", async () => {
  const pf = {
    v: 1,
    status: "error",
    kind: "ai-pdf",
    app: "Adobe Illustrator",
    appVersion: "27.0",
    trimMm: { w: 90, h: 54 },
    fontsNotEmbedded: ["MingLiU"],
    issues: [{ level: "error", code: "FONT_NOT_EMBEDDED", message: "字體未嵌入／未轉外框：MingLiU" }],
    checkedAt: "2026-12-12T00:00:00.000Z",
  };
  const h = harness({ preflight: pf });
  const r = await h.call("get_work_order", { order: "CK1151211-0099" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual((r.json?.work_order as Record<string, unknown>).preflight, {
    status: "error",
    kind: "ai-pdf",
    appVersion: "27.0",
    trimMm: { w: 90, h: 54 },
    issues: pf.issues,
  });
  for (const bad of [null, undefined, { v: 9 }, "x"]) {
    const hb = harness({ preflight: bad });
    const rb = await hb.call("get_work_order", { order: "CK1151211-0099" });
    assert.equal(rb.isError, false, rb.text);
    assert.equal((rb.json?.work_order as Record<string, unknown>).preflight, null);
  }
});

test("🔴 預覽後寫入綁預覽：跳過預覽、預覽 A 執行 A＋B、換人執行 → 全部拒絕不寫入", async () => {
  const h = harness();
  // 跳過預覽：自己從 get_work_order 拿 updated_at 硬送
  const skip = await h.call("update_work_order", {
    order: "CK1151211-0099",
    fields: { ship_address: "台北市" },
    expected_updated_at: h.state.order.updated_at,
    dry_run: false,
  });
  assert.equal(skip.isError, true);
  assert.match(skip.text, /preview_token/);
  // 預覽 remark，執行時偷加 ship_address
  const p = await h.call("update_work_order", { order: "CK1151211-0099", fields: { remark: "急件" } });
  const ca = p.json?.confirm_args as Record<string, unknown>;
  assert.ok(typeof ca.preview_token === "string");
  const widened = await h.call("update_work_order", { ...ca, fields: { remark: "急件", ship_address: "台北市" } });
  assert.equal(widened.isError, true);
  assert.match(widened.text, /參數跟預覽時不同/);
  // 換一位管理員拿同一份 confirm_args
  h.setActor({ adminId: ADMIN_B, email: "b@x.tw", displayName: "B" });
  const other = await h.call("update_work_order", ca);
  assert.equal(other.isError, true);
  h.setActor({ adminId: ADMIN_A, email: "a@chengsheng.tw", displayName: "小美" });
  // 10 分鐘後過期
  h.setNow(new Date(T0.getTime() + (CONFIRM_TTL_SECONDS + 1) * 1000));
  assert.equal((await h.call("update_work_order", ca)).isError, true);
  h.setNow(T0);
  // 補產縮圖不能直接 dry_run=false
  assert.equal((await h.call("regenerate_thumbnail", { order: "CK1151211-0099", dry_run: false })).isError, true);
  assert.deepEqual(realWrites(h), []);
  // 原樣帶回才執行
  const ok = await h.call("update_work_order", ca);
  assert.equal(ok.isError, false, ok.text);
  assert.equal(realWrites(h).length, 1);
});

test("🔴 每日上限擋得住併發：先拿 35 張 confirm_token 再同時送出第二步，最多只執行 30 次", async () => {
  const h = harness();
  const tokens: string[] = [];
  for (let i = 0; i < 35; i++) tokens.push(await firstStep(h, "get_original_file_link", { order: "CK1151211-0099" }));
  const results = await Promise.all(
    tokens.map((t) => h.call("get_original_file_link", { order: "CK1151211-0099", confirm_token: t }))
  );
  const executed = realWrites(h).filter((w) => w.startsWith("signOriginal")).length;
  assert.ok(executed <= 30, `executed=${executed}`);
  assert.equal(results.filter((r) => !r.isError).length, executed);
  // 依序送：第 31 次一定被擋
  const h2 = harness();
  h2.state.countToday = 29;
  const t1 = await firstStep(h2, "get_original_file_link", { order: "CK1151211-0099" });
  const t2 = await firstStep(h2, "get_original_file_link", { order: "CK1151211-0099" });
  assert.equal((await h2.call("get_original_file_link", { order: "CK1151211-0099", confirm_token: t1 })).isError, false);
  const over = await h2.call("get_original_file_link", { order: "CK1151211-0099", confirm_token: t2 });
  assert.equal(over.isError, true);
  assert.match(over.text, /每日上限 30 次/);
  assert.equal(realWrites(h2).filter((w) => w.startsWith("signOriginal")).length, 1);
});

test("get_case：用案件的 session_id（不是案件主鍵）找工單，跟後台案件頁一樣", async () => {
  const h = harness();
  const r = await h.call("get_case", { case_id: "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
  assert.equal(r.isError, false, r.text);
  assert.ok(h.writes.includes("(read) caseOrders front-session-key"));
  assert.equal("user_ip" in (r.json?.case as object), false);
});

/* ------------------------------------------------------------------ confirm token 純函式 */

test("confirm token：綁 sub／aud／工具／參數雜湊／狀態，參數順序無關；iat 在未來或效期過長都拒絕", () => {
  const expect = { tool: "mark_delivered", sub: ADMIN_A, aud: AUD, args: { order: "X", b: 1 }, state: "s1" };
  const now = 1_800_000_000;
  const { token } = signConfirmToken(KEY, expect, now);
  assert.equal(verifyConfirmToken(KEY, token, { ...expect, args: { b: 1, order: "X" } }, now + 5).ok, true);
  const reason = (over: Partial<typeof expect>, at = now + 5) => {
    const v = verifyConfirmToken(KEY, token, { ...expect, ...over }, at);
    return v.ok ? "ok" : v.reason;
  };
  assert.equal(reason({ sub: ADMIN_B }), "wrong_actor");
  assert.equal(reason({ aud: "http://localhost:3100/api/mcp" }), "wrong_site");
  assert.equal(reason({ tool: "retry_ftp_push" }), "wrong_tool");
  assert.equal(reason({ args: { order: "Y", b: 1 } }), "args_changed");
  assert.equal(reason({ state: "s2" }), "state_changed");
  assert.equal(reason({}, now + CONFIRM_TTL_SECONDS), "expired");
  assert.equal(verifyConfirmToken(Buffer.alloc(32, 8), token, expect, now).ok, false, "別把金鑰簽的不收");
  const future = signConfirmToken(KEY, expect, now + 3600).token;
  assert.equal(verifyConfirmToken(KEY, future, expect, now).ok, false, "iat 在未來");
});

/* ------------------------------------------------------------------ 身分範圍 */

test("🔴 ALS：不在 MCP 請求範圍內取操作人一律 throw；併發請求的身分不串", async () => {
  assert.throws(() => currentMcpActor(), /不在 MCP 請求範圍內/);
  const mk = (adminId: string): McpActor => ({ adminId, email: `${adminId}@x`, name: null, displayName: adminId, client: "c", aud: AUD });
  const [a, b] = await Promise.all([
    runMcpRequest(mk(ADMIN_A), async () => {
      await new Promise((r) => setTimeout(r, 5));
      return currentMcpActor().adminId;
    }),
    runMcpRequest(mk(ADMIN_B), async () => currentMcpActor().adminId),
  ]);
  assert.equal(a, ADMIN_A);
  assert.equal(b, ADMIN_B);
});

/* ------------------------------------------------------------------ /api/mcp 閘門 */

const SECRET = "test-oauth-secret-不是正式站的-0123456789abcdef";
const VERIFIER = "v".repeat(20) + "-._~" + "A1b2C3d4E5f6G7h8I9j0K1l2";

async function accessToken(epoch: number) {
  __TEST_ONLY__.resetUsedCodes();
  const nowSec = Math.floor(Date.now() / 1000);
  const c = registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }, SECRET, nowSec);
  const q = new URLSearchParams({
    client_id: c.client_id,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    response_type: "code",
    code_challenge: pkceChallengeFor(VERIFIER),
    code_challenge_method: "S256",
    resource: resourceFor(PRODUCTION_ORIGIN),
  }).toString();
  const check = checkAuthorizeParams(q, SECRET, PRODUCTION_ORIGIN);
  assert.ok(check.ok);
  const code = mintCode(check.req, ADMIN_A, epoch, SECRET, nowSec);
  const t = await exchangeToken(
    new URLSearchParams({ grant_type: "authorization_code", code, client_id: c.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: VERIFIER }),
    null,
    SECRET,
    PRODUCTION_ORIGIN,
    async () => true,
    nowSec
  );
  return t.access_token;
}

const row = (over: Partial<McpAdminRow> = {}): McpAdminRow => ({
  id: ADMIN_A,
  email: "a@chengsheng.tw",
  name: "小美",
  active: true,
  mcp_allowed: true,
  mcp_oauth_epoch: 0,
  ...over,
});

function mcpRequest(token?: string, origin?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (origin) headers.origin = origin;
  return new Request(`${PRODUCTION_ORIGIN}/api/mcp`, { method: "POST", headers, body: "{}" });
}

test("🔴 /api/mcp 閘門：沒帶／亂帶 token → 401 且帶 resource_metadata；Origin 有帶必須在白名單", async () => {
  const deps = { secret: () => SECRET, lookup: async () => mcpAdminDecision(row(), 0) };
  const none = await authenticateMcp(mcpRequest(), deps);
  assert.ok("deny" in none);
  assert.equal(none.deny.status, 401);
  assert.equal(
    none.deny.headers.get("www-authenticate"),
    `Bearer resource_metadata="${PRODUCTION_ORIGIN}/.well-known/oauth-protected-resource"`
  );
  const bad = await authenticateMcp(mcpRequest("ninaat1.garbage"), deps);
  assert.ok("deny" in bad);
  assert.match(bad.deny.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  const evil = await authenticateMcp(mcpRequest(await accessToken(0), "https://evil.example"), deps);
  assert.ok("deny" in evil);
  assert.equal(evil.deny.status, 403);
  for (const o of [undefined, "https://claude.ai", "https://chatgpt.com", PRODUCTION_ORIGIN, "http://localhost:6274"]) {
    assert.equal(originAllowed(mcpRequest(undefined, o)), true, String(o));
  }
  assert.equal(originAllowed(mcpRequest(undefined, "https://claude.ai.evil.com")), false);
  const ok = await authenticateMcp(mcpRequest(await accessToken(0), "https://claude.ai"), deps);
  assert.ok("actor" in ok);
  assert.equal(ok.actor.adminId, ADMIN_A);
  assert.equal(ok.actor.aud, `${PRODUCTION_ORIGIN}/api/mcp`);
  assert.equal(ok.actor.client.length, 22);
});

test("🔴 /api/mcp 閘門：epoch 變了（撤銷）、停用、拿掉 mcp_allowed → 401 authorization revoked；DB 失敗 → 503 不是 401", async () => {
  const token = await accessToken(0);
  for (const r of [row({ mcp_oauth_epoch: 1 }), row({ active: false }), row({ mcp_allowed: false }), null]) {
    const res = await authenticateMcp(mcpRequest(token), { secret: () => SECRET, lookup: async (_id, ep) => mcpAdminDecision(r, ep) });
    assert.ok("deny" in res);
    assert.equal(res.deny.status, 401, JSON.stringify(r));
    assert.match(res.deny.headers.get("www-authenticate") ?? "", /authorization revoked/);
  }
  const down = await authenticateMcp(mcpRequest(token), {
    secret: () => SECRET,
    lookup: async () => {
      throw new Error("db down");
    },
  });
  assert.ok("deny" in down);
  assert.equal(down.deny.status, 503);
  assert.equal(down.deny.headers.get("retry-after"), "5");
  // OAuth 關閉（沒 secret）：401 只帶裸 Bearer
  const off = await authenticateMcp(mcpRequest(token), { secret: () => null, lookup: async () => null });
  assert.ok("deny" in off);
  assert.equal(off.deny.headers.get("www-authenticate"), "Bearer");
});

test("mcpAdminDecision：只有 active＋mcp_allowed＋epoch 相符才放行", () => {
  assert.equal(mcpAdminDecision(row(), 0)?.adminId, ADMIN_A);
  assert.equal(mcpAdminDecision(row(), 0)?.displayName, "小美");
  assert.equal(mcpAdminDecision(row({ name: null }), 0)?.displayName, "a@chengsheng.tw");
  assert.equal(mcpAdminDecision(row(), 1), null);
  assert.equal(mcpAdminDecision(row({ active: false }), 0), null);
  assert.equal(mcpAdminDecision(row({ mcp_allowed: false }), 0), null);
  assert.equal(mcpAdminDecision(null, 0), null);
});
