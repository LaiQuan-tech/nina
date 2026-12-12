// PDF（含 PDF 相容的 .ai）預檢：版本、頁數、裁切／出血框、與工單尺寸比對、未嵌入字體、RGB／特別色、加密。
// 用 pdf-lib 只做「讀物件字典」，不渲染。資料流自己用 node:zlib 解（有輸出上限），不用 pdf-lib 的無上限解碼器。
import { constants as zc, inflateSync } from "node:zlib";
import { pdfSafeToLoad } from "./pdfSafety";
import { installPdfLibGuard, withPdfDecodeBudget } from "./pdfLibGuard";
import { countStructures, structureLimitExceeded } from "./structureLimits";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  type PDFObject,
  type PDFContext,
  type PDFPage,
} from "pdf-lib";
import {
  PT_TO_MM,
  orderSizeToMm,
  round1,
  type OrderSize,
  type PreflightIssue,
  type SizeMm,
} from "./types";

// ── 安全上限 ────────────────────────────────────────────────────────────────
export const PDF_LIMITS = {
  // ObjStm／XRef 串流（pdf-lib 載入時會解）的上限在 ./pdfSafety.ts PDF_SAFETY_LIMITS
  /** 單支內容串流解壓上限。 */
  contentMaxBytes: 16 * 1024 * 1024,
  /** 內容串流解壓總量上限（超過就停止掃描色彩運算子，結果標註為部分檢查）。 */
  contentTotalBytes: 48 * 1024 * 1024,
  /** 最多檢查幾頁的資源（字體／色彩）。 */
  maxPages: 50,
  /** 字體列舉時最多看幾個間接物件。 */
  maxObjects: 200_000,
  /** 資源遞迴（Form XObject／Pattern）最大深度與節點數。 */
  maxDepth: 8,
  maxResourceNodes: 5000,
};

/** 陣列欄位（colorSpaces／spotColors／fontsNotEmbedded）最多幾項、每個名稱最多幾字（防 jsonb 被惡意膨脹）。 */
export const LIST_MAX = 30;
export const NAME_MAX = 80;
/** 解析時每個集合最多收幾個不同名稱（防記憶體膨脹；超過只計數）。 */
const SET_MAX = 1000;

const SIZE_TOLERANCE_MM = 2;
const MIN_BLEED_MM = 2;

export type PdfFinding = {
  parsed: boolean;
  app?: string;
  appVersion?: string;
  pages?: number;
  trimMm?: SizeMm;
  mediaMm?: SizeMm;
  bleedMm?: number | null;
  colorSpaces?: string[];
  spotColors?: string[];
  fontsNotEmbedded?: string[];
  issues: PreflightIssue[];
};

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

/** 有上限的集合：名稱截到 NAME_MAX 字，最多收 SET_MAX 個，超過只把 overflow 計數。 */
class CappedSet {
  readonly items = new Set<string>();
  overflow = 0;
  add(name: string): void {
    const v = name.slice(0, NAME_MAX);
    if (this.items.has(v)) return;
    if (this.items.size >= SET_MAX) this.overflow++;
    else this.items.add(v);
  }
  get total(): number {
    return this.items.size + this.overflow;
  }
  /** 排序後最多 LIST_MAX 項。 */
  list(): string[] {
    return [...this.items].sort().slice(0, LIST_MAX);
  }
}

/** 訊息用：最多列 shown 個、每個截到 40 字、名稱部分總長不超過 200 字；沒列完就加「等 N 個」（確保總數一定看得到）。 */
function joinNames(list: string[], total: number, shown = 10): string {
  const parts: string[] = [];
  let len = 0;
  for (const raw of list.slice(0, shown)) {
    const name = raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
    if (parts.length > 0 && len + name.length + 1 > 200) break;
    parts.push(name);
    len += name.length + 1;
  }
  return parts.join("、") + (total > parts.length ? ` 等 ${total} 個` : "");
}

