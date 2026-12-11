import { Readable } from "node:stream";
import iconv from "iconv-lite";
import { downloadPrintFile } from "@/lib/storage";
import { createAdminSupabase } from "@/lib/supabase";

// 印刷檔自動推上美強光 Synology NAS 的 FTP（網站收稿資料夾）。
// 見 supabase/work_order_ftp_schema.sql：收檔存進 Supabase Storage 後標 ftp_status='pending'。
//
// ── 狀態機（2026-12-11 收斂成一份：attemptFtpPush）─────────────────────────────
// 以前「收檔背景推」「每日 Cron」「後台重推」三處各寫一份、規則不同（後台重推失敗直接 failed、tries=1，
// Cron 只撿 pending → 之後再也不會自動重試）。現在四個入口（含 MCP 的 retry_ftp_push）都走 attemptFtpPush：
//   · 任何一次失敗：tries+1；未達 MAX_FTP_TRIES 維持 'pending'（Cron 會再撿），達上限才 'failed'。
//   · 成功：'ok'＋ftp_path＋pushed_at，tries 歸 0（tries＝「連續失敗次數」）。
//   · 人工／MCP 重推（resetTries）：先把 tries 歸 0、標回 'pending' 再推一次；這次失敗就是 tries=1、仍 pending。
//   · demo 工單一律不推（skipped，不寫任何東西）。

/** 連續失敗幾次後停在 'failed'（不再由 Cron 自動重試，改人工／MCP 重推）。 */
export const MAX_FTP_TRIES = 5;

const DEFAULT_PORT = 21;
const DEFAULT_BASE_DIR = "網站收稿";
const CONNECT_TIMEOUT_MS = 20000;
const UNCATEGORIZED_DIR = "_未分類";

