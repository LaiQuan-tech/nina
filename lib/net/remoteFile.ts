import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";

/**
 * 從一個公開網址安全地抓檔（MCP 的 create_work_order_from_url、replace_site_image_from_url 用）。
 * 移植自快樂手 apps/web/lib/admin/remote-image.ts（0e3f990），改成可注入（測試用）並泛化成「檔案」。
 *
 * ── SSRF ──────────────────────────────────────────────────────────────────
 * 網址是 AI 給的（可能被客人訊息、網頁內容注入），所以：
 *   · 只收 https、預設 443、不帶帳密；主機名本身是 localhost／.local／.internal／內網 IP 直接擋
 *   · 主機名解析出來的**每一個**位址都必須是公開位址（擋 127.0.0.1／10.x／172.16/12／192.168／
 *     100.64/10 CGNAT／169.254.169.254 雲端 metadata，以及 IPv6 loopback／ULA／link-local、
 *     IPv4-mapped／NAT64／6to4 這些把 IPv4 包在 IPv6 裡的寫法）
 *   · **連線釘在驗過的那個 IP 上**（擋 DNS rebinding：驗的時候是公開 IP、連的時候變 127.0.0.1）
 *   · redirect 自己跟、每一跳重新檢查網址形狀、重新解析、重新檢查，最多 3 跳
 *   · 邊讀邊數，超過上限立刻斷線（不信 Content-Length）；整體逾時
 *   · 回應內容不信 Content-Type，交給呼叫端做 magic bytes 檢查
 */

export class RemoteFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteFetchError";
  }
}

export const REMOTE_TIMEOUT_MS = 15_000;
export const MAX_REDIRECTS = 3;

/* ------------------------------------------------------------ 位址判斷 */

function isPrivateV4(p: number[]): boolean {
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / 雲端 metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) return true;
  if (a === 192 && b === 88 && p[2] === 99) return true; // 6to4 relay anycast（已廢止）
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && p[2] === 100) return true;
  if (a === 203 && b === 0 && p[2] === 113) return true;
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** IPv6 → 16 個 byte。支援 `::` 縮寫與結尾的點分 IPv4（`::ffff:127.0.0.1`），去掉 zone id。格式不對回 null。 */
export function parseIPv6(address: string): number[] | null {
  let s = address.toLowerCase().replace(/^\[|\]$/g, "");
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  let tail: number[] = [];
  const v4 = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const q = v4[2].split(".").map(Number);
    if (q.some((n) => !Number.isInteger(n) || n > 255)) return null;
    tail = [(q[0] << 8) | q[1], (q[2] << 8) | q[3]];
    s = v4[1].endsWith("::") ? v4[1] : v4[1].slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toHextets = (part: string) =>
    part === "" ? [] : part.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = toHextets(halves[0]);
  const rest = halves.length === 2 ? toHextets(halves[1]) : [];
  const total = head.length + rest.length + tail.length;
  let hextets: number[];
  if (halves.length === 2) {
    if (total > 7) return null;
    hextets = [...head, ...new Array(8 - total).fill(0), ...rest, ...tail];
  } else {
    if (total !== 8) return null;
    hextets = [...head, ...tail];
  }
  if (hextets.some((h) => Number.isNaN(h))) return null;
  const bytes: number[] = [];
  for (const h of hextets) bytes.push(h >> 8, h & 0xff);
  return bytes;
}

function isPrivateV6(b: number[]): boolean {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4At = (i: number) => isPrivateV4(b.slice(i, i + 4));
  if (zero(0, 12)) return true; // ::、::1、整個 ::/96（IPv4-compatible，已廢止）
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4At(12); // ::ffff:0:0/96 IPv4-mapped
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return v4At(12); // IPv4-translated
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zero(4, 12)) return v4At(12); // 64:ff9b::/96 NAT64
    return true; // 64:ff9b:1::/48 local-use NAT64
  }
  if (b[0] === 0x20 && b[1] === 0x02) return v4At(2); // 2002::/16 6to4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // Teredo
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 文件用
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return true; // 100::/64 discard
  if ((b[0] & 0xfe) === 0xfc) return true; // ULA fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // site-local fec0::/10
  if (b[0] === 0xff) return true; // multicast
  return false;
}

/** 這個位址是不是內網／本機／保留位址。不是合法 IP 一律當成不可連。 */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return isPrivateV4(address.split(".").map(Number));
  if (kind === 6) {
    const b = parseIPv6(address);
    if (!b) return true;
    return isPrivateV6(b);
  }
  return true;
}