/** 有上限的資料流解碼：只支援無壓縮與單一 FlateDecode；其他濾鏡 → null（略過）。 */
function decodeStream(stream: PDFRawStream, maxBytes: number): Uint8Array | null {
  const filter = stream.dict.lookup(PDFName.of("Filter"));
  let flate = false;
  if (filter === undefined) flate = false;
  else if (filter instanceof PDFName && filter.decodeText() === "FlateDecode") flate = true;
  else if (filter instanceof PDFArray && filter.size() === 1) {
    const f = filter.lookup(0);
    if (f instanceof PDFName && f.decodeText() === "FlateDecode") flate = true;
    else return null;
  } else return null;
  if (!flate) return stream.contents.length <= maxBytes ? stream.contents : null;
  try {
    const out = inflateSync(stream.contents, { finishFlush: zc.Z_SYNC_FLUSH, maxOutputLength: maxBytes });
    return new Uint8Array(out.buffer, out.byteOffset, out.length);
  } catch {
    return null;
  }
}

function nameOf(obj: PDFObject | undefined): string | null {
  return obj instanceof PDFName ? obj.decodeText() : null;
}

function boxOf(ctx: PDFContext, obj: PDFObject | undefined): { llx: number; lly: number; urx: number; ury: number } | null {
  const arr = obj instanceof PDFRef ? ctx.lookup(obj) : obj;
  if (!(arr instanceof PDFArray) || arr.size() !== 4) return null;
  const n: number[] = [];
  for (let i = 0; i < 4; i++) {
    const v = arr.lookup(i);
    if (!(v instanceof PDFNumber)) return null;
    n.push(v.asNumber());
  }
  if (!n.every(Number.isFinite)) return null;
  return { llx: Math.min(n[0], n[2]), lly: Math.min(n[1], n[3]), urx: Math.max(n[0], n[2]), ury: Math.max(n[1], n[3]) };
}

type Box = NonNullable<ReturnType<typeof boxOf>>;
/** 兩個框的交集（不相交時 llx>urx，算出來的出血會是負的 → 視為 0）。 */
function intersectBox(a: Box, b: Box): Box {
  return { llx: Math.max(a.llx, b.llx), lly: Math.max(a.lly, b.lly), urx: Math.min(a.urx, b.urx), ury: Math.min(a.ury, b.ury) };
}
const boxMm = (b: Box): SizeMm => ({ w: round1((b.urx - b.llx) * PT_TO_MM), h: round1((b.ury - b.lly) * PT_TO_MM) });

/** 從 CreatorTool／Creator 字串拆出軟體與版本：Illustrator 給「Adobe Illustrator」＋版本號，其他保留原字串。 */
export function parseCreator(creator: string | null | undefined): { app?: string; appVersion?: string } {
  const s = String(creator ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!s) return {};
  if (/illustrator/i.test(s)) {
    const v = /illustrator(?:\(R\))?(?:\s+CC)?(?:\s+\d{4})?\s*([0-9]+(?:\.[0-9]+)*)/i.exec(s) ?? /([0-9]+(?:\.[0-9]+)+)/.exec(s);
    return { app: "Adobe Illustrator", appVersion: v ? v[1] : undefined };
  }
  if (/coreldraw/i.test(s)) {
    const v = /([0-9]+(?:\.[0-9]+)*)/.exec(s);
    return { app: "CorelDRAW", appVersion: v ? v[1] : undefined };
  }
  return { app: s };
}

function xmpCreatorTool(doc: PDFDocument): string | null {
  const meta = doc.catalog.lookup(PDFName.of("Metadata"));
  if (!(meta instanceof PDFRawStream)) return null;
  const data = decodeStream(meta, 4 * 1024 * 1024);
  if (!data) return null;
  const xml = new TextDecoder("utf-8", { fatal: false }).decode(data);
  const m = /<xmp:CreatorTool>\s*([^<]+?)\s*<\/xmp:CreatorTool>/.exec(xml) ?? /xmp:CreatorTool\s*=\s*"([^"]+)"/.exec(xml);
  return m ? m[1] : null;
}

