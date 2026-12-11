/**
 * 第二批 MCP 工具（從網址建工單、站圖換圖／AI 重產／改 alt）的單元測試。不連資料庫、不連外網、不呼叫 Gemini：
 * McpDeps.data 換成記憶體假資料，記錄每一次「寫入」與「下載／生成」。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

process.env.MCP_OAUTH_DEV = "1";
delete process.env.VERCEL;
delete process.env.VERCEL_ENV;

import type { AuditEntry } from "@/lib/audit";
import { RemoteFetchError } from "@/lib/net/remoteFile";
import { MAX_UPLOAD_BYTES } from "@/lib/upload/limits";
import { isGeneratedPrintFilePath } from "@/lib/upload/path";
import { PRODUCTION_ORIGIN } from "@/lib/mcp-oauth/core";
import type { McpActor } from "./actor";
import type { McpDeps } from "./deps";
import type { SiteImageDbRow } from "./data";
import { localTestSlotEnabled, mcpImageSlot } from "./siteSlots";
import { registerNinaTools } from "./tools";
import { FROM_URL_DAILY_LIMIT, urlOrderStoragePath } from "./tools/fromUrl";
import { IMAGE_GEN_TIMEOUT_MS, SITE_IMAGE_DAILY_LIMITS } from "./tools/siteImages";
import type { ToolConfig, ToolHandler } from "./tools/registrar";

const ADMIN_A = "11111111-2222-4333-8444-555555555555";
const ADMIN_B = "99999999-2222-4333-8444-555555555555";
const MEMBER = "33333333-2222-4333-8444-555555555555";
const AUD = `${PRODUCTION_ORIGIN}/api/mcp`;
const KEY = Buffer.alloc(32, 9);
const T0 = new Date("2026-12-11T06:00:00Z");

const FILE_NAME = "999999_{(測試)連線測試}_(99)20261211ZZ連線測試90x180cmpvc-1TESTONLY.pdf";
const PDF = Buffer.from("%PDF-1.7\n% test file\n");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);

type Remote = Buffer | Error;

function harness() {
  const audits: AuditEntry[] = [];
  const strictAudits: AuditEntry[] = [];
  const writes: string[] = [];
  const fetches: string[] = [];
  const usedNonces = new Set<string>();
  let actor: McpActor = { adminId: ADMIN_A, email: "a@chengsheng.tw", name: "小美", displayName: "小美", client: "cidA", aud: AUD };
  const state = {
    remote: PDF as Remote,
    countToday: 0,
    orders: new Map<string, { id: string; order_no: string }>(),
    objects: new Map<string, number>(),
    finalizeFails: false,
    members: new Map<string, { id: string; name: string; company: string | null }>([[MEMBER, { id: MEMBER, name: "王小明", company: "測試公司" }]]),
    siteRows: new Map<string, SiteImageDbRow>(),
    genCalls: 0,
    genResult: JPEG as Buffer | Error,
    decodeOk: true,
    imageGenConfigured: true,
  };
  const siteRow = (slot: string, over: Partial<SiteImageDbRow> = {}): SiteImageDbRow => ({
    slot_key: slot,
    storage_path: `slots/${slot}/old.jpg`,
    public_url: `https://x.supabase.co/storage/v1/object/public/site-media/slots/${slot}/old.jpg`,
    alt: "舊的替代文字",
    source: "ai",
    model: "gemini",
    width: 1200,
    height: 900,
    status: "ready",
    is_active: true,
    updated_at: "2026-12-01T00:00:00.000000+00:00",
    ...over,
  });
  const data = {
    getMember: async (id: string) => {
      const m = state.members.get(id);
      return m ? { ...m, phone: "0912345678" } : null;
    },
    lookupProduct: async () => ({ productName: "高遮PVC", productCode: "TESTONLY", matched: true }),
    fetchRemote: async (url: string, maxBytes: number) => {
      fetches.push(url);
      if (state.remote instanceof Error) throw state.remote;
      if (state.remote.length > maxBytes) throw new RemoteFetchError("檔案超過上限，已中止下載。");
      return { bytes: state.remote, finalUrl: url, contentType: "application/octet-stream", redirects: 0 };
    },
    orderByStoragePath: async (path: string) => state.orders.get(path) ?? null,
    storePrintFile: async (path: string, bytes: Buffer) => {
      if (state.objects.has(path)) return state.objects.get(path) === bytes.length ? ("exists" as const) : ("error" as const);
      writes.push(`store ${path}`);
      state.objects.set(path, bytes.length);
      return "created" as const;
    },
    removePrintFile: async (path: string) => {
      writes.push(`remove ${path}`);
      state.objects.delete(path);
      return true;
    },
    finalizeUrlOrder: async (a: { storagePath: string; memberId: string | null; fileName: string }) => {
      if (state.finalizeFails) return { ok: false as const, error: "db_failed" as const };
      writes.push(`finalize ${a.storagePath} member=${a.memberId}`);
      const row = { id: `order-${state.orders.size + 1}`, order_no: `CK1151211-90${state.orders.size + 1}` };
      state.orders.set(a.storagePath, row);
      return { ok: true as const, orderId: row.id, created: true };
    },
    siteImageRow: async (slot: string) => state.siteRows.get(slot) ?? null,
    decodeSiteImage: async () => (state.decodeOk ? { ok: true as const, width: 1200, height: 900 } : { ok: false as const, error: "invalid_image" as const }),
    replaceSiteImage: async (input: { slot: { slotKey: string }; expectedPreviousPath: string | null; source: string; alt?: string; model?: string | null }) => {
      const cur = state.siteRows.get(input.slot.slotKey)?.storage_path ?? null;
      if (cur !== input.expectedPreviousPath) throw new Error("site_image_conflict");
      writes.push(`replace ${input.slot.slotKey} source=${input.source} alt=${input.alt ?? "-"} model=${input.model ?? "-"}`);
      const next = `slots/${input.slot.slotKey}/new-${writes.length}.jpg`;
      state.siteRows.set(input.slot.slotKey, siteRow(input.slot.slotKey, { storage_path: next, updated_at: `2026-12-11T0${writes.length}:00:00Z` }));
      return { storagePath: next, publicUrl: `https://pub/${next}`, alt: input.alt ?? "舊的替代文字" };
    },
    updateSiteImageAlt: async (slot: string, alt: string, expected: string) => {
      const row = state.siteRows.get(slot);
      if (!row || row.updated_at !== expected) return { ok: false as const, reason: "conflict" as const };
      writes.push(`alt ${slot} ${alt}`);
      state.siteRows.set(slot, { ...row, alt, updated_at: "2026-12-11T09:00:00Z" });
      return { ok: true as const, updated_at: "2026-12-11T09:00:00Z" };
    },
    imageGenInfo: async () => ({ configured: state.imageGenConfigured, model: "gemini-3-pro-image" }),
    generateSiteImage: async (input: { timeoutMs: number }) => {
      state.genCalls += 1;
      assert.ok(input.timeoutMs <= 45_000, "生成時間預算要留給 maxDuration 60 的其他步驟");
      if (state.genResult instanceof Error) throw state.genResult;
      return { bytes: state.genResult, mimeType: "image/jpeg", model: "gemini-3-pro-image", attempts: 1 };
    },
  };
  const deps: McpDeps = {
    actor: () => actor,
    now: () => T0,
    confirmKey: () => KEY,
    audit: async (e) => {
      audits.push(e);
    },
    auditStrict: async (e) => {
      strictAudits.push(e);
      return true;
    },
    countToday: async (action) => state.countToday + strictAudits.filter((a) => a.action === action).length,
    consumeConfirmNonce: async (nonce) => {
      if (usedNonces.has(nonce)) return false;
      usedNonces.add(nonce);
      return true;
    },
    data: data as unknown as McpDeps["data"],
  };
  const tools = new Map<string, { config: ToolConfig; handler: ToolHandler }>();
  registerNinaTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, deps);
  const call = async (name: string, args: Record<string, unknown>) => {
    const t = tools.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    const parsed = (t.config.inputSchema as { parse(v: unknown): Record<string, unknown> }).parse(args);
    const r = await t.handler(parsed);
    const text = r.content[0].text;
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { isError: Boolean(r.isError), text, json };
  };
  return {
    state,
    writes,
    fetches,
    audits,
    strictAudits,
    siteRow,
    call,
    tools,
    setActor: (a: Partial<McpActor>) => {
      actor = { ...actor, ...a };
    },
  };
}

const URL1 = "https://files.example.com/a.pdf";

/* ================================================================ create_work_order_from_url */

