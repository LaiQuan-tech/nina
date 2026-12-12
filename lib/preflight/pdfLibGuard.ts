// pdf-lib 解碼的「源頭硬上限」。
//
// 為什麼：pdf-lib 載入時會自動解開物件串流（ObjStm）與 XRef 串流，它的解碼器（Flate／LZW／Ascii85／AsciiHex／
// RunLength，全部繼承 DecodeStream）沒有輸出上限，惡意檔可以讓它解出數 GB、OOM 殺掉行程。詞法預掃（./pdfSafety.ts）
// 只能當第一層——pdf-lib 的容錯解析（skipJibberish、物件串流裡的物件當 /Type…）永遠猜不完。
//
// 做法：攔 DecodeStream.prototype.ensureBuffer（所有解碼器擴充輸出緩衝都走這裡）：
//   · 單一串流的緩衝要長到超過 PER_STREAM_MAX_BYTES（32MB）→ throw（不論在不在預檢期間）；預檢期間更嚴（PREFLIGHT_STREAM_MAX_BYTES）
//   · 預檢期間（withPdfDecodeBudget 內，用 AsyncLocalStorage 隔開同一個 instance 的多個並行預檢）累計所有串流
//     配置的緩衝大小，超過 PREFLIGHT_TOTAL_MAX_BYTES → throw；並把 tripped 記下來（pdf-lib 在 throwOnInvalidObject=false 時
//     會吞掉部分錯誤繼續解析，呼叫端要看 tripped 判斷結果不可信）
//
// 怎麼確定攔到的是 pdf-lib 實際在用的那份類別：不靠 require 內部路徑，而是透過 pdf-lib 公開匯出的
// decodePDFRawStream 實際做出一個 FlateStream，沿原型鏈找到擁有 ensureBuffer 的那個原型（＝DecodeStream.prototype）。
// pdf-lib 內部（ByteStream.fromPDFRawStream → decodePDFRawStream）用的就是同一個模組，所以一定是同一份。
// 裝好之後再用同一條路徑做自我測試（要一個超過上限的緩衝必須 throw），失敗就回 false，呼叫端 fail-closed。
//
// 其他 pdf-lib 內部會不會繞過 DecodeStream 配大記憶體：
//   · decodePDFRawStream：沒有濾鏡時回傳原始 bytes 的 Stream（不配置，大小 ≤ 檔案）；有濾鏡就是 DecodeStream 子類 → 已涵蓋
//   · PDFObjectStreamParser／PDFXRefStreamParser：經 ByteStream.fromPDFRawStream → decodePDFRawStream(...).decode() → 已涵蓋，
//     之後只在解出的 bytes 上建物件（受上面的上限約束）
//   · PDFRawStream 本身：只保存檔案切片，不解碼
//   · LZWStream／Ascii85Stream 建構時的固定小表（4KB／5B）與 FlateStream 的 Huffman 表（≤ 數百 KB）：固定大小，不隨輸入成長
import { AsyncLocalStorage } from "node:async_hooks";
import { PDFDict, PDFName, PDFRawStream, PDFContext, decodePDFRawStream } from "pdf-lib";
import { countStructures, emptyCounts, structureLimitExceeded, type StructureCounts } from "./structureLimits";

/** 單一串流解碼緩衝上限（不在預檢期間也套用，最後一道防線）。 */
export const PER_STREAM_MAX_BYTES = 32 * 1024 * 1024;
/**
 * 預檢期間（withPdfDecodeBudget 內）的上限，比上面嚴很多：pdf-lib 會把解出來的物件串流逐一建成 JS 物件，
 * 實測 30MB 的「0 0 0 …」陣列會吃掉約 1.1GB heap、7MB 約 +330MB RSS（約 40 倍放大）。單支與總量都 8MB，最壞情況約 +400MB；
 * 正常的 Illustrator／印刷 PDF 物件串流遠小於此（頁面內容串流不經 pdf-lib 解，由預檢自己用 zlib 有上限地解）。
 */
export const PREFLIGHT_STREAM_MAX_BYTES = 8 * 1024 * 1024;
export const PREFLIGHT_TOTAL_MAX_BYTES = 8 * 1024 * 1024;

export class PdfDecodeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfDecodeLimitError";
  }
}

type Budget = { used: number; tripped: boolean; limit: number; perStream: number; structures: StructureCounts; warnings: number };
const als = new AsyncLocalStorage<Budget>();

const PATCH_MARK = Symbol.for("nina.preflight.pdfLibGuard");

type DecodeProto = {
  ensureBuffer: (requested: number) => Uint8Array;
  decode: () => Uint8Array;
  buffer?: Uint8Array;
  minBufferLength?: number;
  [PATCH_MARK]?: true;
};

let installed: boolean | null = null;

/** 測試用：模擬「找不到 DecodeStream 原型」（例如未來升版改了內部結構）。 */
export const __guardTestHooks = { forceFailure: false };