// ── 色彩空間 ────────────────────────────────────────────────────────────────
type ColorAcc = { spaces: CappedSet; spots: CappedSet; rgbImage: boolean; rgbVector: boolean };
const PROCESS_COLORANTS = new Set(["Cyan", "Magenta", "Yellow", "Black", "None", "All"]);

/** 解析一個色彩空間物件，把用到的空間名稱與特別色記進 acc。回傳是不是 RGB 類。 */
function classifyColorSpace(ctx: PDFContext, raw: PDFObject | undefined, acc: ColorAcc, depth = 0): boolean {
  if (depth > 4 || raw === undefined) return false;
  const cs = raw instanceof PDFRef ? ctx.lookup(raw) : raw;
  const direct = nameOf(cs);
  if (direct) {
    if (direct === "DeviceRGB" || direct === "RGB") {
      acc.spaces.add("DeviceRGB");
      return true;
    }
    if (direct === "DeviceCMYK" || direct === "CMYK") acc.spaces.add("DeviceCMYK");
    else if (direct === "DeviceGray" || direct === "G") acc.spaces.add("DeviceGray");
    else if (direct !== "Pattern") acc.spaces.add(direct.slice(0, 40));
    return false;
  }
  if (!(cs instanceof PDFArray) || cs.size() === 0) return false;
  const family = nameOf(cs.lookup(0));
  switch (family) {
    case "ICCBased": {
      const stream = cs.lookup(1);
      const n = stream instanceof PDFRawStream ? stream.dict.lookup(PDFName.of("N")) : undefined;
      const comps = n instanceof PDFNumber ? n.asNumber() : 0;
      const label = comps === 3 ? "ICCBased(RGB)" : comps === 4 ? "ICCBased(CMYK)" : comps === 1 ? "ICCBased(Gray)" : "ICCBased";
      acc.spaces.add(label);
      return comps === 3;
    }
    case "CalRGB":
      acc.spaces.add("CalRGB");
      return true;
    case "Separation": {
      acc.spaces.add("Separation");
      const name = nameOf(cs.lookup(1));
      if (name && !PROCESS_COLORANTS.has(name)) acc.spots.add(name);
      return false; // 替代色彩空間只是預覽用的 fallback，不算 RGB
    }
    case "DeviceN": {
      acc.spaces.add("DeviceN");
      const names = cs.lookup(1);
      if (names instanceof PDFArray) {
        for (let i = 0; i < Math.min(names.size(), 32); i++) {
          const nm = nameOf(names.lookup(i));
          if (nm && !PROCESS_COLORANTS.has(nm)) acc.spots.add(nm);
        }
      }
      return false;
    }
    case "Indexed":
    case "I":
      acc.spaces.add("Indexed");
      return classifyColorSpace(ctx, cs.get(1), acc, depth + 1);
    case "Pattern":
      return cs.size() > 1 ? classifyColorSpace(ctx, cs.get(1), acc, depth + 1) : false;
    default:
      if (family) acc.spaces.add(family.slice(0, 40));
      return false;
  }
}

