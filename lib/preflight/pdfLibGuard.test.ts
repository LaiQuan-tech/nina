import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { runPreflight } from "./index";
import { pdfSafeToLoad } from "./pdfSafety";
import {
  __guardTestHooks,
  installPdfLibGuard,
  withPdfDecodeBudget,
  PdfDecodeLimitError,
  PER_STREAM_MAX_BYTES,
  __runInPreflightContext,
} from "./pdfLibGuard";
import { buildCleanPdf, buildIndirectTypeBombPdf, buildNumberArrayObjStmPdf } from "./testSamples";

const LOAD_OPTS = { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false } as const;
const MB = 1024 * 1024;

function gc() {
  (globalThis as { gc?: () => void }).gc?.();
}

async function measure<T>(fn: () => Promise<T>) {
  gc();
  const rss0 = process.memoryUsage().rss;
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0, rssGrowthMb: Math.round((process.memoryUsage().rss - rss0) / MB) };
}

/** 監看 PDFDocument.load 被呼叫幾次。 */
async function countLoads<T>(fn: () => Promise<T>): Promise<{ value: T; loads: number }> {
  let loads = 0;
  const orig = PDFDocument.load;
  (PDFDocument as unknown as { load: typeof orig }).load = (async (...a: Parameters<typeof orig>) => {
    loads++;
    return orig.apply(PDFDocument, a);
  }) as typeof orig;
  try {
    return { value: await fn(), loads };
  } finally {
    (PDFDocument as unknown as { load: typeof orig }).load = orig;
  }
}

test("守門裝得上，而且打在 pdf-lib 實際用的模組實例上（require 'pdf-lib/cjs/core/streams/DecodeStream' 同一份）", () => {
  assert.equal(installPdfLibGuard(), true);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const DecodeStream = require("pdf-lib/cjs/core/streams/DecodeStream").default;
  assert.equal(DecodeStream.prototype.ensureBuffer.name, "guardedEnsureBuffer");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  assert.equal(require("pdf-lib").PDFDocument, PDFDocument, "import 與 require 拿到同一份 pdf-lib");
  const probe = Object.create(DecodeStream.prototype);
  probe.buffer = new Uint8Array(0);
  probe.minBufferLength = 512;
  assert.throws(() => probe.ensureBuffer(PER_STREAM_MAX_BYTES + 1), PdfDecodeLimitError);
});

test("PoC（落單 `(`＋ObjStm 間接 Type＋ASCIIHex/Flate 64MB 炸彈）：直接交給 pdf-lib 也被源頭上限擋下，RSS 成長 < 150MB", async () => {
  installPdfLibGuard();
  const pdf = buildIndirectTypeBombPdf();
  const direct = await measure(() => withPdfDecodeBudget(() => PDFDocument.load(pdf, LOAD_OPTS)));
  assert.equal(direct.value.tripped, true);
  assert.ok(direct.rssGrowthMb < 150, `rss +${direct.rssGrowthMb}MB`);
  // 預算外（沒有 ALS context）至少套單一串流上限 32MB
  const outside = await measure(() => PDFDocument.load(pdf, LOAD_OPTS).catch((e) => e));
  assert.ok(outside.rssGrowthMb < 150, `outside rss +${outside.rssGrowthMb}MB`);
});

test("PoC 經 runPreflight → unsupported＋SAFETY_LIMIT；`stream ␍␊`／`stream␍` 等變體也一樣", async () => {
  for (const eol of ["\n", " \r\n", "\r", "  \n", "\r\n"]) {
    const pdf = buildIndirectTypeBombPdf({ streamEol: eol });
    const m = await measure(() => runPreflight({ bytes: pdf, fileName: "poc.ai" }));
    assert.equal(m.value.status, "unsupported", JSON.stringify(eol));
    assert.deepEqual(m.value.issues.map((i) => i.code), ["SAFETY_LIMIT"], JSON.stringify(eol));
    assert.ok(m.rssGrowthMb < 150, `${JSON.stringify(eol)} rss +${m.rssGrowthMb}MB`);
    assert.ok(m.ms < 5000, `${JSON.stringify(eol)} ${m.ms}ms`);
  }
});