// NAS 資料夾/檔名要避開的字元：Windows/SMB 不合法字元 \ / : * ? " < > | 加控制字元。
// Synology 同一顆 volume 通常也開 SMB 分享給人工歸檔用，資料夾名稱最好兩邊都合法。
const ILLEGAL_NAME_CHARS_RE = /[\\/:*?"<>|\x00-\x1f]/g;

export type FtpPushableOrder = {
  storage_path: string;
  file_name: string;
  customer_name: string | null;
};

export type FtpPushResult = { ok: true; remotePath: string };

type FtpConfig = {
  host: string;
  port: number;
  user: string;
  password: string;
  baseDir: string;
  secure: boolean;
};

/**
 * 讀 FTP 連線設定。缺 FTP_HOST / FTP_USER / FTP_PASS 視為「這個環境沒接 FTP」，
 * 明確 throw 一個好認的訊息——不能吞掉讓呼叫端誤以為「推了但剛好沒東西可推」，
 * 那樣客人上傳的檔會安靜地卡在 pending 永遠推不上去卻沒有任何錯誤線索。
 */
function loadFtpConfig(): FtpConfig {
  const host = process.env.FTP_HOST?.trim();
  const user = process.env.FTP_USER?.trim();
  const password = process.env.FTP_PASS;
  if (!host || !user || !password) {
    throw new Error("FTP 未設定：缺少 FTP_HOST / FTP_USER / FTP_PASS 環境變數");
  }
  const portRaw = Number(process.env.FTP_PORT);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : DEFAULT_PORT;
  const baseDir = process.env.FTP_BASE_DIR?.trim() || DEFAULT_BASE_DIR;
  const secure = process.env.FTP_SECURE === "true";
  return { host, port, user, password, baseDir, secure };
}

/**
 * 把字串轉成「用 latin1 字串包住的 Big5 bytes」。
 *
 * basic-ftp 的控制連線送指令時是 `socket.write(command, client.ftp.encoding)`——只吃 Node
 * 內建的 Buffer 編碼名稱，Node 沒有內建的 "big5"。做法：先用 iconv-lite 把字串正確編碼成
 * Big5 的原始 bytes（Buffer），再用 'latin1' 把這個 Buffer「逐 byte 讀回字串」——latin1 是
 * 1 byte ↔ 1 code point、不做任何轉換的編碼，所以這個字串的每個字元剛好對應原本一個 Big5
 * byte。呼叫端只要把 `client.ftp.encoding` 設成 'latin1'，basic-ftp 送出這個字串時就會逐
 * byte 還原成一模一樣的 Big5 bytes，NAS 收到的路徑／檔名因此不會變亂碼。
 *
 * ASCII 字元（0x00–0x7F）在 Big5 裡就是原本的單一 byte，跟中文字混在同一個字串裡轉碼、
 * 之後再用 "/" 組路徑一樣安全——Big5 雙位元組字元的第二 byte 範圍是 0x40–0x7E／
 * 0xA1–0xFE，"/" 是 0x2F，不落在這個範圍內，所以不會被誤判成某個中文字的一部分。
 *
 * 已用 Python 內建的 'big5' codec（跟 iconv-lite 完全獨立的另一套實作）交叉驗證過，
 * 結果一致（見 lib/ftp/push.test.ts）：
 *   "網站收稿" → Big5 bytes hex baf4afb8a6acbd5a
 *   "百陽廣告" → Big5 bytes hex a6cab6a7bc73a769
 */
export function toBig5Latin1(input: string): string {
  return iconv.encode(String(input ?? ""), "big5").toString("latin1");
}

/**
 * 客戶資料夾名稱淨化：換掉 Windows/SMB 不合法字元與控制字元，比照 lib/storage.ts
 * safeFileName() 的風格——換底線而非整段砍掉，不同輸入才不會撞出同一個資料夾名。
 * 清完是空字串（customer_name 是 null／空白，或整段都是不合法字元）一律歸檔到
 * "_未分類"，檔案才不會憑空消失在算不出來的路徑，方便人工事後歸檔。
 */
export function sanitizeCustomerDirName(name: string | null | undefined): string {
  const cleaned = String(name ?? "")
    .replace(ILLEGAL_NAME_CHARS_RE, "_")
    .trim();
  return cleaned || UNCATEGORIZED_DIR;
}

function buildRemotePaths(config: Pick<FtpConfig, "baseDir">, order: FtpPushableOrder): { dir: string; filePath: string } {
  const customerDir = sanitizeCustomerDirName(order.customer_name);
  const dir = `/${config.baseDir}/${customerDir}`.replace(/\/{2,}/g, "/");
  return { dir, filePath: `${dir}/${order.file_name}` };
}

/**
 * 預覽用：這張單推上 NAS 會寫到哪個路徑（不連線、不讀 secret）。
 * configured=false 代表這個環境沒設 FTP 連線資訊，真的推會失敗（MCP 預覽要講清楚）。
 */
export function previewFtpRemotePath(order: FtpPushableOrder): { configured: boolean; filePath: string } {
  const configured = Boolean(process.env.FTP_HOST?.trim() && process.env.FTP_USER?.trim() && process.env.FTP_PASS);
  const baseDir = process.env.FTP_BASE_DIR?.trim() || DEFAULT_BASE_DIR;
  return { configured, filePath: buildRemotePaths({ baseDir }, order).filePath };
}

/**
 * 推一張工單的印刷檔到美強光 Synology NAS 的 FTP。
 *
 * 流程：讀連線設定（缺就 throw）→ 從 Supabase Storage 下載印刷檔 bytes（讀不到就 throw）
 * → 連線（basic-ftp 預設被動模式；連線逾時 20s）→ 用 Big5 bytes 逐層建
 * `<FTP_BASE_DIR>/<客戶名>/` 資料夾（已存在就直接 cd 進去，不會出錯）→ 用 Big5 bytes
 * 當遠端檔名上傳（檔名＝order.file_name 原始檔名，不經過 lib/storage.ts safeFileName 的
 * 淨化——那是給 Storage 內部路徑用的，NAS 這邊要讓人看得懂原始中文檔名）→ 關閉連線。
 *
 * 冪等：同一張工單重推 = 同一個遠端路徑覆蓋，安全（Cron 重試、手動重推都仰賴這個特性）。
 * 失敗一律 throw（附可讀訊息），不在這裡吞錯——呼叫端（cron 端點／手動重推端點）決定
 * 怎麼寫 ftp_status／ftp_meta。
 */
export async function pushWorkOrderToFtp(order: FtpPushableOrder): Promise<FtpPushResult> {
  const config = loadFtpConfig();

  const arrayBuffer = await downloadPrintFile(order.storage_path);
  if (!arrayBuffer) {
    throw new Error(`FTP 推送失敗：讀不到印刷檔（storage_path=${order.storage_path}）`);
  }

  const { dir, filePath } = buildRemotePaths(config, order);

  // basic-ftp 在真的要推時才載入（MCP 端點等會 import 這支的地方不會因此在頂層載入它）。
  const { Client: FtpClient } = await import("basic-ftp");
  const client = new FtpClient(CONNECT_TIMEOUT_MS);
  // ⚠️ 已知風險，真 NAS 測試時務必留意：basic-ftp 的 access() 內部固定會送兩次
  // "OPTS UTF8 ON"（登入前一次、useDefaultSettings() 內一次，見
  // node_modules/basic-ftp/dist/Client.js），且沒有任何選項可以關掉。這台 NAS 是
  // 「Big5 台灣機型設定」——這類舊式 local-charset FTP daemon 一般根本不認得
  // OPTS UTF8（會回 500/502，client 用 sendIgnoringError 吞掉，行為不受影響），
  // 但這點沒有真帳密連真 NAS 沒辦法 100% 確認。**真 NAS 端對端測試時，除了推檔成功
  // 與否，務必額外用 File Station 或 SSH `ls` 檢查資料夾/檔名沒有變亂碼**；如果真的
  // 因為 OPTS UTF8 被 NAS 接受而導致亂碼，代表要繞過 basic-ftp 的 access()、改用
  // client.ftp.send() 自己兜一段不送 OPTS UTF8 的登入流程，不是這裡的 Big5 編碼邏輯錯了
  // （toBig5Latin1 本身已用獨立的 Python big5 codec 交叉驗證過，見 push.test.ts）。
  client.ftp.encoding = "latin1";
  try {
    await client.access({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      secure: config.secure,
    });
    await client.ensureDir(toBig5Latin1(dir));
    await client.uploadFrom(Readable.from(Buffer.from(arrayBuffer)), toBig5Latin1(order.file_name));
    return { ok: true, remotePath: filePath };
  } finally {
    client.close();
  }
}

/* ------------------------------------------------------------------ 狀態機 */

export type FtpMeta = {
  tries?: number;
  last_error?: string | null;
  last_try_at?: string;
  pushed_at?: string;
  [key: string]: unknown;
};

export function asFtpMeta(value: unknown): FtpMeta {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as FtpMeta) : {};
}

