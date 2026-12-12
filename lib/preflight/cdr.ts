// CorelDRAW .cdr 預檢：只讀得出「哪一版存的」，字體外框與色彩沒有可靠的公開解析方式，一律提醒客人另存 PDF。
import type { PreflightIssue, PreflightKind } from "./types";
import { readZipEntries, readZipEntryHead, type ZipEntry } from "./zip";

/**
 * RIFF form type 'CDR?' 第 4 個字元 → CorelDRAW 內部版本號。
 * 公式出自 libcdr（LibreOffice 的 CorelDRAW 匯入器）src/lib/CDRDocument.cpp 的 getCDRVersion()：
 *   ' '(0x20) → 3；'1'..'9' → 1..9；'A' 以後 → c - 0x37（'A'=10、'B'=11 …）；其他 → 無法判斷。
 *   ZIP 版（X4+）的 RIFF 資料流在 content/riffData.cdr，找不到時改看 content/root.dat（同一支檔案的 isSupported()/parse()）。
 */
export function cdrVersionFromChar(ch: string): number | null {
  if (ch.length !== 1) return null;
  const c = ch.charCodeAt(0);
  if (c === 0x20) return 3;
  if (c >= 0x31 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x5a) return c - 0x37;
  return null;
}

/**
 * 內部版本號 → 市售名稱。來源：英文維基百科 CorelDRAW 條目的版本沿革表（2026-12 查閱）：
 *   13=X3、14=X4、15=X5、16=X6、17=X7、18=X8、19=2017、20=2018、21=2019、22=2020、23=2021、
 *   24=2022（24.0–24.2）與 2023（24.3）、25=2024、26=2025、27=2026。12 以前市售名就是版本號。
 */
const CDR_MARKETING: Record<number, string> = {
  13: "X3",
  14: "X4",
  15: "X5",
  16: "X6",
  17: "X7",
  18: "X8",
  19: "2017",
  20: "2018",
  21: "2019",
  22: "2020",
  23: "2021",
  24: "2022／2023",
  25: "2024",
  26: "2025",
  27: "2026",
};

/** 顯示用版本字串，例「X7（v17）」「9（v9）」；查不到對照的字元就顯示原字元（例「CDRZ」）。 */
export function cdrVersionLabel(ch: string): string {
  const v = cdrVersionFromChar(ch);
  if (v === null) return `CDR${ch}`;
  const name = CDR_MARKETING[v] ?? (v <= 12 ? String(v) : null);
  return name ? `${name}（v${v}）` : `v${v}（CDR${ch}）`;
}

/** bytes 若以 RIFF....CDR? 開頭，回傳那個版本字元。 */
export function riffCdrVersionChar(head: Uint8Array): string | null {
  if (head.length < 12) return null;
  const s = String.fromCharCode(...head.subarray(0, 12));
  if (!s.startsWith("RIFF") || s.slice(8, 11) !== "CDR") return null;
  return s[11];
}

const CDR_LIMIT_MSG: PreflightIssue = {
  level: "info",
  code: "CDR_LIMITED_CHECK",
  message: "CDR 無法自動檢查字體外框與色彩，若要嚴格檢查請客人另存 PDF",
};

export type CdrFinding = {
  kind: PreflightKind;
  parsed: boolean;
  app?: string;
  appVersion?: string;
  issues: PreflightIssue[];
};

function versionFinding(kind: PreflightKind, ch: string): CdrFinding {
  const label = cdrVersionLabel(ch);
  return {
    kind,
    parsed: true,
    app: "CorelDRAW",
    appVersion: label,
    issues: [{ level: "info", code: "CDR_VERSION", message: `以 CorelDRAW ${label}存檔` }, CDR_LIMIT_MSG],
  };
}

export function preflightCdrRiff(bytes: Uint8Array): CdrFinding {
  const ch = riffCdrVersionChar(bytes.subarray(0, 12));
  if (!ch) {
    return { kind: "cdr-riff", parsed: false, issues: [{ level: "info", code: "CDR_UNREADABLE", message: "讀不出 CDR 版本資訊，請美工開檔確認" }] };
  }
  return versionFinding("cdr-riff", ch);
}

export function preflightCdrZip(bytes: Uint8Array): CdrFinding {
  const entries = readZipEntries(bytes);
  if (!entries) {
    return { kind: "cdr-zip", parsed: false, issues: [{ level: "info", code: "CDR_UNREADABLE", message: "CDR 壓縮結構讀不出來（檔案可能損毀或格式不支援），請美工開檔確認" }] };
  }
  const lower = (e: ZipEntry) => e.name.toLowerCase();
  const ordered = [
    ...entries.filter((e) => lower(e) === "content/riffdata.cdr"),
    ...entries.filter((e) => lower(e) === "content/root.dat"),
    ...entries.filter((e) => lower(e).startsWith("content/") && lower(e) !== "content/riffdata.cdr" && lower(e) !== "content/root.dat"),
  ].slice(0, 50);
  for (const e of ordered) {
    const head = readZipEntryHead(bytes, e, 12);
    const ch = head ? riffCdrVersionChar(head) : null;
    if (ch) return versionFinding("cdr-zip", ch);
  }
  return {
    kind: "cdr-zip",
    parsed: false,
    issues: [{ level: "info", code: "CDR_UNREADABLE", message: "CDR 內找不到版本資訊（content/ 下沒有 RIFF 資料），請美工開檔確認" }],
  };
}
