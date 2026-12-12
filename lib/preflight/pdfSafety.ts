// 【第一層】交給 pdf-lib 載入之前的詞法安全閘（第二層、真正的硬上限在 ./pdfLibGuard.ts：詞法猜測永遠追不完
// pdf-lib 的容錯解析，這層只負責便宜地先擋掉明顯的炸彈）：pdf-lib 載入時會自動解開物件串流（/Type /ObjStm）與 XRef 串流，
// 它的解碼器（Flate、LZW、ASCIIHex、ASCII85、RunLength 可任意串接）沒有輸出上限——一個 10MB 的檔就能讓它
// 解出數 GB，OOM 直接殺掉行程（縮圖 job 的 try／逾時都攔不到，每次重試都再 OOM 一次）。
//
// 做法（保守：無法確定就拒絕）：
//   1. 用一個跟 pdf-lib 同規則的詞法掃描器走過整份檔：字串 ( ) 與 < > 、註解 %、名稱（解 #xx 跳脫）、
//      巢狀 << >> 與 [ ]；任何「字典後面接 stream 關鍵字」都當串流，資料區照 pdf-lib 的規則跳過
//      （直接寫的 /Length 對得上 endstream 就用它，否則照 pdf-lib 的 fallback 數 stream／endstream 巢狀）。
//   2. 串流字典的 /Type 若是 ObjStm／XRef（＝pdf-lib 會在載入時解開）：
//        · /Type 是間接參照 → 拒絕（pdf-lib 用 lookup，可能解析到 ObjStm）
//        · /Filter 只能沒有，或「單一 /FlateDecode」（名稱，或只有一個元素的陣列）；其他一律拒絕
//        · /DecodeParms 只能沒有、null，或直接寫的字典（陣列內單一字典亦可），只含 Predictor／Columns／Colors／
//          BitsPerComponent 數字
//        · 用有上限的 zlib 從資料開頭一路解到檔尾試解（pdf-lib 的結尾判斷可能跟我不同，取最大可能範圍）；
//          zlib 判定資料不合法也拒絕（pdf-lib 的解碼器較寬鬆，無法保證它不會繼續解）
//   3. 交叉檢查：檔案裡（原始 bytes 逐字掃）每一個解完 #xx 等於 ObjStm／XRef 的名稱，都必須是上面驗證通過
//      的串流 /Type 值。藏在字串、被跳過的資料區、或任何掃描器跟 pdf-lib 可能看法不同的地方 → 數量對不上 → 拒絕。
//   4. 巢狀深度、驗證的串流數、解壓單支／總量超過上限 → 拒絕。
// 其他串流（頁面內容、影像…）pdf-lib 載入時不解；預檢自己解的只有無濾鏡／單一 Flate，而且有上限（pdf.ts decodeStream）。
import { constants as zc, inflateSync } from "node:zlib";

export const PDF_SAFETY_LIMITS = {
  /** ObjStm／XRef 串流單支解壓上限（與 pdfLibGuard 預檢期間的上限一致）。 */
  autoStreamMaxBytes: 8 * 1024 * 1024,
  /** ObjStm／XRef 串流解壓總量上限。 */
  autoStreamTotalBytes: 8 * 1024 * 1024,
  /** ObjStm／XRef 串流最多幾支。 */
  autoStreamMaxCount: 5000,
  /** 巢狀 << >> ／ [ ] 最大深度。 */
  maxDepth: 100,
};