const RE_RGB_OP = /(?:^|[\s\]])-?[\d.]+\s+-?[\d.]+\s+-?[\d.]+\s+(?:rg|RG)(?=[\s\[\/(<]|$)/;
const RE_CMYK_OP = /(?:^|[\s\]])-?[\d.]+\s+-?[\d.]+\s+-?[\d.]+\s+-?[\d.]+\s+(?:k|K)(?=[\s\[\/(<]|$)/;
const RE_GRAY_OP = /(?:^|[\s\]])-?[\d.]+\s+(?:g|G)(?=[\s\[\/(<]|$)/;

type WalkState = { ctx: PDFContext; acc: ColorAcc; seen: Set<PDFObject>; nodes: number; contentBytes: number; partial: boolean };

function scanContent(state: WalkState, streamObj: PDFObject | undefined): void {
  const s = streamObj instanceof PDFRef ? state.ctx.lookup(streamObj) : streamObj;
  const streams: PDFRawStream[] = [];
  if (s instanceof PDFRawStream) streams.push(s);
  else if (s instanceof PDFArray) {
    for (let i = 0; i < Math.min(s.size(), 500); i++) {
      const item = s.lookup(i);
      if (item instanceof PDFRawStream) streams.push(item);
    }
  }
  for (const st of streams) {
    if (state.seen.has(st)) continue;
    state.seen.add(st);
    const remaining = PDF_LIMITS.contentTotalBytes - state.contentBytes;
    if (remaining <= 0) {
      state.partial = true;
      return;
    }
    const data = decodeStream(st, Math.min(PDF_LIMITS.contentMaxBytes, remaining));
    if (!data) {
      state.partial = true;
      continue;
    }
    state.contentBytes += data.length;
    const text = latin1(data);
    if (RE_RGB_OP.test(text)) {
      state.acc.spaces.add("DeviceRGB");
      state.acc.rgbVector = true;
    }
    if (RE_CMYK_OP.test(text)) state.acc.spaces.add("DeviceCMYK");
    if (RE_GRAY_OP.test(text)) state.acc.spaces.add("DeviceGray");
  }
}

/** 走一份 Resources：ColorSpace、XObject（影像色彩空間／Form 遞迴）、Shading、Pattern。 */
function walkResources(state: WalkState, resRaw: PDFObject | undefined, depth: number): void {
  if (depth > PDF_LIMITS.maxDepth) {
    state.partial = true;
    return;
  }
  const { ctx, acc } = state;
  const res = resRaw instanceof PDFRef ? ctx.lookup(resRaw) : resRaw;
  if (!(res instanceof PDFDict) || state.seen.has(res)) return;
  state.seen.add(res);
  if (++state.nodes > PDF_LIMITS.maxResourceNodes) {
    state.partial = true;
    return;
  }
  const dictOf = (key: string) => {
    const d = res.lookup(PDFName.of(key));
    return d instanceof PDFDict ? d : null;
  };

  const csDict = dictOf("ColorSpace");
  if (csDict) for (const [, v] of csDict.entries()) if (classifyColorSpace(ctx, v, acc)) acc.rgbVector = true;

  const shDict = dictOf("Shading");
  if (shDict) {
    for (const [, v] of shDict.entries()) {
      const sh = v instanceof PDFRef ? ctx.lookup(v) : v;
      const d = sh instanceof PDFRawStream ? sh.dict : sh instanceof PDFDict ? sh : null;
      if (d && classifyColorSpace(ctx, d.get(PDFName.of("ColorSpace")), acc)) acc.rgbVector = true;
    }
  }

  const patDict = dictOf("Pattern");
  if (patDict) {
    for (const [, v] of patDict.entries()) {
      const p = v instanceof PDFRef ? ctx.lookup(v) : v;
      const d = p instanceof PDFRawStream ? p.dict : p instanceof PDFDict ? p : null;
      if (!d || state.seen.has(d)) continue;
      const sh = d.lookup(PDFName.of("Shading"));
      const shd = sh instanceof PDFRawStream ? sh.dict : sh instanceof PDFDict ? sh : null;
      if (shd && classifyColorSpace(ctx, shd.get(PDFName.of("ColorSpace")), acc)) acc.rgbVector = true;
      if (p instanceof PDFRawStream) {
        walkResources(state, d.get(PDFName.of("Resources")), depth + 1);
        scanContent(state, p);
      }
    }
  }

  const xoDict = dictOf("XObject");
  if (xoDict) {
    for (const [, v] of xoDict.entries()) {
      const xo = v instanceof PDFRef ? ctx.lookup(v) : v;
      if (!(xo instanceof PDFRawStream) || state.seen.has(xo)) continue;
      const subtype = nameOf(xo.dict.lookup(PDFName.of("Subtype")));
      if (subtype === "Image") {
        state.seen.add(xo);
        if (classifyColorSpace(ctx, xo.dict.get(PDFName.of("ColorSpace")), acc)) acc.rgbImage = true;
      } else if (subtype === "Form") {
        walkResources(state, xo.dict.get(PDFName.of("Resources")), depth + 1);
        scanContent(state, xo);
      }
    }
  }
}

// ── 字體 ────────────────────────────────────────────────────────────────────
function cleanFontName(raw: string | null): string {
  if (!raw) return "（未命名字體）";
  return raw.replace(/^[A-Z]{6}\+/, "").slice(0, NAME_MAX);
}

function fontEmbedded(font: PDFDict): boolean {
  const fd = font.lookup(PDFName.of("FontDescriptor"));
  if (!(fd instanceof PDFDict)) return false; // 沒有描述檔（例如沒嵌入的標準 14 字體）＝沒嵌入
  return ["FontFile", "FontFile2", "FontFile3"].some((k) => fd.get(PDFName.of(k)) !== undefined);
}

function collectUnembeddedFonts(ctx: PDFContext, state: { partial: boolean }): CappedSet {
  const names = new CappedSet();
  const check = (font: PDFDict) => {
    const subtype = nameOf(font.lookup(PDFName.of("Subtype")));
    if (subtype === "Type3") return; // Type3 以繪圖指令定義字形，沒有字體檔可嵌
    if (subtype === "Type0") {
      const desc = font.lookup(PDFName.of("DescendantFonts"));
      if (desc instanceof PDFArray) {
        for (let i = 0; i < Math.min(desc.size(), 4); i++) {
          const raw = desc.get(i);
          if (raw instanceof PDFRef) continue; // 間接物件會在列舉時自己被檢查
          const d = desc.lookup(i);
          if (d instanceof PDFDict) check(d);
        }
      }
      return;
    }
    if (!fontEmbedded(font)) names.add(cleanFontName(nameOf(font.lookup(PDFName.of("BaseFont")))));
  };
  let n = 0;
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (++n > PDF_LIMITS.maxObjects) {
      state.partial = true;
      break;
    }
    if (!(obj instanceof PDFDict) || obj instanceof PDFRawStream) continue;
    if (nameOf(obj.get(PDFName.of("Type"))) !== "Font") continue;
    check(obj);
  }
  return names;
}

// ── 非 PDF 相容的 AI（CS 以後沒勾「建立 PDF 相容檔案」）────────────────────────
// 這種檔檔頭仍是 %PDF，但 PDF 部分只有一張佔位頁，頁面文字類似
// "This is an Adobe® Illustrator® File that was saved without PDF Content. ... 'Create PDF Compatible File' ..."。
// 文字可能被拆成多段 Tj／TJ、可能是十六進位字串，所以把內容串流裡所有字串解出來接起來、只留英文字母再比對。

/** 從內容串流文字中取出所有字串（( ) 與 < >）的內容，接成一串。 */
export function extractContentStrings(text: string, maxChars = 200_000): string {
  let out = "";
  const n = text.length;
  for (let i = 0; i < n && out.length < maxChars; i++) {
    const c = text[i];
    if (c === "(") {
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        const ch = text[i];
        if (ch === "\\") {
          const nx = text[i + 1] ?? "";
          const map: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "", f: "", "(": "(", ")": ")", "\\": "\\" };
          if (nx in map) {
            out += map[nx];
            i += 2;
          } else if (/[0-7]/.test(nx)) {
            const m = /^[0-7]{1,3}/.exec(text.slice(i + 1, i + 4))!;
            out += String.fromCharCode(parseInt(m[0], 8) & 0xff);
            i += 1 + m[0].length;
          } else i += 2; // 換行接續或未知跳脫
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) break;
        }
        out += ch;
        i++;
      }
      out += " ";
    } else if (c === "<" && text[i + 1] !== "<") {
      const end = text.indexOf(">", i + 1);
      if (end < 0) break;
      const hex = text.slice(i + 1, end).replace(/[^0-9A-Fa-f]/g, "");
      for (let k = 0; k + 1 < hex.length; k += 2) out += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
      out += " ";
      i = end;
    } else if (c === "<") {
      i++; // 字典開頭 <<
    }
  }
  return out;
}