test("🔴 從網址建單 第一步：下載＋驗證，回解析／ERP／大小／sha256 前綴／會員，零寫入", async () => {
  const h = harness();
  const r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, member_id: MEMBER });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json?.status, "needs_confirmation");
  const p = r.json?.preview as Record<string, any>;
  assert.equal(p.parsed.customer, "連線測試");
  assert.equal(p.parsed.spec, "TESTONLY");
  assert.equal(p.erp.matched, true);
  assert.equal(p.file.size_bytes, PDF.length);
  assert.equal(p.file.sha256_prefix, createHash("sha256").update(PDF).digest("hex").slice(0, 16));
  assert.equal(p.file.detected, "pdf");
  assert.equal(p.member.id, MEMBER);
  assert.equal(r.json?.daily_limit, FROM_URL_DAILY_LIMIT);
  assert.deepEqual(h.writes, []);
  assert.equal(h.strictAudits.length, 0);
  assert.deepEqual(h.audits.map((a) => a.action), ["mcp.preview.create_work_order_from_url"]);
});

test("🔴 從網址建單 第二步：重新下載比對 sha256、存到 nonce 推導的固定路徑、走共用收尾建單；回 order_no 與 id", async () => {
  const h = harness();
  const first = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, member_id: MEMBER });
  const token = first.json?.confirm_token as string;
  const r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, member_id: MEMBER, confirm_token: token });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json?.executed, true);
  assert.equal(r.json?.created, true);
  assert.equal(r.json?.order_no, "CK1151211-901");
  assert.equal(r.json?.id, "order-1");
  assert.equal(h.fetches.length, 2, "第一步、第二步各下載一次");
  const stored = h.writes.find((w) => w.startsWith("store "))!.slice(6);
  assert.ok(isGeneratedPrintFilePath(stored), `路徑要跟客人上傳同格式：${stored}`);
  assert.match(stored, /^orders\/202612\/[0-9a-f]{10}-/);
  assert.ok(h.writes.includes(`finalize ${stored} member=${MEMBER}`));
  assert.deepEqual(h.strictAudits.map((a) => a.action), ["mcp.create_work_order_from_url"]);
});

