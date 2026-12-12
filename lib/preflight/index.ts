// 檔案預檢入口：輸入檔案 bytes＋檔名＋工單尺寸，輸出 PreflightResult（見 ./types）。
// 看 magic bytes 分流（副檔名只用來區分 .ai 與 .pdf）。絕不 throw：任何例外都收斂成 unsupported＋一條 info。
// ⚠️ 會載入 pdf-lib 與 node:zlib：只准在伺服器端（縮圖 job）用，頁面請 import ./types。
import { preflightCdrRiff, preflightCdrZip, type CdrFinding } from "./cdr";
import { preflightPdf, type PdfFinding } from "./pdf";
import {
  fileExtOf,
  statusFromIssues,
  type PreflightInput,
  type PreflightIssue,
  type PreflightKind,
  type PreflightResult,
} from "./types";
import { isZip } from "./zip";

export * from "./types";

/** 預檢接受的最大檔案（收檔上限 10MB，這裡留餘裕；超過不解析）。 */
export const PREFLIGHT_MAX_BYTES = 30 * 1024 * 1024;

function startsWithAscii(b: Uint8Array, s: string, offset = 0): boolean {
  if (b.length < offset + s.length) return false;
  for (let i = 0; i < s.length; i++) if (b[offset + i] !== s.charCodeAt(i)) return false;
  return true;
}

function headAscii(b: Uint8Array, from: number, to: number): string {
  return Buffer.from(b.buffer, b.byteOffset + from, Math.max(0, Math.min(to, b.length) - from)).toString("latin1");
}

function hasPdfHeader(b: Uint8Array): boolean {
  return startsWithAscii(b, "%PDF-") || headAscii(b, 0, 1024).includes("%PDF-");
}

const EPS_DOS = [0xc5, 0xd0, 0xd3, 0xc6];

/** PostScript（舊版 .ai）：抓 %%Creator 的版本；DOS EPS 二進位標頭要先跳到 PS 區段。 */
export function postscriptCreator(b: Uint8Array): string | null {
  let start = 0;
  if (EPS_DOS.every((x, i) => b[i] === x) && b.length >= 12) {
    start = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(4, true);
    if (start >= b.length) return null;
  }
  const text = headAscii(b, start, start + 8192);
  const m = /%%Creator:\s*([^\r\n]+)/.exec(text);
  return m ? m[1].trim().slice(0, 120) : null;
}

function isPostScript(b: Uint8Array): boolean {
  return startsWithAscii(b, "%!") || EPS_DOS.every((x, i) => b[i] === x);
}

function unsupported(kind: PreflightKind, issues: PreflightIssue[], checkedAt: string): PreflightResult {
  return { v: 1, status: "unsupported", kind, issues, checkedAt };
}

