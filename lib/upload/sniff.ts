// 印刷檔與站圖的 magic bytes 檢查（MCP 從網址抓檔用）。純函式、零依賴。
//
// 為什麼需要：從網址抓回來的東西不一定是檔案本身——Google 雲端硬碟大檔會回「無法掃描病毒」確認頁、
// 沒公開的分享連結會回登入頁，都是 HTML，HTTP 狀態卻是 200。副檔名照檔名規則是 .pdf，但內容是 HTML，
// 建成工單就會推一個壞檔到 NAS。所以內容必須跟副檔名相符，而且 HTML 一律拒絕。

export type SniffResult = { ok: true; kind: string } | { ok: false; reason: "html" | "mismatch" | "empty" };

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  return sig.every((b, i) => bytes[offset + i] === b);
}

function ascii(bytes: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...bytes.slice(from, Math.min(to, bytes.length)));
}

/** 看起來是 HTML／XML 網頁（跳過 BOM 與空白後以 < 開頭，且前 2KB 有 html／doctype／head／body 標記）。 */
export function looksLikeHtml(bytes: Uint8Array): boolean {
  let i = 0;
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) i = 3;
  while (i < bytes.length && i < 512 && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  if (bytes[i] !== 0x3c) return false; // "<"
  const head = ascii(bytes, i, i + 2048).toLowerCase();
  return /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<meta[\s>]|<title[\s>]|<script[\s>]/.test(head);
}

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PS = [0x25, 0x21, 0x50, 0x53]; // %!PS
const JPEG = [0xff, 0xd8, 0xff];
const TIFF_LE = [0x49, 0x49, 0x2a, 0x00];
const TIFF_BE = [0x4d, 0x4d, 0x00, 0x2a];
const BIGTIFF_LE = [0x49, 0x49, 0x2b, 0x00];
const BIGTIFF_BE = [0x4d, 0x4d, 0x00, 0x2b];
const PSD = [0x38, 0x42, 0x50, 0x53]; // 8BPS
const RIFF = [0x52, 0x49, 0x46, 0x46];
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** PostScript／EPS 的 DOS 二進位標頭（Illustrator 舊檔有時是這個）。 */
const EPS_DOS = [0xc5, 0xd0, 0xd3, 0xc6];

/**
 * 內容是否符合印刷檔副檔名（EXT_ALLOW：tif、tiff、ai、psd、jpg、jpeg、pdf、cdr）。
 *   · pdf：%PDF-（容許前面最多 1KB 垃圾，PDF 規格允許）
 *   · ai：Illustrator 9 以後是 PDF 相容（%PDF-），更舊的是 PostScript（%!PS-Adobe 或 DOS EPS 標頭）
 *   · jpg／jpeg：FF D8 FF
 *   · tif／tiff：II*\0、MM\0*（含 BigTIFF）
 *   · psd：8BPS（含 PSB）
 *   · cdr：CorelDRAW 舊版 RIFF....CDR?；X4 以後是 ZIP（PK\3\4）
 */
export function sniffPrintFile(bytes: Uint8Array, ext: string): SniffResult {
  if (!bytes || bytes.length === 0) return { ok: false, reason: "empty" };
  if (looksLikeHtml(bytes)) return { ok: false, reason: "html" };
  const e = ext.toLowerCase();
  const pdfWithin1k = () => {
    if (startsWith(bytes, PDF)) return true;
    const head = ascii(bytes, 0, 1024);
    return head.includes("%PDF-");
  };
  switch (e) {
    case "pdf":
      return pdfWithin1k() ? { ok: true, kind: "pdf" } : { ok: false, reason: "mismatch" };
    case "ai":
      if (pdfWithin1k()) return { ok: true, kind: "ai-pdf" };
      if (startsWith(bytes, PS) || startsWith(bytes, EPS_DOS)) return { ok: true, kind: "ai-postscript" };
      return { ok: false, reason: "mismatch" };
    case "jpg":
    case "jpeg":
      return startsWith(bytes, JPEG) ? { ok: true, kind: "jpeg" } : { ok: false, reason: "mismatch" };
    case "tif":
    case "tiff":
      return [TIFF_LE, TIFF_BE, BIGTIFF_LE, BIGTIFF_BE].some((s) => startsWith(bytes, s))
        ? { ok: true, kind: "tiff" }
        : { ok: false, reason: "mismatch" };
    case "psd":
      return startsWith(bytes, PSD) ? { ok: true, kind: "psd" } : { ok: false, reason: "mismatch" };
    case "cdr":
      if (startsWith(bytes, RIFF) && ascii(bytes, 8, 11) === "CDR") return { ok: true, kind: "cdr-riff" };
      if (startsWith(bytes, ZIP)) return { ok: true, kind: "cdr-zip" };
      return { ok: false, reason: "mismatch" };
    default:
      return { ok: false, reason: "mismatch" };
  }
}

/** 站圖（site-media）只收 JPEG／PNG／WebP：從內容判斷 MIME（不信對方回的 Content-Type）。 */
export function sniffSiteImageMime(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  if (startsWith(bytes, JPEG)) return "image/jpeg";
  if (startsWith(bytes, PNG)) return "image/png";
  if (startsWith(bytes, RIFF) && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  return null;
}

export const SNIFF_REASON_MESSAGE: Record<"html" | "mismatch" | "empty", string> = {
  html:
    "下載到的是網頁（HTML），不是檔案本身。常見原因：雲端硬碟檔案沒有設成「知道連結的人都能查看」、" +
    "檔案太大出現病毒掃描確認頁、或貼的是預覽頁網址。請改用可直接下載的公開連結。",
  mismatch: "下載到的檔案內容跟副檔名不符（例如檔名是 .pdf，內容卻不是 PDF），已拒絕。請確認網址指向的就是這個檔案。",
  empty: "下載到的檔案是空的。",
};
