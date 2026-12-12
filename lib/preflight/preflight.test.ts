import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import sharp from "sharp";
import { PDFDocument, PDFName } from "pdf-lib";
import { runPreflight, asPreflight, orderSizeToMm, shouldPreflight, statusFromIssues, fileExtOf, type PreflightResult } from "./index";
import { cdrVersionFromChar, cdrVersionLabel } from "./cdr";
import { parseCreator } from "./pdf";
import { pdfSafeToLoad } from "./pdfSafety";
import { extractCdrZipPreview, readZipEntries, readZipEntryHead } from "./zip";
import {
  buildCleanPdf,
  buildIllustratorPdf,
  buildLegacyAi,
  buildObjStmBombPdf,
  buildRiffCdr,
  buildZip,
  buildZipCdr,
  buildNoPdfContentAi,
  buildPdfWithStream,
  flateBomb,
} from "./testSamples";
import { clampResult } from "./index";

const NOW = () => new Date("2026-12-12T00:00:00.000Z");
const codes = (r: PreflightResult) => r.issues.map((i) => i.code).sort();

async function tinyPng(): Promise<Uint8Array> {
  return new Uint8Array(await sharp({ create: { width: 8, height: 6, channels: 3, background: "#e11" } }).png().toBuffer());
}

// ── (a) Illustrator PDF 相容 .ai ────────────────────────────────────────────
test("(a) PDF 相容 .ai：版本、尺寸、出血不足、未嵌入字體、RGB 影像、特別色", async () => {
  const r = await runPreflight({ bytes: await buildIllustratorPdf(), fileName: "名片_90x54cm.ai", orderSize: { w: 9, h: 5.4, unit: "cm" }, now: NOW });
  assert.equal(r.v, 1);
  assert.equal(r.kind, "ai-pdf");
  assert.equal(r.status, "error");
  assert.equal(r.app, "Adobe Illustrator");
  assert.equal(r.appVersion, "27.0");
  assert.equal(r.pages, 1);
  assert.deepEqual(r.trimMm, { w: 90, h: 54 });
  assert.deepEqual(r.mediaMm, { w: 92, h: 56 });
  assert.equal(r.bleedMm, 1);
  assert.deepEqual(r.fontsNotEmbedded, ["Helvetica", "MingLiU"]); // 已嵌入的 MyriadPro 與 Type3 不列
  assert.ok(r.colorSpaces?.includes("DeviceRGB"));
  assert.ok(r.colorSpaces?.includes("DeviceCMYK"));
  assert.deepEqual(r.spotColors, ["PANTONE 186 C"]);
  assert.deepEqual(codes(r), ["BLEED_INSUFFICIENT", "FONT_NOT_EMBEDDED", "RGB_COLOR", "SPOT_COLORS"]);
  assert.equal(r.issues.find((i) => i.code === "FONT_NOT_EMBEDDED")?.level, "error");
  assert.match(r.issues.find((i) => i.code === "FONT_NOT_EMBEDDED")!.message, /字體未嵌入／未轉外框：Helvetica、MingLiU/);
  assert.equal(r.issues.find((i) => i.code === "RGB_COLOR")?.level, "warn");
  assert.equal(r.issues.find((i) => i.code === "SPOT_COLORS")?.level, "info");
  assert.equal(r.checkedAt, "2026-12-12T00:00:00.000Z");
});

test("(a) 尺寸比對：允許旋轉 90 度；差 >2mm → SIZE_MISMATCH；工單沒尺寸就略過；不認得的單位 → info", async () => {
  const bytes = await buildIllustratorPdf({ bleedMm: 3 });
  const rotated = await runPreflight({ bytes, fileName: "a.ai", orderSize: { w: 54, h: 90, unit: "mm" } });
  assert.deepEqual(codes(rotated).filter((c) => c.startsWith("SIZE")), []);
  assert.ok(!codes(rotated).includes("BLEED_INSUFFICIENT"));
  const near = await runPreflight({ bytes, fileName: "a.ai", orderSize: { w: 9.2, h: 5.4, unit: "cm" } }); // 差 2mm：容許
  assert.ok(!codes(near).includes("SIZE_MISMATCH"));
  const off = await runPreflight({ bytes, fileName: "a.ai", orderSize: { w: 90, h: 100, unit: "cm" } });
  assert.ok(codes(off).includes("SIZE_MISMATCH"));
  assert.match(off.issues.find((i) => i.code === "SIZE_MISMATCH")!.message, /90×54mm 與工單 900×1000mm/);
  const none = await runPreflight({ bytes, fileName: "a.ai", orderSize: { w: null, h: null, unit: "cm" } });
  assert.ok(!codes(none).some((c) => c.startsWith("SIZE")));
  const weird = await runPreflight({ bytes, fileName: "a.ai", orderSize: { w: 1, h: 1, unit: "才" } });
  assert.ok(codes(weird).includes("SIZE_UNIT_UNKNOWN"));
});