test("🔴 從網址建單：第二步下載到的內容變了（sha256 不同）→ 拒絕、不存檔不建單", async () => {
  const h = harness();
  const first = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  h.state.remote = Buffer.from("%PDF-1.7\n% swapped content\n");
  const r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: first.json?.confirm_token });
  assert.equal(r.isError, true);
  assert.match(r.text, /變動過|已失效/);
  assert.deepEqual(h.writes, []);
});

test("🔴 從網址建單 冪等：同一個 confirm_token 重送回既有工單、不重建；執行時同路徑已有單也不重存", async () => {
  const h = harness();
  const first = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  const token = first.json?.confirm_token as string;
  const a = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: token });
  const writesAfterFirst = [...h.writes];
  const b = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: token });
  assert.equal(b.isError, false, b.text);
  assert.equal(b.json?.replay, true);
  assert.equal(b.json?.created, false);
  assert.equal(b.json?.id, a.json?.id);
  assert.deepEqual(h.writes, writesAfterFirst, "重送不再存檔、不再建單");
  assert.equal(h.strictAudits.length, 1, "重送不算每日次數");
  assert.ok(h.audits.some((x) => x.action === "mcp.replay.create_work_order_from_url"));

  // 用過的 token、但上次沒建成單 → 照一般「已用過」拒絕
  const h2 = harness();
  h2.state.finalizeFails = true;
  const f1 = await h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  const t2 = f1.json?.confirm_token as string;
  const failed = await h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: t2 });
  assert.equal(failed.isError, true);
  assert.match(failed.text, /建立工單失敗/);
  assert.ok(h2.writes.some((w) => w.startsWith("remove ")), "建單失敗要清掉這次存的檔，不留孤兒檔");
  const again = await h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: t2 });
  assert.equal(again.isError, true);
  assert.match(again.text, /已經用過/);
});