test("記憶體放大：物件串流解出 30MB 的數字陣列（解碼前 30KB）→ 超過預檢預算被擋，RSS 成長 < 150MB", async () => {
  installPdfLibGuard();
  const pdf = buildNumberArrayObjStmPdf(30 * MB);
  assert.ok(pdf.length < 100 * 1024);
  const direct = await measure(() => withPdfDecodeBudget(() => PDFDocument.load(pdf, LOAD_OPTS)));
  assert.equal(direct.value.tripped, true);
  assert.ok(direct.rssGrowthMb < 150, `rss +${direct.rssGrowthMb}MB`);
  const r = await runPreflight({ bytes: pdf, fileName: "amp.pdf" });
  assert.deepEqual([r.status, r.issues.map((i) => i.code)], ["unsupported", ["SAFETY_LIMIT"]]);
});

test("並行預檢的預算互不干擾：一個超預算、一個正常，同時跑", async () => {
  installPdfLibGuard();
  const bomb = buildNumberArrayObjStmPdf(30 * MB);
  const clean = await buildCleanPdf();
  const [a, b] = await Promise.all([
    withPdfDecodeBudget(() => PDFDocument.load(bomb, LOAD_OPTS)),
    withPdfDecodeBudget(() => PDFDocument.load(clean, LOAD_OPTS)),
  ]);
  assert.equal(a.tripped, true);
  assert.equal(b.tripped, false);
  assert.ok(b.value);
  const [ra, rb] = await Promise.all([runPreflight({ bytes: bomb, fileName: "a.pdf" }), runPreflight({ bytes: clean, fileName: "b.pdf" })]);
  assert.equal(ra.status, "unsupported");
  assert.equal(rb.status, "ok");
});

test("fail-closed：守門裝不上（模擬升版後找不到 DecodeStream）→ 不呼叫 pdf-lib，回 unsupported＋SAFETY_LIMIT", async () => {
  const clean = await buildCleanPdf();
  assert.equal(pdfSafeToLoad(clean), true);
  __guardTestHooks.forceFailure = true;
  try {
    assert.equal(installPdfLibGuard(), false);
    const { value: r, loads } = await countLoads(() => runPreflight({ bytes: clean, fileName: "clean.pdf" }));
    assert.equal(loads, 0);
    assert.deepEqual([r.status, r.issues.map((i) => i.code)], ["unsupported", ["SAFETY_LIMIT"]]);
  } finally {
    __guardTestHooks.forceFailure = false;
  }
  assert.equal((await runPreflight({ bytes: clean, fileName: "clean.pdf" })).status, "ok");
});

test("console.warn：預檢 context 內被吞掉並計數，context 外照常輸出", async () => {
  installPdfLibGuard();
  const seen: unknown[][] = [];
  // 換掉「被包住的原始 warn」不可行（包裝時已綁定），所以從 stderr 寫入點觀察：暫時攔 process.stderr.write
  const origWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: unknown, ...rest: unknown[]) => boolean }).write = (chunk: unknown) => {
    seen.push([String(chunk)]);
    return true;
  };
  let swallowed = 0;
  try {
    console.warn("outside-before");
    swallowed = await __runInPreflightContext(async () => {
      console.warn("inside-1");
      await new Promise((r) => setTimeout(r, 5)); // 跨非同步邊界仍在 context 內
      console.warn("inside-2");
    });
    console.warn("outside-after");
  } finally {
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
  }
  const text = seen.map((s) => s[0]).join("");
  assert.equal(swallowed, 2);
  assert.match(text, /outside-before/);
  assert.match(text, /outside-after/);
  assert.doesNotMatch(text, /inside-/);
});

test("console.warn：無效物件樣本經 runPreflight 不會把警告噴到 stderr", async () => {
  const { buildStructurePdf } = await import("./testSamples");
  const pdf = buildStructurePdf("badobjs", 2000); // 每個無效物件 pdf-lib 會 warn 2 行
  const chunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await runPreflight({ bytes: pdf, fileName: "bad.pdf" });
  } finally {
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
  }
  assert.ok(!chunks.join("").includes("Trying to parse invalid object"), chunks.join("").slice(0, 200));
});