test("(a) 沒有 TrimBox → info 無法判斷出血、bleedMm=null；尺寸改用 MediaBox 比對", async () => {
  const r = await runPreflight({ bytes: await buildIllustratorPdf({ withTrim: false }), fileName: "a.pdf", orderSize: { w: 92, h: 56, unit: "mm" } });
  assert.equal(r.kind, "pdf");
  assert.equal(r.bleedMm, null);
  assert.equal(r.trimMm, undefined);
  assert.ok(codes(r).includes("NO_TRIMBOX"));
  assert.ok(!codes(r).includes("SIZE_MISMATCH"));
});

test("(a) 乾淨的 CMYK PDF、出血 3mm → ok、沒有任何 issue", async () => {
  const r = await runPreflight({ bytes: await buildCleanPdf(), fileName: "card.pdf", orderSize: { w: 9, h: 5.4, unit: "cm" } });
  assert.equal(r.status, "ok");
  assert.equal(r.kind, "pdf");
  assert.equal(r.bleedMm, 3);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.colorSpaces, ["DeviceCMYK"]);
});

test("(a) 加密 PDF → warn ENCRYPTED；多頁 → info MULTI_PAGE", async () => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([200, 200]);
  doc.addPage([200, 200]);
  doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: "Standard", V: 1, R: 2, O: "x", U: "y", P: -4 }));
  const r = await runPreflight({ bytes: await doc.save({ useObjectStreams: false }), fileName: "enc.pdf" });
  assert.ok(codes(r).includes("ENCRYPTED"));
  assert.ok(codes(r).includes("MULTI_PAGE"));
  assert.equal(r.pages, 2);
  assert.equal(r.status, "warn");
});

test("(a) 向量用 rg 運算子（DeviceRGB）與 ICCBased N=3 色彩空間 → RGB_COLOR", async () => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const page = doc.addPage([100, 100]);
  const icc = ctx.register(ctx.stream(new Uint8Array([0]), { N: 3 }));
  page.node.set(PDFName.of("Resources"), ctx.obj({ ColorSpace: { CS1: ctx.obj([PDFName.of("ICCBased"), icc]) } }));
  page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream("1 0 0 rg 0 0 10 10 re f")));
  const r = await runPreflight({ bytes: await doc.save(), fileName: "rgb.pdf" });
  assert.ok(r.colorSpaces?.includes("DeviceRGB"));
  assert.ok(r.colorSpaces?.includes("ICCBased(RGB)"));
  assert.match(r.issues.find((i) => i.code === "RGB_COLOR")!.message, /向量／文字/);
});

test("parseCreator：Illustrator 各種寫法都拆得出版本；其他軟體保留原字串", () => {
  assert.deepEqual(parseCreator("Adobe Illustrator 27.0 (Windows)"), { app: "Adobe Illustrator", appVersion: "27.0" });
  assert.deepEqual(parseCreator("Adobe Illustrator CC 23.0 (Macintosh)"), { app: "Adobe Illustrator", appVersion: "23.0" });
  assert.deepEqual(parseCreator("Adobe Illustrator(R) 24.0"), { app: "Adobe Illustrator", appVersion: "24.0" });
  assert.deepEqual(parseCreator("Adobe InDesign 19.0"), { app: "Adobe InDesign 19.0" });
  assert.deepEqual(parseCreator(null), {});
});