test("從網址建單：固定路徑只由 nonce 與月份決定，跟客人上傳的路徑格式一致", () => {
  const p1 = urlOrderStoragePath({ nonce: "abc", iat: Math.floor(T0.getTime() / 1000) }, FILE_NAME);
  const p2 = urlOrderStoragePath({ nonce: "abc", iat: Math.floor(T0.getTime() / 1000) + 30 }, FILE_NAME);
  const p3 = urlOrderStoragePath({ nonce: "abd", iat: Math.floor(T0.getTime() / 1000) }, FILE_NAME);
  assert.equal(p1, p2);
  assert.notEqual(p1, p3);
  assert.ok(isGeneratedPrintFilePath(p1));
});

test("🔴 從網址建單 兩步綁定：換檔名／換會員／換網址／換人 → 拒絕不寫入", async () => {
  const h = harness();
  const first = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, member_id: MEMBER });
  const token = first.json?.confirm_token as string;
  const other = FILE_NAME.replace("999999", "999998");
  for (const args of [
    { url: URL1, file_name: other, member_id: MEMBER },
    { url: URL1, file_name: FILE_NAME },
    { url: "https://files.example.com/b.pdf", file_name: FILE_NAME, member_id: MEMBER },
  ]) {
    const r = await h.call("create_work_order_from_url", { ...args, confirm_token: token });
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.text, /參數與產生/);
  }
  h.setActor({ adminId: ADMIN_B });
  const r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, member_id: MEMBER, confirm_token: token });
  assert.equal(r.isError, true);
  assert.match(r.text, /不是發給目前這位管理員/);
  assert.deepEqual(h.writes, []);
});

test("🔴 從網址建單 輸入檢查：檔名不合規則不下載；會員不存在／demo 拒絕；HTML、magic bytes 不符、SSRF／超量錯誤都不建單", async () => {
  const h = harness();
  let r = await h.call("create_work_order_from_url", { url: URL1, file_name: "隨便的檔名.pdf" });
  assert.equal(r.isError, true);
  assert.match(r.text, /命名規則/);
  assert.equal(h.fetches.length, 0, "檔名不對就不下載");

  r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME.replace(".pdf", ".png") });
  assert.equal(r.isError, true);
  assert.equal(h.fetches.length, 0);

  r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, member_id: "44444444-2222-4333-8444-555555555555" });
  assert.equal(r.isError, true);
  assert.match(r.text, /找不到會員/);
  assert.throws(() => h.tools.get("create_work_order_from_url")!.config.inputSchema && (h.tools.get("create_work_order_from_url")!.config.inputSchema as { parse(v: unknown): unknown }).parse({ url: URL1, file_name: FILE_NAME, member_id: "0912345678" }));

  h.state.remote = Buffer.from("<!DOCTYPE html><html><head><title>Google Drive - Virus scan warning</title></head></html>");
  r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  assert.equal(r.isError, true);
  assert.match(r.text, /網頁（HTML）/);

  h.state.remote = JPEG;
  r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  assert.equal(r.isError, true);
  assert.match(r.text, /跟副檔名不符/);

  h.state.remote = new RemoteFetchError("不接受內網或本機位址");
  r = await h.call("create_work_order_from_url", { url: "https://evil.example/a.pdf", file_name: FILE_NAME });
  assert.equal(r.isError, true);
  assert.match(r.text, /內網/);

  h.state.remote = Buffer.concat([PDF, Buffer.alloc(MAX_UPLOAD_BYTES)]);
  r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  assert.equal(r.isError, true);
  assert.match(r.text, /超過上限/);

  assert.deepEqual(h.writes, []);
  assert.equal(h.strictAudits.length, 0);
});