/** 主機名本身就明顯是內部的（不必解析 DNS 就能擋）。 */
export function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return true;
  if (h === "metadata" || h === "metadata.google.internal") return true;
  if (isIP(h)) return isPrivateAddress(h);
  // 純數字／十六進位的「主機名」（http://2130706433、0x7f.1）：WHATWG URL 會正規化成 IP，這裡再保險一次
  if (/^[0-9.]+$/.test(h) || /^0x[0-9a-f.]+$/i.test(h)) return true;
  return false;
}

export function assertUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteFetchError("網址格式不正確");
  }
  if (url.protocol !== "https:") throw new RemoteFetchError("只接受 https:// 開頭的網址");
  if (url.username || url.password) throw new RemoteFetchError("網址不可以帶帳號密碼");
  if (url.port && url.port !== "443") throw new RemoteFetchError("只接受預設的 443 連接埠");
  if (isBlockedHostname(url.hostname)) throw new RemoteFetchError("不接受內網或本機位址");
  return url;
}

/* ------------------------------------------------------------ 分享連結 → 下載網址 */

/**
 * 把常見的「分享頁」網址換成直接下載網址（業主手機上最可能貼的就是這兩種）。
 * 只改寫網址形狀，主機仍是 Google／Dropbox；SSRF 檢查照樣每一跳做。
 *   · Google 雲端硬碟：/file/d/<id>/view、/open?id=<id>、/uc?id=<id> → https://drive.google.com/uc?export=download&id=<id>
 *   · Dropbox：/s/…、/scl/fi/… 的 dl=0（或沒帶 dl）→ dl=1（保留 rlkey 等其他參數）
 */
export function directDownloadUrl(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const host = u.hostname.toLowerCase();
  if (host === "drive.google.com") {
    const m = /^\/file\/d\/([A-Za-z0-9_-]{10,})(?:\/|$)/.exec(u.pathname);
    const id = m?.[1] ?? (u.pathname === "/open" || u.pathname === "/uc" ? u.searchParams.get("id") : null);
    if (id && /^[A-Za-z0-9_-]{10,}$/.test(id)) return `https://drive.google.com/uc?export=download&id=${id}`;
    return u.href;
  }
  if (host === "www.dropbox.com" || host === "dropbox.com") {
    if (/^\/(s|scl\/fi|sh)\//.test(u.pathname)) {
      u.searchParams.delete("raw");
      u.searchParams.set("dl", "1");
    }
    return u.href;
  }
  return u.href;
}

/* ------------------------------------------------------------ 解析 */

export type Resolved = { address: string; family: number };
export type Resolver = (host: string) => Promise<Resolved[]>;

const DNS_TIMEOUT_MS = 5_000;

const defaultResolver: Resolver = (host) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("dns timeout")), DNS_TIMEOUT_MS);
    lookup(host, { all: true, verbatim: true }).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });

/** 解析主機名並驗證**每一個**位址都是公開位址，回第一個（之後連線就釘在它上面）。 */
export async function resolvePublic(hostname: string, resolver: Resolver = defaultResolver): Promise<Resolved> {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new RemoteFetchError("不接受內網或本機位址");
    return { address: host, family: isIP(host) };
  }
  let addresses: Resolved[];
  try {
    addresses = await resolver(host);
  } catch {
    throw new RemoteFetchError(`查不到主機 ${hostname}`);
  }
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new RemoteFetchError("不接受內網或本機位址");
  }
  return addresses[0];
}

/* ---------------------------------------------------------------- 抓取 */

export type Hop = { status: number; location: string | null; body: Uint8Array | null; contentType: string | null };

export function tooLargeError(maxBytes: number) {
  return new RemoteFetchError(`檔案超過上限 ${Math.round((maxBytes / 1024 / 1024) * 10) / 10} MB，已中止下載。`);
}

type RequestFn = (url: URL, options: RequestOptions, cb: (res: IncomingMessage) => void) => ClientRequest;

/**
 * 一跳 GET，連線**釘在已驗證的那個位址上**：`lookup` 選項讓 socket 用我們驗過的 IP，
 * 而不是再解析一次 DNS（那一次可能被 rebinding 成 127.0.0.1）。TLS 的 SNI／憑證驗證仍然用原本的主機名。
 * requestFn 只給測試換成 http.request（本機 http server 驗「釘 IP」與「串流超量即斷」）。
 */