// ── (b) 舊版 PostScript .ai ─────────────────────────────────────────────────
test("(b) %!PS 開頭的 .ai → ai-ps、error AI_NOT_PDF_COMPATIBLE、抓得到 %%Creator 版本", async () => {
  const r = await runPreflight({ bytes: buildLegacyAi(), fileName: "legacy.ai" });
  assert.equal(r.kind, "ai-ps");
  assert.equal(r.status, "error");
  assert.equal(r.app, "Adobe Illustrator");
  assert.equal(r.appVersion, "8.0");
  assert.deepEqual(codes(r), ["AI_NOT_PDF_COMPATIBLE"]);
  assert.match(r.issues[0].message, /建立 PDF 相容檔案/);
});

// ── (c) ZIP 版 CDR ─────────────────────────────────────────────────────────
test("(c) ZIP 版 CDR（content/riffData.cdr = CDRH）→ cdr-zip、CorelDRAW X7、info 提醒", async () => {
  const r = await runPreflight({ bytes: buildZipCdr(await tinyPng()), fileName: "sample.cdr" });
  assert.equal(r.kind, "cdr-zip");
  assert.equal(r.status, "ok");
  assert.equal(r.app, "CorelDRAW");
  assert.equal(r.appVersion, "X7（v17）");
  assert.deepEqual(codes(r), ["CDR_LIMITED_CHECK", "CDR_VERSION"]);
  assert.ok(r.issues.every((i) => i.level === "info"));
});

test("(c) 沒有 riffData.cdr 時改看 content/root.dat（X6+ 結構）", async () => {
  const zip = buildZip([{ name: "content/root.dat", data: buildRiffCdr("K") }]);
  const r = await runPreflight({ bytes: zip, fileName: "a.cdr" });
  assert.equal(r.appVersion, "2018（v20）");
});

test("(c) extractCdrZipPreview 取得 previews/thumbnail.png；沒有預覽、不是 CDR 結構 → null", async () => {
  const png = await tinyPng();
  assert.deepEqual(extractCdrZipPreview(buildZipCdr(png)), png);
  // 只有同層其他 png 預覽
  const alt = buildZip([
    { name: "content/riffData.cdr", data: buildRiffCdr("H") },
    { name: "previews/page1.png", data: png },
  ]);
  assert.deepEqual(extractCdrZipPreview(alt), png);
  assert.equal(extractCdrZipPreview(buildZip([{ name: "content/riffData.cdr", data: buildRiffCdr("H") }])), null);
  // 一般 zip（沒有 content/）就算有 previews/thumbnail.png 也不接
  assert.equal(extractCdrZipPreview(buildZip([{ name: "previews/thumbnail.png", data: png }])), null);
  // 預覽檔內容不是圖 → null
  assert.equal(
    extractCdrZipPreview(buildZip([{ name: "content/x", data: new Uint8Array([1]) }, { name: "previews/thumbnail.png", data: Buffer.from("nope") }])),
    null
  );
});

// ── (d) RIFF 舊版 CDR ──────────────────────────────────────────────────────
test("(d) RIFF 舊版 CDR（CDRD）→ cdr-riff、CorelDRAW X3、info 提醒", async () => {
  const r = await runPreflight({ bytes: buildRiffCdr("D"), fileName: "legacy.cdr" });
  assert.equal(r.kind, "cdr-riff");
  assert.equal(r.status, "ok");
  assert.equal(r.appVersion, "X3（v13）");
  assert.deepEqual(codes(r), ["CDR_LIMITED_CHECK", "CDR_VERSION"]);
});

test("CDR 版本字元對照（libcdr 公式＋維基版本表）", () => {
  assert.equal(cdrVersionFromChar(" "), 3);
  assert.equal(cdrVersionFromChar("9"), 9);
  assert.equal(cdrVersionFromChar("A"), 10);
  assert.equal(cdrVersionFromChar("E"), 14);
  assert.equal(cdrVersionFromChar("?"), null);
  assert.equal(cdrVersionLabel("9"), "9（v9）");
  assert.equal(cdrVersionLabel("E"), "X4（v14）");
  assert.equal(cdrVersionLabel("J"), "2017（v19）");
  assert.equal(cdrVersionLabel("O"), "2022／2023（v24）");
  assert.equal(cdrVersionLabel("Q"), "2025（v26）");
  assert.equal(cdrVersionLabel("Z"), "v35（CDRZ）"); // 對照表以外：顯示版本號＋原字元
  assert.equal(cdrVersionLabel("?"), "CDR?");
});