test("從網址建單：Google 雲端硬碟分享連結自動轉成下載網址再抓", async () => {
  const h = harness();
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  await h.call("create_work_order_from_url", { url: `https://drive.google.com/file/d/${id}/view?usp=sharing`, file_name: FILE_NAME });
  assert.deepEqual(h.fetches, [`https://drive.google.com/uc?export=download&id=${id}`]);
});

test("🔴 從網址建單 每日上限 50：用滿就連第一步都拒絕；第二步併發也不超過", async () => {
  const h = harness();
  h.state.countToday = FROM_URL_DAILY_LIMIT;
  const r = await h.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME });
  assert.equal(r.isError, true);
  assert.match(r.text, /每日上限 50/);

  const h2 = harness();
  h2.state.countToday = FROM_URL_DAILY_LIMIT - 1;
  const t1 = (await h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME })).json?.confirm_token;
  const t2 = (await h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME })).json?.confirm_token;
  const results = await Promise.all([
    h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: t1 }),
    h2.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: t2 }),
  ]);
  // 先寫稽核再數：併發時可能少放行、絕不多放行
  assert.ok(results.filter((x) => !x.isError).length <= 1);
  assert.ok(h2.writes.filter((w) => w.startsWith("finalize")).length <= 1);

  // 依序：剩 1 次時第一張執行、第二張被擋
  const h3 = harness();
  h3.state.countToday = FROM_URL_DAILY_LIMIT - 1;
  const s1 = (await h3.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME })).json?.confirm_token;
  const s2 = (await h3.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME })).json?.confirm_token;
  assert.equal((await h3.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: s1 })).isError, false);
  const blocked = await h3.call("create_work_order_from_url", { url: URL1, file_name: FILE_NAME, confirm_token: s2 });
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /每日上限 50/);
  assert.equal(h3.writes.filter((w) => w.startsWith("finalize")).length, 1);
});

/* ================================================================ 站圖 */

test("站圖：本機測試圖位 test.mcp 只在 MCP_OAUTH_DEV=1 且不在 Vercel 時存在；正式站認不得", () => {
  assert.equal(localTestSlotEnabled({ MCP_OAUTH_DEV: "1" }), true);
  assert.equal(localTestSlotEnabled({ MCP_OAUTH_DEV: "1", VERCEL: "1" }), false);
  assert.equal(localTestSlotEnabled({}), false);
  assert.equal(mcpImageSlot("test.mcp", { MCP_OAUTH_DEV: "1", VERCEL: "1" }), null);
  assert.equal(mcpImageSlot("test.mcp", { MCP_OAUTH_DEV: "1" })?.slotKey, "test.mcp");
  assert.equal(mcpImageSlot("hero.main", { VERCEL: "1" })?.slotKey, "hero.main");
  assert.equal(mcpImageSlot("nope", { MCP_OAUTH_DEV: "1" }), null);
});

test("🔴 換圖 第一步零寫入；第二步照後台換圖流程寫入（帶預覽時的 storage_path 當樂觀鎖、alt 帶過去）", async () => {
  const h = harness();
  h.state.siteRows.set("test.mcp", h.siteRow("test.mcp"));
  h.state.remote = PNG;
  const first = await h.call("replace_site_image_from_url", { slot_key: "test.mcp", url: "https://img.example/a.png", alt: "新的說明文字" });
  assert.equal(first.isError, false, first.text);
  const p = first.json?.preview as Record<string, any>;
  assert.equal(p.new_image.format, "png");
  assert.equal(p.new_image.size, "1200x900");
  assert.equal(p.alt_after, "新的說明文字");
  assert.equal(first.json?.daily_limit, SITE_IMAGE_DAILY_LIMITS.replace_site_image_from_url);
  assert.deepEqual(h.writes, []);
  const r = await h.call("replace_site_image_from_url", {
    slot_key: "test.mcp",
    url: "https://img.example/a.png",
    alt: "新的說明文字",
    confirm_token: first.json?.confirm_token,
  });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(h.writes, ["replace test.mcp source=upload alt=新的說明文字 model=-"]);
});