async function inner(input: PreflightInput, checkedAt: string): Promise<PreflightResult> {
  const { bytes } = input;
  const ext = fileExtOf(input.fileName);
  if (!bytes || bytes.length === 0) {
    return unsupported("unknown", [{ level: "info", code: "EMPTY_FILE", message: "檔案是空的，無法檢查" }], checkedAt);
  }
  if (bytes.length > PREFLIGHT_MAX_BYTES) {
    return unsupported("unknown", [{ level: "info", code: "FILE_TOO_LARGE", message: "檔案超過預檢大小上限，未自動檢查" }], checkedAt);
  }

  if (hasPdfHeader(bytes)) {
    const kind: PreflightKind = ext === "ai" ? "ai-pdf" : "pdf";
    let f: PdfFinding;
    try {
      f = await preflightPdf(bytes, input.orderSize, { isAiExt: ext === "ai" });
    } catch (err) {
      console.error("[preflight] pdf analysis failed:", err);
      f = {
        parsed: false,
        issues: [{ level: "info", code: "PDF_PARSE_FAILED", message: "PDF 結構讀不出來（檔案可能損毀），未自動檢查，請美工開檔確認" }],
      };
    }
    if (!f.parsed) return unsupported(kind, f.issues, checkedAt);
    return {
      v: 1,
      status: statusFromIssues(f.issues),
      kind,
      app: f.app,
      appVersion: f.appVersion,
      pages: f.pages,
      trimMm: f.trimMm,
      mediaMm: f.mediaMm,
      bleedMm: f.bleedMm,
      colorSpaces: f.colorSpaces,
      spotColors: f.spotColors,
      fontsNotEmbedded: f.fontsNotEmbedded,
      issues: f.issues,
      checkedAt,
    };
  }

  if (isPostScript(bytes)) {
    const kind: PreflightKind = ext === "ai" ? "ai-ps" : "ps";
    const creator = postscriptCreator(bytes);
    const isAi = creator ? /illustrator/i.test(creator) : ext === "ai";
    const ver = creator ? /([0-9]+(?:\.[0-9]+)*)/.exec(creator) : null;
    const issues: PreflightIssue[] = [
      {
        level: "error",
        code: "AI_NOT_PDF_COMPATIBLE",
        message:
          kind === "ai-ps"
            ? "此 AI 不是 PDF 相容格式，請客人存檔時勾選『建立 PDF 相容檔案』或另存 PDF"
            : "此檔是 PostScript／EPS，不是 PDF，請客人另存 PDF",
      },
    ];
    return {
      v: 1,
      status: statusFromIssues(issues),
      kind,
      app: creator ? (isAi ? "Adobe Illustrator" : creator) : undefined,
      appVersion: isAi && ver ? ver[1] : undefined,
      issues,
      checkedAt,
    };
  }

  let cdr: CdrFinding | null = null;
  if (startsWithAscii(bytes, "RIFF") && headAscii(bytes, 8, 11) === "CDR") cdr = preflightCdrRiff(bytes);
  else if (isZip(bytes) && ext === "cdr") cdr = preflightCdrZip(bytes);
  if (cdr) {
    if (!cdr.parsed) return unsupported(cdr.kind, cdr.issues, checkedAt);
    return {
      v: 1,
      status: statusFromIssues(cdr.issues),
      kind: cdr.kind,
      app: cdr.app,
      appVersion: cdr.appVersion,
      issues: cdr.issues,
      checkedAt,
    };
  }

  return unsupported(
    "unknown",
    [{ level: "info", code: "UNKNOWN_FORMAT", message: "認不出檔案格式（內容不是 PDF／AI／CDR），未自動檢查" }],
    checkedAt
  );
}

/** 結果大小上限（防惡意檔把 jsonb 灌大）：issue 最多 30 條、每條訊息最多 300 字，陣列最多 30 項、名稱最多 80 字。 */
export const RESULT_LIMITS = { issues: 30, messageChars: 300, listItems: 30, nameChars: 80, appChars: 120, versionChars: 60 };

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const clipList = (a: string[] | undefined) =>
  a === undefined ? undefined : a.slice(0, RESULT_LIMITS.listItems).map((x) => clip(String(x), RESULT_LIMITS.nameChars));

export function clampResult(r: PreflightResult): PreflightResult {
  const rank = { error: 0, warn: 1, info: 2 } as const;
  // 要截斷時先把 error／warn 排前面（穩定排序），確保被截掉的只會是較不重要的
  const ordered = r.issues.length > RESULT_LIMITS.issues ? [...r.issues].sort((a, b) => rank[a.level] - rank[b.level]) : r.issues;
  const issues = ordered.slice(0, RESULT_LIMITS.issues).map((i) => ({ ...i, code: clip(i.code, 40), message: clip(i.message, RESULT_LIMITS.messageChars) }));
  if (r.issues.length > RESULT_LIMITS.issues) {
    issues[issues.length - 1] = { level: "info", code: "ISSUES_TRUNCATED", message: `問題太多，只列出前 ${RESULT_LIMITS.issues - 1} 條（共 ${r.issues.length} 條）` };
  }
  return {
    ...r,
    app: r.app === undefined ? undefined : clip(r.app, RESULT_LIMITS.appChars),
    appVersion: r.appVersion === undefined ? undefined : clip(r.appVersion, RESULT_LIMITS.versionChars),
    colorSpaces: clipList(r.colorSpaces),
    spotColors: clipList(r.spotColors),
    fontsNotEmbedded: clipList(r.fontsNotEmbedded),
    issues,
  };
}

/** 跑一次預檢。絕不 throw。 */
export async function runPreflight(input: PreflightInput): Promise<PreflightResult> {
  let checkedAt: string;
  try {
    checkedAt = (input.now ? input.now() : new Date()).toISOString();
  } catch {
    checkedAt = new Date().toISOString();
  }
  try {
    return clampResult(await inner(input, checkedAt));
  } catch (err) {
    console.error("[preflight] unexpected failure:", err);
    return unsupported("unknown", [{ level: "info", code: "PREFLIGHT_FAILED", message: "自動檢查時發生錯誤，請美工開檔確認" }], checkedAt);
  }
}