// ── (e) 垃圾／截斷／zip bomb ────────────────────────────────────────────────
test("(e) 垃圾檔、空檔、截斷的 PDF／ZIP → unsupported＋info，不 throw", async () => {
  const garbage = new Uint8Array(4096).map((_, i) => (i * 7919 + 13) & 255);
  const g = await runPreflight({ bytes: garbage, fileName: "x.ai" });
  assert.deepEqual([g.status, g.kind, codes(g)], ["unsupported", "unknown", ["UNKNOWN_FORMAT"]]);

  const empty = await runPreflight({ bytes: new Uint8Array(0), fileName: "x.pdf" });
  assert.deepEqual([empty.status, codes(empty)], ["unsupported", ["EMPTY_FILE"]]);

  const ai = await buildIllustratorPdf();
  const t = await runPreflight({ bytes: ai.slice(0, 300), fileName: "cut.ai" });
  assert.equal(t.status, "unsupported");
  assert.equal(t.kind, "ai-pdf");
  assert.ok(t.issues.every((i) => i.level === "info"));

  const zip = buildZipCdr(await tinyPng());
  const tz = await runPreflight({ bytes: zip.slice(0, Math.floor(zip.length / 2)), fileName: "cut.cdr" });
  assert.deepEqual([tz.status, tz.kind, codes(tz)], ["unsupported", "cdr-zip", ["CDR_UNREADABLE"]]);

  const riffCut = await runPreflight({ bytes: buildRiffCdr("D").slice(0, 10), fileName: "cut.cdr" });
  assert.equal(riffCut.status, "unsupported");

  // 每個位置截斷都不會 throw
  for (const cut of [1, 5, 50, 500, 1500, ai.length - 10]) {
    const r = await runPreflight({ bytes: ai.slice(0, cut), fileName: "cut.ai" });
    assert.ok(["unsupported", "ok", "warn", "error"].includes(r.status));
  }
});

test("(e) PDF 物件串流 zip bomb → SAFETY_LIMIT，不交給 pdf-lib", async () => {
  const bomb = buildObjStmBombPdf();
  assert.equal(pdfSafeToLoad(bomb), false);
  assert.equal(pdfSafeToLoad(await buildIllustratorPdf()), true);
  const r = await runPreflight({ bytes: bomb, fileName: "bomb.pdf" });
  assert.deepEqual([r.status, codes(r)], ["unsupported", ["SAFETY_LIMIT"]]);
});

test("(e) ZIP bomb：謊報大小的預覽圖解不出來（maxOutputLength）、版本只讀檔頭不解整個 entry", async () => {
  const huge = Buffer.alloc(64 * 1024 * 1024, 0); // 解壓後 64MB，壓縮後約 64KB
  const bomb = buildZip([
    { name: "content/riffData.cdr", data: Buffer.concat([Buffer.from(buildRiffCdr("H")), huge]) },
    { name: "previews/thumbnail.png", data: huge, declaredSize: 100 }, // central directory 謊報 100 bytes
  ]);
  assert.ok(bomb.length < 1024 * 1024);
  const started = Date.now();
  assert.equal(extractCdrZipPreview(bomb), null);
  const entries = readZipEntries(bomb)!;
  const head = readZipEntryHead(bomb, entries[0], 12)!;
  assert.equal(Buffer.from(head).toString("latin1"), "RIFF" + Buffer.from(head.subarray(4, 8)).toString("latin1") + "CDRH");
  const r = await runPreflight({ bytes: bomb, fileName: "bomb.cdr" });
  assert.equal(r.appVersion, "X7（v17）");
  assert.ok(Date.now() - started < 5000);
});