test("換圖沒指定 alt：沿用目前的 alt（預覽列出），寫入時明確帶過去", async () => {
  const h = harness();
  h.state.siteRows.set("hero.main", h.siteRow("hero.main", { alt: "業主改過的說明" }));
  h.state.remote = JPEG;
  const first = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg" });
  assert.equal((first.json?.preview as Record<string, unknown>).alt_after, "業主改過的說明");
  const r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg", confirm_token: first.json?.confirm_token });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(h.writes, ["replace hero.main source=upload alt=業主改過的說明 model=-"]);
});

test("🔴 換圖：預覽後圖位被換過（storage_path 變了）或圖片內容變了 → confirm_token 失效、不寫入", async () => {
  const h = harness();
  h.state.siteRows.set("hero.main", h.siteRow("hero.main"));
  h.state.remote = JPEG;
  const first = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg" });
  h.state.siteRows.set("hero.main", h.siteRow("hero.main", { storage_path: "slots/hero-main/someone-else.jpg" }));
  const r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg", confirm_token: first.json?.confirm_token });
  assert.equal(r.isError, true);
  assert.match(r.text, /變動過|已失效/);

  const h2 = harness();
  h2.state.remote = JPEG;
  const f2 = await h2.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg" });
  h2.state.remote = Buffer.concat([JPEG, Buffer.from("x")]);
  const r2 = await h2.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg", confirm_token: f2.json?.confirm_token });
  assert.equal(r2.isError, true);
  assert.deepEqual([...h.writes, ...h2.writes], []);
});

test("🔴 換圖 驗證跟後台一致：未知圖位、HTML、非 JPG/PNG/WebP、超過 4MB、解碼失敗（含像素上限）一律拒絕", async () => {
  const h = harness();
  let r = await h.call("replace_site_image_from_url", { slot_key: "nope.slot", url: "https://img.example/a.png" });
  assert.equal(r.isError, true);
  assert.match(r.text, /沒有「nope.slot」這個圖位/);
  assert.equal(h.fetches.length, 0);

  h.state.remote = Buffer.from("<html><body>login</body></html>");
  r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.png" });
  assert.match(r.text, /網頁（HTML）/);

  h.state.remote = Buffer.from("GIF89a....");
  r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.gif" });
  assert.match(r.text, /只接受 JPG、PNG 或 WebP/);

  h.state.remote = Buffer.concat([JPEG, Buffer.alloc(4 * 1024 * 1024)]);
  r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/big.jpg" });
  assert.match(r.text, /超過上限/);
  assert.equal(h.fetches.at(-1), "https://img.example/big.jpg");

  h.state.remote = JPEG;
  h.state.decodeOk = false;
  r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/bomb.jpg" });
  assert.match(r.text, /無法解碼|2500 萬/);
  assert.deepEqual(h.writes, []);
});

test("🔴 換圖 每日上限 20", async () => {
  const h = harness();
  h.state.countToday = SITE_IMAGE_DAILY_LIMITS.replace_site_image_from_url;
  h.state.remote = JPEG;
  const r = await h.call("replace_site_image_from_url", { slot_key: "hero.main", url: "https://img.example/a.jpg" });
  assert.equal(r.isError, true);
  assert.match(r.text, /每日上限 20/);
});

test("🔴 AI 重產 第一步不呼叫 Gemini：只回 prompt、模型、預估時間；第二步才生成一次並照換圖流程寫入", async () => {
  const h = harness();
  h.state.siteRows.set("test.mcp", h.siteRow("test.mcp"));
  const first = await h.call("regenerate_site_image", { slot_key: "test.mcp", extra_prompt: "改成黃昏光線" });
  assert.equal(first.isError, false, first.text);
  assert.equal(h.state.genCalls, 0, "第一步不可以呼叫 Gemini");
  const p = first.json?.preview as Record<string, any>;
  assert.match(p.prompt, /空白的 PVC/);
  assert.match(p.prompt, /補充要求：改成黃昏光線/);
  assert.match(p.prompt, /no text/);
  assert.equal(p.model, "gemini-3-pro-image");
  assert.equal(p.attempts, 1);
  assert.equal(p.timeout_seconds, IMAGE_GEN_TIMEOUT_MS / 1000);
  assert.equal(first.json?.daily_limit, SITE_IMAGE_DAILY_LIMITS.regenerate_site_image);
  assert.deepEqual(h.writes, []);

  const r = await h.call("regenerate_site_image", { slot_key: "test.mcp", extra_prompt: "改成黃昏光線", confirm_token: first.json?.confirm_token });
  assert.equal(r.isError, false, r.text);
  assert.equal(h.state.genCalls, 1);
  assert.deepEqual(h.writes, ["replace test.mcp source=ai alt=- model=gemini-3-pro-image"]);
  // 同一個 token 不能再生成一次（不會多燒一次費用）
  const again = await h.call("regenerate_site_image", { slot_key: "test.mcp", extra_prompt: "改成黃昏光線", confirm_token: first.json?.confirm_token });
  assert.equal(again.isError, true);
  assert.equal(h.state.genCalls, 1);
});