export function getPinned(
  url: URL,
  pinned: Resolved,
  maxBytes: number,
  signal: AbortSignal,
  requestFn: RequestFn = httpsRequest as unknown as RequestFn
): Promise<Hop> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = requestFn(
      url,
      {
        method: "GET",
        signal,
        // 不走連線池：池子以 host:port 重用 socket，會跳過下面「釘住 IP」的 lookup
        agent: false,
        headers: { accept: "*/*", "user-agent": "nina-print-intake/1.0 (+file fetch)" },
        lookup: ((_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
          if (opts && opts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
          else cb(null, pinned.address, pinned.family);
        }) as never,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = (res.headers["content-type"] as string | undefined) ?? null;
        if (status >= 300 && status < 400) {
          // 不讀內文（resume 會在背景把任意長的內文讀完、不受上限與逾時約束），直接斷線
          done(() => resolve({ status, location: (res.headers.location as string | undefined) ?? null, body: null, contentType }));
          res.destroy();
          return;
        }
        if (status < 200 || status >= 300) {
          done(() => resolve({ status, location: null, body: null, contentType }));
          res.destroy();
          return;
        }
        const declared = Number(res.headers["content-length"] ?? "0");
        if (Number.isFinite(declared) && declared > maxBytes) {
          done(() => reject(tooLargeError(maxBytes)));
          res.destroy();
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          if (settled) return;
          total += c.byteLength;
          if (total > maxBytes) {
            // 先定案再斷線：destroy 會同步觸發 aborted／error，晚一步就會被當成連線錯誤
            done(() => reject(tooLargeError(maxBytes)));
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => done(() => resolve({ status, location: null, body: new Uint8Array(Buffer.concat(chunks)), contentType })));
        res.on("error", (e) => done(() => reject(e)));
        res.on("aborted", () => done(() => reject(new Error("aborted"))));
      }
    );
    req.on("error", (e) => done(() => reject(e)));
    req.end();
  });
}

export type FetchedFile = { bytes: Buffer; finalUrl: string; contentType: string | null; redirects: number };

export type FetchOptions = {
  maxBytes: number;
  timeoutMs?: number;
  /** 測試注入 */
  resolver?: Resolver;
  /** 測試注入：取代一跳的實際連線 */
  get?: (url: URL, pinned: Resolved, maxBytes: number, signal: AbortSignal) => Promise<Hop>;
};

export async function fetchRemoteFile(raw: string, opts: FetchOptions): Promise<FetchedFile> {
  let url = assertUrlShape(raw);
  const timeoutMs = opts.timeoutMs ?? REMOTE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const get = opts.get ?? ((u, p, m, s) => getPinned(u, p, m, s));
  try {
    let hop: Hop | null = null;
    let redirects = 0;
    for (let i = 0; i <= MAX_REDIRECTS; i += 1) {
      const pinned = await resolvePublic(url.hostname, opts.resolver);
      hop = await get(url, pinned, opts.maxBytes, controller.signal);
      if (hop.status >= 300 && hop.status < 400) {
        if (!hop.location) throw new RemoteFetchError(`網址轉址了但沒有目的地（${hop.status}）`);
        url = assertUrlShape(new URL(hop.location, url).href);
        hop = null;
        redirects += 1;
        continue;
      }
      break;
    }
    if (!hop) throw new RemoteFetchError(`轉址太多次（超過 ${MAX_REDIRECTS} 次）`);
    if (!hop.body) {
      const hint = hop.status === 401 || hop.status === 403 ? "（檔案可能沒有設成「知道連結的人都能查看」）" : "";
      throw new RemoteFetchError(`下載失敗：對方回 ${hop.status}${hint}`);
    }
    if (hop.body.byteLength === 0) throw new RemoteFetchError("下載到的檔案是空的");
    return { bytes: Buffer.from(hop.body), finalUrl: url.href, contentType: hop.contentType, redirects };
  } catch (err) {
    if (err instanceof RemoteFetchError) throw err;
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new RemoteFetchError(`下載逾時（超過 ${Math.round(timeoutMs / 1000)} 秒）`);
    }
    // 不把原始錯誤（ECONNREFUSED x.x.x.x、TLS 細節）回給呼叫端：那等於多給一個探測內網的訊號。
    console.error("[remote-file] 下載失敗", err instanceof Error ? err.message : err);
    throw new RemoteFetchError("下載失敗：連不上對方伺服器，或對方的憑證不正確。請確認網址可以在瀏覽器直接打開。");
  } finally {
    clearTimeout(timer);
  }
}