test("(e) ZIP 結構惡意：entry 數超過上限、偏移越界 → 讀不出來", () => {
  const many = buildZip(Array.from({ length: 2100 }, (_, i) => ({ name: `content/${i}`, data: new Uint8Array([0]), store: true })));
  assert.equal(readZipEntries(many), null);
  const z = buildZip([{ name: "content/a", data: deflateRawSync(Buffer.from("x")), store: true }]);
  const broken = Buffer.from(z);
  broken.writeUInt32LE(0x7fffffff, broken.length - 6); // EOCD 的 central directory 偏移指到檔案外
  assert.equal(readZipEntries(new Uint8Array(broken)), null);
});

// ── 純函式 ─────────────────────────────────────────────────────────────────
test("工具函式：副檔名、該不該預檢、status 規則、尺寸換算", () => {
  assert.equal(fileExtOf("美強光_名片.AI"), "ai");
  assert.equal(fileExtOf("noext"), "");
  assert.ok(shouldPreflight("ai") && shouldPreflight("CDR") && shouldPreflight("pdf"));
  assert.ok(!shouldPreflight("tif") && !shouldPreflight("jpg") && !shouldPreflight(null));
  assert.equal(statusFromIssues([]), "ok");
  assert.equal(statusFromIssues([{ level: "info", code: "a", message: "" }]), "ok");
  assert.equal(statusFromIssues([{ level: "info", code: "a", message: "" }, { level: "warn", code: "b", message: "" }]), "warn");
  assert.equal(statusFromIssues([{ level: "error", code: "a", message: "" }, { level: "warn", code: "b", message: "" }]), "error");
  assert.deepEqual(orderSizeToMm({ w: 90, h: 100, unit: "cm" }).mm, { w: 900, h: 1000 });
  assert.deepEqual(orderSizeToMm({ w: 90, h: 54, unit: null }).mm, { w: 900, h: 540 }); // 預設 cm
  assert.deepEqual(orderSizeToMm({ w: 2, h: 3, unit: "in" }).mm, { w: 50.8, h: 76.2 });
  assert.equal(orderSizeToMm({ w: 0, h: 3, unit: "cm" }).mm, null);
});

test("asPreflight：null／壞資料 → null；合法結果原樣保留、壞掉的 issue 被濾掉", async () => {
  assert.equal(asPreflight(null), null);
  assert.equal(asPreflight(undefined), null);
  assert.equal(asPreflight("x"), null);
  assert.equal(asPreflight({ v: 2, status: "ok", kind: "pdf", issues: [] }), null);
  assert.equal(asPreflight({ v: 1, status: "weird", kind: "pdf", issues: [] }), null);
  const real = await runPreflight({ bytes: await buildIllustratorPdf(), fileName: "a.ai", now: NOW });
  assert.deepEqual(asPreflight(JSON.parse(JSON.stringify(real))), JSON.parse(JSON.stringify(real)));
  const messy = asPreflight({ v: 1, status: "warn", kind: "pdf", issues: [{ level: "warn", code: "X", message: "m" }, { level: "bad" }, null], bleedMm: "3" });
  assert.deepEqual(messy?.issues, [{ level: "warn", code: "X", message: "m" }]);
  assert.equal(messy?.bleedMm, undefined);
});

// ── 審查修正 1：安全閘不可被繞過（不得呼叫 pdf-lib） ─────────────────────────
const BOMB = flateBomb(64 * 1024 * 1024); // 解開 64MB（> 單支上限 32MB），壓縮後約 64KB

/** 跑 runPreflight，同時監看 pdf-lib 有沒有被呼叫、時間與記憶體成長。 */
async function runGuarded(bytes: Uint8Array, fileName: string) {
  let loads = 0;
  const orig = PDFDocument.load;
  (PDFDocument as unknown as { load: typeof orig }).load = (async (...args: Parameters<typeof orig>) => {
    loads++;
    return orig.apply(PDFDocument, args);
  }) as typeof orig;
  const rss0 = process.memoryUsage().rss;
  const t0 = Date.now();
  try {
    const r = await runPreflight({ bytes, fileName });
    return { r, loads, ms: Date.now() - t0, rssGrowth: process.memoryUsage().rss - rss0 };
  } finally {
    (PDFDocument as unknown as { load: typeof orig }).load = orig;
  }
}