const PLACEHOLDER_KEY = "savedwithoutpdfcontent";
const lettersOnly = (s: string) => s.replace(/[^A-Za-z]/g, "").toLowerCase();

/** 第 1 頁（含它直接引用的 Form XObject）的內容串流解碼後的文字；有總量上限。 */
function firstPageContentTexts(ctx: PDFContext, page: PDFPage): string[] {
  const texts: string[] = [];
  let budget = 4 * 1024 * 1024;
  const push = (obj: PDFObject | undefined) => {
    const v = obj instanceof PDFRef ? ctx.lookup(obj) : obj;
    const list: PDFRawStream[] = [];
    if (v instanceof PDFRawStream) list.push(v);
    else if (v instanceof PDFArray) {
      for (let i = 0; i < Math.min(v.size(), 100); i++) {
        const it = v.lookup(i);
        if (it instanceof PDFRawStream) list.push(it);
      }
    }
    for (const st of list) {
      if (budget <= 0) return;
      const data = decodeStream(st, budget);
      if (!data) continue;
      budget -= data.length;
      texts.push(latin1(data));
    }
  };
  push(page.node.get(PDFName.of("Contents")));
  const res = page.node.Resources();
  const xo = res?.lookup(PDFName.of("XObject"));
  if (xo instanceof PDFDict) {
    for (const [, v] of xo.entries().slice(0, 50)) {
      const st = v instanceof PDFRef ? ctx.lookup(v) : v;
      if (st instanceof PDFRawStream && nameOf(st.dict.lookup(PDFName.of("Subtype"))) === "Form") push(st);
    }
  }
  return texts;
}