/** PDF 名稱的 #xx 跳脫（/Obj#53tm = /ObjStm）。pdf-lib 解析名稱時會解開，比對前必須先解。 */
export function decodePdfNameEscapes(text: string): string {
  return text.replace(/#([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

class Unsafe extends Error {}

type Val =
  | { t: "name"; v: string }
  | { t: "num"; v: number }
  | { t: "ref" }
  | { t: "arr"; items: Val[] }
  | { t: "dict"; map: Map<string, Val> }
  | { t: "str" }
  | { t: "kw"; v: string }
  | { t: "none" };

const AUTO_TYPES = new Set(["ObjStm", "XRef"]);
const ALLOWED_PARMS = new Set(["Predictor", "Columns", "Colors", "BitsPerComponent"]);

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
}
function isDelim(c: number): boolean {
  // ( ) < > [ ] { } / %
  return c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
}

/**
 * 有上限的試解：false＝解開會超過 maxBytes，或資料本身不是合法的 zlib 串流。
 * 後者也拒絕：pdf-lib 的 Flate 解碼器比 zlib 寬鬆（例如不檢查某些非法距離碼），zlib 在某處報錯時
 * 無法保證 pdf-lib 不會繼續解出大量資料。截斷（資料不夠）與串流結束後的尾巴則不算錯。
 */
function inflateWithinLimit(data: Uint8Array, maxBytes: number): { ok: boolean; size: number } {
  try {
    return { ok: true, size: inflateSync(data, { finishFlush: zc.Z_SYNC_FLUSH, maxOutputLength: maxBytes }).length };
  } catch {
    return { ok: false, size: 0 };
  }
}

function isFlateName(v: Val | undefined): boolean {
  return !!v && v.t === "name" && v.v === "FlateDecode";
}

function parmsOk(v: Val | undefined): boolean {
  if (v === undefined) return true;
  if (v.t === "kw" && v.v === "null") return true;
  if (v.t === "arr") return v.items.length === 1 && parmsOk(v.items[0]) && v.items[0].t !== "arr";
  if (v.t !== "dict") return false;
  for (const [k, val] of v.map) if (!ALLOWED_PARMS.has(k) || val.t !== "num") return false;
  return true;
}

/** 回 true＝可以安全交給 pdf-lib 載入。 */
export function pdfSafeToLoad(bytes: Uint8Array): boolean {
  try {
    return scan(bytes);
  } catch {
    return false; // Unsafe 或任何意外 → 保守拒絕
  }
}

function scan(b: Uint8Array): boolean {
  const n = b.length;
  let i = 0;
  let validated = 0;
  let lexHits = 0;
  let autoCount = 0;
  let inflatedTotal = 0;

  const match = (pos: number, kw: string): boolean => {
    if (pos + kw.length > n) return false;
    for (let k = 0; k < kw.length; k++) if (b[pos + k] !== kw.charCodeAt(k)) return false;
    return true;
  };

  const skipWsC = () => {
    for (;;) {
      while (i < n && isWs(b[i])) i++;
      if (i < n && b[i] === 0x25) {
        while (i < n && b[i] !== 0x0a && b[i] !== 0x0d) i++;
        continue;
      }
      return;
    }
  };

  const readName = (): string => {
    i++; // '/'
    const s = i;
    while (i < n && !isWs(b[i]) && !isDelim(b[i])) i++;
    const v = decodePdfNameEscapes(Buffer.from(b.buffer, b.byteOffset + s, i - s).toString("latin1"));
    if (AUTO_TYPES.has(v)) lexHits++;
    return v;
  };

  const skipLiteral = () => {
    i++; // '('
    let depth = 1;
    while (i < n && depth > 0) {
      const c = b[i];
      if (c === 0x5c) i += 2; // 反斜線跳脫
      else {
        if (c === 0x28) depth++;
        else if (c === 0x29) depth--;
        i++;
      }
    }
  };

  const skipHex = () => {
    i++; // '<'
    while (i < n && b[i] !== 0x3e) i++;
    i++;
  };

  const readRegular = (): string => {
    const s = i;
    while (i < n && !isWs(b[i]) && !isDelim(b[i])) i++;
    if (i === s) i++; // 保證前進
    return Buffer.from(b.buffer, b.byteOffset + s, i - s).toString("latin1");
  };

  const handleStream = (map: Map<string, Val>) => {
    // 呼叫時 i 指在 "stream" 開頭
    i += 6;
    if (b[i] === 0x0d && b[i + 1] === 0x0a) i += 2;
    else if (b[i] === 0x0d || b[i] === 0x0a) i++;
    const start = i;

    const type = map.get("Type");
    if (type && type.t === "ref") throw new Unsafe("indirect /Type on stream");
    if (type && type.t === "name" && AUTO_TYPES.has(type.v)) {
      if (++autoCount > PDF_SAFETY_LIMITS.autoStreamMaxCount) throw new Unsafe("too many object streams");
      const filter = map.get("Filter");
      const flate = isFlateName(filter) || (filter?.t === "arr" && filter.items.length === 1 && isFlateName(filter.items[0]));
      if (filter !== undefined && !flate) throw new Unsafe("non-flate filter on auto-decoded stream");
      if (!parmsOk(map.get("DecodeParms"))) throw new Unsafe("unexpected DecodeParms");
      if (flate) {
        const r = inflateWithinLimit(b.subarray(start), PDF_SAFETY_LIMITS.autoStreamMaxBytes);
        if (!r.ok) throw new Unsafe("object stream too large");
        inflatedTotal += r.size;
        if (inflatedTotal > PDF_SAFETY_LIMITS.autoStreamTotalBytes) throw new Unsafe("object streams too large in total");
      }
      validated++;
    }

    // 跳過資料區：照 pdf-lib parseDictOrStream 的規則
    const len = map.get("Length");
    if (len && len.t === "num" && Number.isInteger(len.v) && len.v >= 0 && start + len.v <= n) {
      i = start + len.v;
      skipWsC();
      if (match(i, "endstream")) {
        i += 9;
        return;
      }
    }
    // fallback：數 stream／endstream 巢狀（pdf-lib findEndOfStreamFallback）
    let pos = start;
    let nest = 1;
    while (pos < n) {
      if (match(pos, "stream")) {
        nest++;
        pos += 6;
      } else if (match(pos, "\r\nendstream")) {
        nest--;
        pos += 11;
      } else if (match(pos, "\rendstream") || match(pos, "\nendstream")) {
        nest--;
        pos += 10;
      } else if (match(pos, "endstream")) {
        nest--;
        pos += 9;
      } else pos++;
      if (nest === 0) break;
    }
    i = pos;
  };

  const parseValue = (depth: number): Val => {
    if (depth > PDF_SAFETY_LIMITS.maxDepth) throw new Unsafe("nesting too deep");
    skipWsC();
    if (i >= n) return { t: "none" };
    const c = b[i];
    if (c === 0x3c && b[i + 1] === 0x3c) {
      i += 2;
      const map = new Map<string, Val>();
      for (;;) {
        skipWsC();
        if (i >= n) break;
        if (b[i] === 0x3e && b[i + 1] === 0x3e) {
          i += 2;
          break;
        }
        if (b[i] === 0x2f) {
          const key = readName();
          map.set(key, parseValue(depth + 1));
        } else {
          const before = i;
          parseValue(depth + 1); // 不合法的鍵：吃掉一個值繼續
          if (i === before) i++;
        }
      }
      const after = i;
      skipWsC();
      if (match(i, "stream")) handleStream(map);
      else i = after;
      return { t: "dict", map };
    }
    if (c === 0x5b) {
      i++;
      const items: Val[] = [];
      for (;;) {
        skipWsC();
        if (i >= n) break;
        if (b[i] === 0x5d) {
          i++;
          break;
        }
        const before = i;
        const v = parseValue(depth + 1);
        // 只保留前 8 個元素（判斷 /Filter、/DecodeParms 夠用），避免巨大陣列在掃描器裡也吃記憶體；
        // 超過的陣列標成 9 個以上，Filter／DecodeParms 的檢查自然不會通過（保守）
        if (items.length < 9) items.push(v);
        if (i === before) i++;
      }
      return { t: "arr", items };
    }
    if (c === 0x28) {
      skipLiteral();
      return { t: "str" };
    }
    if (c === 0x3c) {
      skipHex();
      return { t: "str" };
    }
    if (c === 0x2f) return { t: "name", v: readName() };
    if (isDelim(c)) {
      i++; // 落單的 ) > ] { }
      return { t: "none" };
    }
    const tok = readRegular();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
      // 可能是間接參照 "N G R"
      if (/^\d+$/.test(tok)) {
        const save = i;
        skipWsC();
        const s2 = i;
        while (i < n && b[i] >= 0x30 && b[i] <= 0x39) i++;
        if (i > s2) {
          skipWsC();
          if (b[i] === 0x52 && (i + 1 >= n || isWs(b[i + 1]) || isDelim(b[i + 1]))) {
            i++;
            return { t: "ref" };
          }
        }
        i = save;
      }
      return { t: "num", v: Number(tok) };
    }
    return { t: "kw", v: tok };
  };

  while (i < n) {
    const before = i;
    parseValue(0);
    if (i === before) i++;
  }

  // 交叉檢查：原始 bytes 裡每個（解完 #xx 後）等於 ObjStm／XRef 的名稱，都必須是驗證過的串流 /Type
  const raw = Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1");
  let rawHits = 0;
  const re = /\/([^\x00\t\n\f\r ()<>[\]{}/%]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    if (m[1].length > 0 && m[1].length <= 64 && AUTO_TYPES.has(decodePdfNameEscapes(m[1]))) rawHits++;
  }
  return rawHits === validated && lexHits === validated;
}