function assertBlocked(g: Awaited<ReturnType<typeof runGuarded>>, label: string) {
  assert.deepEqual([g.r.status, codes(g.r)], ["unsupported", ["SAFETY_LIMIT"]], label);
  assert.equal(g.loads, 0, `${label}：不得交給 pdf-lib`);
  assert.ok(g.ms < 3000, `${label}：${g.ms}ms`);
  assert.ok(g.rssGrowth < 200 * 1024 * 1024, `${label}：rss +${Math.round(g.rssGrowth / 1048576)}MB`);
}

test("安全閘：/Filter [/ASCIIHexDecode /FlateDecode] 的物件串流炸彈 → SAFETY_LIMIT，不呼叫 pdf-lib", async () => {
  const hex = new Uint8Array(Buffer.from(Buffer.from(BOMB).toString("hex") + ">", "latin1"));
  const pdf = buildPdfWithStream("/Type /ObjStm /N 1 /First 4 /Filter [/ASCIIHexDecode /FlateDecode]", hex);
  assert.equal(pdfSafeToLoad(pdf), false);
  assertBlocked(await runGuarded(pdf, "hex.pdf"), "ASCIIHex+Flate");
});

test("安全閘：#xx 跳脫的 /Obj#53tm 炸彈（單一 Flate）→ 試解超過上限 → SAFETY_LIMIT，不呼叫 pdf-lib", async () => {
  const pdf = buildPdfWithStream("/Type /Obj#53tm /N 1 /First 4 /Filter /Fl#61teDecode", BOMB);
  assert.equal(pdfSafeToLoad(pdf), false);
  assertBlocked(await runGuarded(pdf, "esc.pdf"), "#xx ObjStm");
  const xref = buildPdfWithStream("/Type /#58Ref /W [1 2 1] /Filter /FlateDecode", BOMB);
  assertBlocked(await runGuarded(xref, "xref.pdf"), "#xx XRef");
});

test("安全閘：/LZWDecode（以及 ASCII85、RunLength、陣列多濾鏡）的物件串流一律拒絕，不試解", async () => {
  for (const filter of ["/LZWDecode", "/ASCII85Decode", "/RunLengthDecode", "[/FlateDecode /FlateDecode]", "[/LZWDecode]", "5 0 R"]) {
    const pdf = buildPdfWithStream(`/Type /ObjStm /N 1 /First 4 /Filter ${filter}`, new Uint8Array([0x80, 0x0b, 0x60, 0x50]));
    assert.equal(pdfSafeToLoad(pdf), false, filter);
    assertBlocked(await runGuarded(pdf, "lzw.pdf"), filter);
  }
});