export function ftpTries(meta: unknown): number {
  const n = Number(asFtpMeta(meta).tries ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 推成功要寫回的欄位。 */
export function ftpSuccessPatch(meta: unknown, remotePath: string, now: Date) {
  return {
    ftp_status: "ok" as const,
    ftp_path: remotePath,
    ftp_meta: { ...asFtpMeta(meta), tries: 0, pushed_at: now.toISOString(), last_error: null },
  };
}

/** 推失敗要寫回的欄位：tries+1；未達上限維持 pending（Cron 會再撿），達上限才 failed。 */
export function ftpFailurePatch(meta: unknown, message: string, now: Date) {
  const tries = ftpTries(meta) + 1;
  return {
    ftp_status: (tries >= MAX_FTP_TRIES ? "failed" : "pending") as "failed" | "pending",
    ftp_meta: { ...asFtpMeta(meta), tries, last_error: message.slice(0, 500), last_try_at: now.toISOString() },
  };
}

/** 人工／MCP 重推前：tries 歸 0、標回 pending（就算這次同步推送逾時被砍，Cron 還是撿得到）。 */
export function ftpResetPatch(meta: unknown) {
  return { ftp_status: "pending" as const, ftp_meta: { ...asFtpMeta(meta), tries: 0 } };
}

export type FtpRow = FtpPushableOrder & {
  id: string;
  ftp_status?: string | null;
  ftp_meta: unknown;
  is_demo?: boolean | null;
};

export const FTP_ROW_COLUMNS = "id, storage_path, file_name, customer_name, ftp_status, ftp_meta, is_demo";

export type FtpAttemptDeps = {
  push(order: FtpPushableOrder): Promise<FtpPushResult>;
  /** 寫回 work_orders；回 false＝寫入失敗（只記 log，不改變這次推送的結果）。 */
  save(orderId: string, patch: Record<string, unknown>): Promise<boolean>;
  now(): Date;
};

export type FtpAttemptOutcome =
  | { result: "ok"; ftp_status: "ok"; remotePath: string }
  | { result: "failed"; ftp_status: "pending" | "failed"; tries: number; error: string }
  | { result: "skipped"; reason: "demo" };

export function defaultFtpAttemptDeps(): FtpAttemptDeps {
  return {
    push: pushWorkOrderToFtp,
    save: async (orderId, patch) => {
      const db = createAdminSupabase();
      if (!db) return false;
      try {
        // .eq("is_demo", false)：狀態只寫正式工單（demo 在 attemptFtpPush 已先擋，這是第二道）。
        const { error } = await db.from("work_orders").update(patch).eq("id", orderId).eq("is_demo", false);
        if (error) console.error(`[ftp] 寫回狀態失敗 (${orderId}):`, error.message);
        return !error;
      } catch (err) {
        console.error(`[ftp] 寫回狀態時拋錯 (${orderId}):`, err);
        return false;
      }
    },
    now: () => new Date(),
  };
}

/**
 * 推一筆並寫回狀態——四個入口（收檔背景、每日 Cron、後台重推、MCP retry_ftp_push）共用的唯一狀態機。
 * 永不 throw：任何失敗都落在回傳值與 ftp_status／ftp_meta。
 */
export async function attemptFtpPush(
  row: FtpRow,
  opts: { resetTries?: boolean } = {},
  deps: FtpAttemptDeps = defaultFtpAttemptDeps()
): Promise<FtpAttemptOutcome> {
  if (row.is_demo) return { result: "skipped", reason: "demo" };
  let meta = asFtpMeta(row.ftp_meta);
  if (opts.resetTries) {
    const reset = ftpResetPatch(meta);
    meta = reset.ftp_meta;
    await deps.save(row.id, reset);
  }
  try {
    const result = await deps.push({
      storage_path: row.storage_path,
      file_name: row.file_name,
      customer_name: row.customer_name,
    });
    await deps.save(row.id, ftpSuccessPatch(meta, result.remotePath, deps.now()));
    return { result: "ok", ftp_status: "ok", remotePath: result.remotePath };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[ftp] 推送失敗 (${row.id}):`, message);
    const patch = ftpFailurePatch(meta, message, deps.now());
    await deps.save(row.id, patch);
    return { result: "failed", ftp_status: patch.ftp_status, tries: patch.ftp_meta.tries, error: message };
  }
}

/** 依 id 讀推送需要的欄位：undefined＝查詢失敗；null＝查無此單。 */
export async function readFtpRow(orderId: string): Promise<FtpRow | null | undefined> {
  const db = createAdminSupabase();
  if (!db) return undefined;
  const { data, error } = await db.from("work_orders").select(FTP_ROW_COLUMNS).eq("id", orderId).maybeSingle();
  if (error) return undefined;
  return (data as FtpRow | null) ?? null;
}

/**
 * 收檔當下即時推一筆並寫回狀態（給 app/api/upload 用 waitUntil 在背景可靠執行）。
 * 永不 throw——推送是「非同步、不擋客人」的，任何失敗都只落狀態，交給每日 Cron 與後台「重推」補。
 * FTP 未設定（本機／未接環境）或 demo 單→回 'skipped'，維持既有狀態不動。
 */
export async function pushAndRecordByOrderId(orderId: string): Promise<"ok" | "failed" | "skipped"> {
  if (!process.env.FTP_HOST) return "skipped"; // 未接 FTP 的環境：留 pending 給 Cron，不churn
  const row = await readFtpRow(orderId);
  if (!row) return "skipped";
  const outcome = await attemptFtpPush(row);
  return outcome.result;
}