/** 有沒有「這是 Illustrator 存的檔」的跡象：副檔名 .ai、Creator 是 Illustrator、或檔內有 Illustrator 私有資料。 */
export function hasIllustratorEvidence(bytes: Uint8Array, opts: { isAiExt: boolean; creator: string | null }): boolean {
  if (opts.isAiExt) return true;
  if (opts.creator && /illustrator/i.test(opts.creator)) return true;
  return /AIPrivateData|\/Illustrator\b|AIMetaData/.test(latin1(bytes));
}

/**
 * 是不是「沒勾建立 PDF 相容檔案」的 Illustrator 佔位頁。只在有 Illustrator 跡象時才判斷
 * （一般 PDF 內文剛好寫到這句話不算）。
 */
export function isIllustratorPlaceholder(
  bytes: Uint8Array,
  ctx: PDFContext,
  pages: PDFPage[],
  evidence: { isAiExt: boolean; creator: string | null }
): boolean {
  if (!hasIllustratorEvidence(bytes, evidence)) return false;
  // 1) 未壓縮的內容串流：原始 bytes 直接找
  if (/saved\s+without\s+PDF\s+Content/i.test(latin1(bytes))) return true;
  if (pages.length === 0) return false;
  // 2) 已解壓的內容串流：字串內容接起來、只留字母比對（文字被拆成多段 Tj／TJ、十六進位字串也抓得到）
  for (const text of firstPageContentTexts(ctx, pages[0])) {
    if (lettersOnly(extractContentStrings(text)).includes(PLACEHOLDER_KEY)) return true;
    if (lettersOnly(text).includes(PLACEHOLDER_KEY)) return true;
  }
  return false;
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
export async function preflightPdf(
  bytes: Uint8Array,
  orderSize: OrderSize | null | undefined,
  opts: { isAiExt?: boolean } = {}
): Promise<PdfFinding> {
  const issues: PreflightIssue[] = [];
  // 最先做、最便宜：與詞法無關的結構數量上限（./structureLimits.ts）。pdf-lib（以及下面的詞法掃描器）都會為每個
  // 陣列／字典／物件配記憶體，沒有上限
  const structures = countStructures(bytes);
  const over = structureLimitExceeded(structures);
  if (over) {
    console.error("[preflight] structure limit exceeded:", over);
    return {
      parsed: false,
      issues: [{ level: "info", code: "SAFETY_LIMIT", message: "檔案結構過於龐大（物件／陣列數超過安全上限），未自動檢查，請美工開檔確認" }],
    };
  }
  if (!pdfSafeToLoad(bytes)) {
    return {
      parsed: false,
      issues: [{ level: "info", code: "SAFETY_LIMIT", message: "檔案內部壓縮資料超過安全上限，未自動檢查，請美工開檔確認" }],
    };
  }

  // 第二層（源頭硬上限）：pdf-lib 解碼器的緩衝上限與單次預算（./pdfLibGuard.ts）。裝不上或驗證不過 → fail-closed，不呼叫 pdf-lib。
  if (!installPdfLibGuard()) {
    return {
      parsed: false,
      issues: [{ level: "info", code: "SAFETY_LIMIT", message: "PDF 解析器的安全上限無法啟用，未自動檢查，請美工開檔確認" }],
    };
  }
  const loaded = await withPdfDecodeBudget(
    () => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }),
    { initialStructures: structures }
  );
  if (loaded.tripped) {
    return {
      parsed: false,
      issues: [{ level: "info", code: "SAFETY_LIMIT", message: "檔案內部壓縮資料超過安全上限，未自動檢查，請美工開檔確認" }],
    };
  }
  if (!loaded.value) {
    return {
      parsed: false,
      issues: [{ level: "info", code: "PDF_PARSE_FAILED", message: "PDF 結構讀不出來（檔案可能損毀），未自動檢查，請美工開檔確認" }],
    };
  }
  const doc: PDFDocument = loaded.value;
  const ctx = doc.context;
  const finding: PdfFinding = { parsed: true, issues };
  const partialState = { partial: false };

  if (doc.isEncrypted) {
    issues.push({ level: "warn", code: "ENCRYPTED", message: "檔案有加密／權限保護，部分印前軟體可能打不開，建議請客人存成未加密版本" });
  }

  // 版本：XMP CreatorTool 優先，退回 Info /Creator
  let creator: string | null = null;
  try {
    creator = xmpCreatorTool(doc);
  } catch {
    creator = null;
  }
  if (!creator) {
    try {
      creator = doc.getCreator() ?? null;
    } catch {
      creator = null;
    }
  }
  Object.assign(finding, parseCreator(creator));

  const pages = doc.getPages();
  finding.pages = pages.length;

  // 非 PDF 相容的 AI：只有佔位頁，拿它判斷尺寸／字體／出血／RGB 都是誤報，全部略過
  let placeholder = false;
  try {
    placeholder = isIllustratorPlaceholder(bytes, ctx, pages, { isAiExt: opts.isAiExt === true, creator });
  } catch {
    placeholder = false;
  }
  if (placeholder) {
    issues.push({
      level: "error",
      code: "AI_NOT_PDF_COMPATIBLE",
      message: "此 AI 不是 PDF 相容格式（存檔時沒有勾選『建立 PDF 相容檔案』，檔內只有佔位頁），請客人重新存檔時勾選或另存 PDF",
    });
    return finding;
  }

  if (pages.length === 0) {
    issues.push({ level: "info", code: "NO_PAGES", message: "PDF 裡沒有頁面，無法檢查尺寸" });
  } else if (pages.length > 1) {
    issues.push({ level: "info", code: "MULTI_PAGE", message: `共 ${pages.length} 頁（工作區域），尺寸與出血以第 1 頁判斷` });
  }

  // 尺寸／出血（第 1 頁）
  if (pages.length > 0) {
    const leaf = pages[0].node;
    const media = boxOf(ctx, leaf.MediaBox());
    const trim = boxOf(ctx, leaf.get(PDFName.of("TrimBox")));
    const bleed = boxOf(ctx, leaf.get(PDFName.of("BleedBox")));
    const crop = boxOf(ctx, leaf.CropBox());
    if (media) finding.mediaMm = boxMm(media);
    if (trim) finding.trimMm = boxMm(trim);

    if (!trim) {
      finding.bleedMm = null;
      issues.push({ level: "info", code: "NO_TRIMBOX", message: "檔案沒有裁切框（TrimBox），無法自動判斷出血，請美工確認" });
    } else {
      // BleedBox 超出 MediaBox（或 CropBox）的部分印不出來：先取交集再算，免得誤判出血足夠
      let outer = bleed ?? media;
      if (outer && media) outer = intersectBox(outer, media);
      if (outer && crop) outer = intersectBox(outer, crop);
      if (outer) {
        const margin = Math.min(trim.llx - outer.llx, trim.lly - outer.lly, outer.urx - trim.urx, outer.ury - trim.ury);
        const mm = Math.max(0, round1(margin * PT_TO_MM));
        finding.bleedMm = mm;
        if (mm < MIN_BLEED_MM) {
          issues.push({
            level: "warn",
            code: "BLEED_INSUFFICIENT",
            message: mm <= 0 ? "沒有出血，建議每邊加 3mm 出血" : `出血不足：最窄一邊只有 ${mm}mm，建議每邊 3mm`,
          });
        }
      } else {
        finding.bleedMm = null;
      }
    }

    // 與工單尺寸比對（允許旋轉 90 度）
    const { mm: want, unknownUnit } = orderSizeToMm(orderSize);
    const basis = trim ?? media;
    if (unknownUnit) {
      issues.push({ level: "info", code: "SIZE_UNIT_UNKNOWN", message: `工單尺寸單位「${unknownUnit}」不認得，略過尺寸比對` });
    } else if (want && basis) {
      const got = boxMm(basis);
      const fits = (a: SizeMm, b: SizeMm) => Math.abs(a.w - b.w) <= SIZE_TOLERANCE_MM && Math.abs(a.h - b.h) <= SIZE_TOLERANCE_MM;
      if (!fits(got, want) && !fits({ w: got.h, h: got.w }, want)) {
        issues.push({
          level: "warn",
          code: "SIZE_MISMATCH",
          message: `檔案${trim ? "成品" : "頁面"}尺寸 ${got.w}×${got.h}mm 與工單 ${want.w}×${want.h}mm 不符（差超過 ${SIZE_TOLERANCE_MM}mm）`,
        });
      }
    }
  }

  // 字體
  const fonts = collectUnembeddedFonts(ctx, partialState);
  finding.fontsNotEmbedded = fonts.list();
  if (fonts.total > 0) {
    issues.push({ level: "error", code: "FONT_NOT_EMBEDDED", message: `字體未嵌入／未轉外框：${joinNames(fonts.list(), fonts.total)}` });
  }

  // 色彩空間（最多 maxPages 頁）
  const state: WalkState = {
    ctx,
    acc: { spaces: new CappedSet(), spots: new CappedSet(), rgbImage: false, rgbVector: false },
    seen: new Set(),
    nodes: 0,
    contentBytes: 0,
    partial: false,
  };
  for (const page of pages.slice(0, PDF_LIMITS.maxPages)) {
    walkResources(state, page.node.Resources(), 0);
    scanContent(state, page.node.get(PDFName.of("Contents")));
  }
  if (pages.length > PDF_LIMITS.maxPages) state.partial = true;
  finding.colorSpaces = state.acc.spaces.list();
  finding.spotColors = state.acc.spots.list();
  if (state.acc.rgbImage || state.acc.rgbVector) {
    const where = [state.acc.rgbImage ? "影像" : null, state.acc.rgbVector ? "向量／文字" : null].filter(Boolean).join("、");
    issues.push({ level: "warn", code: "RGB_COLOR", message: `含 RGB 色彩（${where}），印刷會轉成 CMYK，顏色可能偏差，建議請客人轉 CMYK` });
  }
  if (state.acc.spots.total > 0) {
    issues.push({ level: "info", code: "SPOT_COLORS", message: `含特別色：${joinNames(finding.spotColors, state.acc.spots.total)}` });
  }
  if (state.partial || partialState.partial) {
    issues.push({ level: "info", code: "PARTIAL_CHECK", message: "檔案很大或結構複雜，只檢查了部分內容（已達安全上限）" });
  }
  return finding;
}
