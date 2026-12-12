// 極簡 ZIP 讀取器（CorelDRAW X4 以後的 .cdr 是 ZIP）：只讀 central directory、只支援 stored／deflate，
// 用 node:zlib，不加依賴。所有讀取都有上限，惡意檔（zip bomb、亂填偏移、海量 entry）只會讓函式回 null，不會拖垮行程。
import { constants as zc, inflateRawSync } from "node:zlib";

export type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
};

export const ZIP_MAX_ENTRIES = 2000;
const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** 讀 central directory。不是合法 ZIP、ZIP64、entry 超過上限、偏移越界 → null。 */
export function readZipEntries(bytes: Uint8Array, maxEntries = ZIP_MAX_ENTRIES): ZipEntry[] | null {
  if (bytes.length < 22) return null;
  const dv = view(bytes);
  let eocd = -1;
  const stop = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= stop; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const total = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null; // ZIP64：不支援
  if (total > maxEntries) return null;
  if (cdOffset + cdSize > bytes.length) return null;

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (let n = 0; n < total; n++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== CEN_SIG) return null;
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const uncompressedSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    if (p + 46 + nameLen > bytes.length) return null;
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, flags, compressedSize, uncompressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** entry 壓縮資料在檔案裡的位置；local header 壞掉／越界／加密 → null。 */
function compressedData(bytes: Uint8Array, e: ZipEntry): Uint8Array | null {
  if (e.flags & 0x1) return null; // 加密
  const dv = view(bytes);
  const off = e.localOffset;
  if (off + 30 > bytes.length || dv.getUint32(off, true) !== LOC_SIG) return null;
  const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
  const end = start + e.compressedSize;
  if (end > bytes.length) return null;
  return bytes.subarray(start, end);
}

/**
 * 只讀 entry 的前 n bytes（認檔頭用）。deflate 只餵前 4KB 壓縮資料、用 Z_SYNC_FLUSH 容忍截斷，
 * 輸出量因此有上限（且另設 maxOutputLength），不必解壓整個 entry。
 */
export function readZipEntryHead(bytes: Uint8Array, e: ZipEntry, n: number): Uint8Array | null {
  const data = compressedData(bytes, e);
  if (!data) return null;
  if (e.method === 0) return data.subarray(0, Math.min(n, data.length));
  if (e.method !== 8) return null;
  try {
    const out = inflateRawSync(data.subarray(0, Math.min(data.length, 4096)), {
      finishFlush: zc.Z_SYNC_FLUSH,
      maxOutputLength: 8 * 1024 * 1024,
    });
    return new Uint8Array(out.buffer, out.byteOffset, Math.min(n, out.length));
  } catch {
    return null;
  }
}

/** 解出整個 entry；宣告或實際解壓後超過 maxBytes（zip bomb）、格式壞掉 → null。 */
export function extractZipEntry(bytes: Uint8Array, e: ZipEntry, maxBytes: number): Uint8Array | null {
  if (e.uncompressedSize > maxBytes) return null;
  const data = compressedData(bytes, e);
  if (!data) return null;
  if (e.method === 0) return data.length <= maxBytes ? data : null;
  if (e.method !== 8) return null;
  try {
    const out = inflateRawSync(data, { maxOutputLength: maxBytes });
    return new Uint8Array(out.buffer, out.byteOffset, out.length);
  } catch {
    return null; // 含超過 maxOutputLength 的 RangeError
  }
}

function isPng(b: Uint8Array): boolean {
  return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}
function isJpeg(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

export const CDR_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 從 ZIP 版 CDR 取出內嵌預覽圖（給縮圖用）：
 *   必須像 CDR（有 content/ 底下的 entry），預覽優先 previews/thumbnail.png，其次 previews/ 同層任一 png／jpg；
 *   取出的 bytes 還要再過一次 PNG／JPEG magic bytes。任一條件不符 → null（縮圖維持 unsupported）。
 */
export function extractCdrZipPreview(bytes: Uint8Array): Uint8Array | null {
  if (!isZip(bytes)) return null;
  const entries = readZipEntries(bytes);
  if (!entries) return null;
  if (!entries.some((e) => e.name.toLowerCase().startsWith("content/"))) return null;
  const lower = (e: ZipEntry) => e.name.toLowerCase();
  const candidates = [
    ...entries.filter((e) => lower(e) === "previews/thumbnail.png"),
    ...entries.filter((e) => lower(e) !== "previews/thumbnail.png" && /^previews\/[^/]+\.(png|jpe?g)$/.test(lower(e))),
  ];
  for (const e of candidates.slice(0, 5)) {
    const img = extractZipEntry(bytes, e, CDR_PREVIEW_MAX_BYTES);
    if (img && (isPng(img) || isJpeg(img))) return img;
  }
  return null;
}