test("安全閘：間接參照的 /Type、怪 DecodeParms、藏在字串裡的假 obj、未閉合字串藏 ObjStm → 拒絕", () => {
  const small = new Uint8Array(Buffer.from("1 0 2 0"));
  assert.equal(pdfSafeToLoad(buildPdfWithStream("/Type 9 0 R /N 1 /First 4", small)), false, "indirect Type");
  assert.equal(pdfSafeToLoad(buildPdfWithStream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /DecodeParms << /JBIG2Globals 5 0 R >>", BOMB)), false);
  assert.equal(pdfSafeToLoad(buildPdfWithStream("/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /DecodeParms 7 0 R", BOMB)), false);
  // 字串裡塞假的「1 0 obj」「endstream」「/Filter /FlateDecode」想讓掃描器錯位
  const hex = new Uint8Array(Buffer.from(Buffer.from(BOMB).toString("hex") + ">", "latin1"));
  assert.equal(
    pdfSafeToLoad(buildPdfWithStream("/Type /ObjStm /J (1 0 obj endstream /Filter /FlateDecode) /Filter [/ASCIIHexDecode /FlateDecode]", hex)),
    false
  );
  // 未閉合的字串把後面的 ObjStm 吞進去：交叉檢查數量對不上
  const sneaky = Buffer.concat([Buffer.from("%PDF-1.7\n9 0 obj\n(unterminated\nendobj\n"), Buffer.from(buildPdfWithStream("/Type /ObjStm /Filter /LZWDecode", small).subarray(9))]);
  assert.equal(pdfSafeToLoad(new Uint8Array(sneaky)), false);
  // 合法的 Predictor 參數與正常大小的物件串流 → 放行
  const okData = new Uint8Array(deflateSync(Buffer.from("1 0 << /A 1 >>")));
  assert.equal(pdfSafeToLoad(buildPdfWithStream("/Type /XRef /W [1 2 1] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >>", okData)), true);
});

// ── 審查修正 2：非 PDF 相容的 AI（佔位頁） ─────────────────────────────────
test("佔位頁 .ai（壓縮內容、文字拆成多段 TJ 與十六進位字串）→ ai-pdf＋error AI_NOT_PDF_COMPATIBLE，不做尺寸／字體／出血／RGB 判斷", async () => {
  for (const compressed of [true, false]) {
    const r = await runPreflight({ bytes: await buildNoPdfContentAi({ compressed }), fileName: "nopdf.ai", orderSize: { w: 90, h: 54, unit: "cm" } });
    assert.equal(r.kind, "ai-pdf");
    assert.equal(r.status, "error");
    assert.deepEqual(codes(r), ["AI_NOT_PDF_COMPATIBLE"], `compressed=${compressed}`);
    assert.equal(r.app, "Adobe Illustrator");
    assert.equal(r.appVersion, "27.0");
    assert.equal(r.trimMm, undefined);
    assert.equal(r.mediaMm, undefined);
    assert.equal(r.fontsNotEmbedded, undefined);
    assert.equal(r.colorSpaces, undefined);
    assert.match(r.issues[0].message, /建立 PDF 相容檔案/);
  }
});

test("佔位頁偵測不誤報：正常的 Illustrator PDF 沒有 AI_NOT_PDF_COMPATIBLE", async () => {
  const r = await runPreflight({ bytes: await buildIllustratorPdf(), fileName: "a.ai" });
  assert.ok(!codes(r).includes("AI_NOT_PDF_COMPATIBLE"));
});

// ── 審查修正 3：陣列與訊息長度上限 ─────────────────────────────────────────
test("上限：50 個超長名稱的未嵌入字體與特別色 → 陣列最多 30 項、名稱 ≤80 字、訊息註明總數且 ≤300 字", async () => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const page = doc.addPage([100, 100]);
  const fonts: Record<string, unknown> = {};
  const spaces: Record<string, unknown> = {};
  for (let k = 0; k < 50; k++) {
    const long = `F${String(k).padStart(2, "0")}${"X".repeat(200)}`;
    fonts[`F${k}`] = ctx.register(ctx.obj({ Type: "Font", Subtype: "TrueType", BaseFont: long }));
    spaces[`CS${k}`] = ctx.obj([PDFName.of("Separation"), PDFName.of(`PANTONE ${k} ${"Y".repeat(200)}`), PDFName.of("DeviceCMYK"), ctx.obj({})]);
  }
  page.node.set(PDFName.of("Resources"), ctx.obj({ Font: fonts as never, ColorSpace: spaces as never }));
  const r = await runPreflight({ bytes: await doc.save(), fileName: "many.pdf" });
  assert.equal(r.fontsNotEmbedded!.length, 30);
  assert.equal(r.spotColors!.length, 30);
  assert.ok(r.fontsNotEmbedded!.every((n) => n.length <= 80));
  assert.ok(r.spotColors!.every((n) => n.length <= 80));
  const fontIssue = r.issues.find((i) => i.code === "FONT_NOT_EMBEDDED")!;
  const spotIssue = r.issues.find((i) => i.code === "SPOT_COLORS")!;
  assert.match(fontIssue.message, /等 50 個/);
  assert.match(spotIssue.message, /等 50 個/);
  assert.ok(r.issues.every((i) => i.message.length <= 300));
  assert.ok(JSON.stringify(r).length < 12_000, `json ${JSON.stringify(r).length}`);
});

test("clampResult：issue 超過 30 條 → 先留 error／warn、最後一條註明截斷；超長字串被截短", () => {
  const issues: PreflightResult["issues"] = Array.from({ length: 100 }, (_, k) => ({ level: "info" as const, code: `I${k}`, message: "訊".repeat(1000) }));
  issues.push({ level: "error", code: "E", message: "e" });
  const r = clampResult({ v: 1, status: "error", kind: "pdf", app: "a".repeat(500), spotColors: Array(99).fill("s".repeat(500)), issues, checkedAt: "" });
  assert.equal(r.issues.length, 30);
  assert.equal(r.issues[0].code, "E");
  assert.equal(r.issues[29].code, "ISSUES_TRUNCATED");
  assert.ok(r.issues.every((i) => i.message.length <= 300));
  assert.equal(r.spotColors!.length, 30);
  assert.ok(r.spotColors!.every((x) => x.length <= 80));
  assert.ok(r.app!.length <= 120);
});

// ── 審查修正 4：出血先與 MediaBox／CropBox 取交集 ───────────────────────────
async function boxedPdf(boxes: { media: number[]; trim: number[]; bleed?: number[]; crop?: number[] }) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const page = doc.addPage([100, 100]);
  page.node.set(PDFName.of("MediaBox"), ctx.obj(boxes.media));
  page.node.set(PDFName.of("TrimBox"), ctx.obj(boxes.trim));
  if (boxes.bleed) page.node.set(PDFName.of("BleedBox"), ctx.obj(boxes.bleed));
  if (boxes.crop) page.node.set(PDFName.of("CropBox"), ctx.obj(boxes.crop));
  return doc.save();
}
const MMPT = 72 / 25.4;