test("🔴 AI 重產：逾時／被安全規則擋／產出不是合法圖片 → 回清楚錯誤、原圖不動；沒設金鑰第一步就拒絕", async () => {
  for (const [err, re] of [
    [new Error("timeout"), /超過 42 秒，已中止，原圖沒有任何變動/],
    [new Error("blocked_SAFETY"), /安全規則/],
    [new Error('http_402: {"error":{"code":402}}'), /額度用完/],
    [Buffer.from("not an image"), /沒有通過檢查/],
  ] as Array<[Buffer | Error, RegExp]>) {
    const h = harness();
    h.state.genResult = err;
    const first = await h.call("regenerate_site_image", { slot_key: "hero.main" });
    const r = await h.call("regenerate_site_image", { slot_key: "hero.main", confirm_token: first.json?.confirm_token });
    assert.equal(r.isError, true);
    assert.match(r.text, re);
    assert.deepEqual(h.writes, []);
  }
  const h = harness();
  h.state.imageGenConfigured = false;
  const r = await h.call("regenerate_site_image", { slot_key: "hero.main" });
  assert.equal(r.isError, true);
  assert.match(r.text, /GEMINI_API_KEY/);
  assert.equal(h.state.genCalls, 0);
});

test("🔴 AI 重產 每日上限 10（用滿第一步就拒絕，不會呼叫 Gemini）", async () => {
  const h = harness();
  h.state.countToday = SITE_IMAGE_DAILY_LIMITS.regenerate_site_image;
  const r = await h.call("regenerate_site_image", { slot_key: "hero.main" });
  assert.equal(r.isError, true);
  assert.match(r.text, /每日上限 10/);
  assert.equal(h.state.genCalls, 0);
});

test("update_site_image_alt：dry_run 預設只預覽；confirm_args 原樣帶回才改；預覽後被改過就拒絕；沒有圖不能改", async () => {
  const h = harness();
  h.state.siteRows.set("work.1", h.siteRow("work.1"));
  const pv = await h.call("update_site_image_alt", { slot_key: "work.1", alt: "新的替代文字內容" });
  assert.equal(pv.isError, false, pv.text);
  assert.equal(pv.json?.dry_run, true);
  assert.deepEqual(h.writes, []);
  const confirmArgs = pv.json?.confirm_args as Record<string, unknown>;
  // 跳過預覽／改參數
  let r = await h.call("update_site_image_alt", { slot_key: "work.1", alt: "新的替代文字內容", dry_run: false });
  assert.equal(r.isError, true);
  r = await h.call("update_site_image_alt", { ...confirmArgs, alt: "偷偷換掉的文字" });
  assert.equal(r.isError, true);
  assert.deepEqual(h.writes, []);
  r = await h.call("update_site_image_alt", confirmArgs);
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(h.writes, ["alt work.1 新的替代文字內容"]);
  // 用同一組 confirm_args 再送：updated_at 已變 → 拒絕
  r = await h.call("update_site_image_alt", confirmArgs);
  assert.equal(r.isError, true);
  assert.match(r.text, /已經被改過/);

  const empty = await h.call("update_site_image_alt", { slot_key: "work.2", alt: "沒有圖的圖位" });
  assert.equal(empty.json?.will_execute, false);
});