/** 透過 pdf-lib 公開 API 做出一個真的解碼串流，沿原型鏈找到擁有 ensureBuffer 的原型。 */
function findDecodeStreamPrototype(): DecodeProto | null {
  const ctx = PDFContext.create();
  const dict = PDFDict.withContext(ctx);
  dict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));
  const stream = decodePDFRawStream(PDFRawStream.of(dict, new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]))) as unknown;
  let proto = stream ? Object.getPrototypeOf(stream) : null;
  for (let depth = 0; proto && depth < 6; depth++) {
    if (Object.prototype.hasOwnProperty.call(proto, "ensureBuffer") && typeof proto.ensureBuffer === "function") return proto as DecodeProto;
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

/** 新緩衝會長到多大（照 pdf-lib 原本的 2 倍成長規則）。 */
function grownSize(self: DecodeProto, requested: number): number {
  let size = typeof self.minBufferLength === "number" && self.minBufferLength > 0 ? self.minBufferLength : 512;
  while (size < requested) size *= 2;
  return size;
}

function patch(proto: DecodeProto): void {
  if (proto[PATCH_MARK]) return;
  const original = proto.ensureBuffer;
  proto.ensureBuffer = function guardedEnsureBuffer(this: DecodeProto, requested: number): Uint8Array {
    const current = this.buffer?.byteLength ?? 0;
    if (requested > current) {
      const size = grownSize(this, requested);
      const budget = als.getStore();
      const perStream = budget ? Math.min(budget.perStream, PER_STREAM_MAX_BYTES) : PER_STREAM_MAX_BYTES;
      if (size > perStream) {
        if (budget) budget.tripped = true;
        throw new PdfDecodeLimitError(`pdf stream decode exceeds ${perStream} bytes`);
      }
      if (budget) {
        budget.used += size - current;
        if (budget.used > budget.limit) {
          budget.tripped = true;
          throw new PdfDecodeLimitError(`pdf decode total exceeds ${budget.limit} bytes`);
        }
      }
    }
    return original.call(this, requested);
  };
  // 解開的物件串流 pdf-lib 會逐一建成 JS 物件：在 decode() 的輸出上數結構，累加進同一份預算（./structureLimits.ts）
  const originalDecode = proto.decode;
  proto.decode = function guardedDecode(this: DecodeProto): Uint8Array {
    const out = originalDecode.call(this);
    const budget = als.getStore();
    if (budget) {
      countStructures(out, budget.structures);
      const over = structureLimitExceeded(budget.structures);
      if (over) {
        budget.tripped = true;
        throw new PdfDecodeLimitError(`pdf structure limit exceeded after decode: ${over}`);
      }
    }
    return out;
  };
  Object.defineProperty(proto, PATCH_MARK, { value: true });
}

/** 自我測試：經公開 API 做出的解碼串流，要一個超過上限的緩衝必須被擋下。 */
function selfTest(): boolean {
  const proto = findDecodeStreamPrototype();
  if (!proto || !proto[PATCH_MARK]) return false;
  const ctx = PDFContext.create();
  const dict = PDFDict.withContext(ctx);
  dict.set(PDFName.of("Filter"), PDFName.of("ASCIIHexDecode"));
  const s = decodePDFRawStream(PDFRawStream.of(dict, new Uint8Array([0x3e]))) as unknown as DecodeProto;
  try {
    s.ensureBuffer(PER_STREAM_MAX_BYTES + 1);
    return false; // 沒被擋 = patch 沒生效
  } catch (err) {
    return err instanceof PdfDecodeLimitError;
  }
}

const WARN_MARK = Symbol.for("nina.preflight.pdfLibGuard.warn");

/**
 * pdf-lib 遇到無效物件會 console.warn 兩行（惡意檔可以噴出近百萬行）。包一次 console.warn：只有在預檢的
 * ALS context 內才丟棄並計數，context 外行為完全不變。
 */
function wrapConsoleWarn(): void {
  const current = console.warn as typeof console.warn & { [WARN_MARK]?: true };
  if (current[WARN_MARK]) return;
  const original = current;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const budget = als.getStore();
    if (budget) {
      budget.warnings++;
      return;
    }
    return original.apply(this ?? console, args as []);
  } as typeof console.warn & { [WARN_MARK]?: true };
  Object.defineProperty(wrapped, WARN_MARK, { value: true });
  console.warn = wrapped;
}

/** 安裝（冪等）。回 false＝裝不上或驗證不過，呼叫端必須 fail-closed（不呼叫 pdf-lib）。 */
export function installPdfLibGuard(): boolean {
  if (__guardTestHooks.forceFailure) return false;
  if (installed !== null) return installed;
  try {
    const proto = findDecodeStreamPrototype();
    if (!proto || typeof proto.decode !== "function") return (installed = false);
    patch(proto);
    wrapConsoleWarn();
    installed = selfTest();
  } catch (err) {
    console.error("[preflight] pdf-lib guard install failed:", err);
    installed = false;
  }
  return installed;
}

/**
 * 在一份解碼預算內執行 fn（同一個 instance 的並行預檢各有各的預算）。
 * 回傳 fn 的結果與這份預算有沒有被觸發（tripped=true → pdf-lib 的結果不可信，應回 SAFETY_LIMIT）。
 */
export async function withPdfDecodeBudget<T>(
  fn: () => Promise<T>,
  opts: { limit?: number; perStream?: number; initialStructures?: StructureCounts } = {}
): Promise<{ value?: T; error?: unknown; tripped: boolean; used: number; warnings: number }> {
  const budget: Budget = {
    used: 0,
    tripped: false,
    limit: opts.limit ?? PREFLIGHT_TOTAL_MAX_BYTES,
    perStream: opts.perStream ?? PREFLIGHT_STREAM_MAX_BYTES,
    structures: { ...(opts.initialStructures ?? emptyCounts()) },
    warnings: 0,
  };
  return als.run(budget, async () => {
    try {
      const value = await fn();
      return { value, tripped: budget.tripped, used: budget.used, warnings: budget.warnings };
    } catch (error) {
      return { error, tripped: budget.tripped || error instanceof PdfDecodeLimitError, used: budget.used, warnings: budget.warnings };
    }
  });
}

/** 測試用：在預檢 ALS context 內執行（不做任何解碼），回傳期間被吞掉的 console.warn 次數。 */
export async function __runInPreflightContext(fn: () => void | Promise<void>): Promise<number> {
  const r = await withPdfDecodeBudget(async () => {
    await fn();
  });
  return r.warnings;
}