test("出血：BleedBox 超出 MediaBox → 以交集計算（0.5mm，warn）；CropBox 更小 → 再取交集（1mm）", async () => {
  const t = [10 * MMPT, 10 * MMPT, 100 * MMPT, 64 * MMPT]; // 90×54mm
  const grow = (mm: number) => [t[0] - mm * MMPT, t[1] - mm * MMPT, t[2] + mm * MMPT, t[3] + mm * MMPT];
  const a = await runPreflight({ bytes: await boxedPdf({ media: grow(0.5), trim: t, bleed: grow(5) }), fileName: "a.pdf" });
  assert.equal(a.bleedMm, 0.5);
  assert.ok(codes(a).includes("BLEED_INSUFFICIENT"));
  const b = await runPreflight({ bytes: await boxedPdf({ media: grow(5), trim: t, bleed: grow(5), crop: grow(1) }), fileName: "b.pdf" });
  assert.equal(b.bleedMm, 1);
  assert.ok(codes(b).includes("BLEED_INSUFFICIENT"));
  const c = await runPreflight({ bytes: await boxedPdf({ media: grow(5), trim: t, bleed: grow(3) }), fileName: "c.pdf" });
  assert.equal(c.bleedMm, 3);
  assert.ok(!codes(c).includes("BLEED_INSUFFICIENT"));
});

// ── 複查 should-fix：佔位頁偵測只對 Illustrator 產生的檔 ──────────────────────
test("佔位頁偵測限 Illustrator：一般 PDF（Creator=Word、無 AIPrivateData）內文剛好有這句 → 不誤報；同樣內容存成 .ai → 判定佔位頁", async () => {
  for (const compressed of [false, true]) {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const page = doc.addPage([200, 200]);
    const text = "BT 10 100 Td (Note: a file that was saved without PDF Content cannot be placed.) Tj ET";
    page.node.set(PDFName.of("Contents"), ctx.register(compressed ? ctx.flateStream(text) : ctx.stream(text)));
    doc.setCreator("Microsoft Word");
    const bytes = await doc.save();
    const asPdf = await runPreflight({ bytes, fileName: "manual.pdf" });
    assert.ok(!codes(asPdf).includes("AI_NOT_PDF_COMPATIBLE"), `compressed=${compressed}`);
    const asAi = await runPreflight({ bytes, fileName: "manual.ai" });
    assert.ok(codes(asAi).includes("AI_NOT_PDF_COMPATIBLE"), `compressed=${compressed}`);
  }
  // 副檔名是 .pdf，但 Creator 是 Illustrator（或有 AIPrivateData）→ 仍會判定
  const nopdf = await buildNoPdfContentAi();
  assert.ok(codes(await runPreflight({ bytes: nopdf, fileName: "exported.pdf" })).includes("AI_NOT_PDF_COMPATIBLE"));
});
