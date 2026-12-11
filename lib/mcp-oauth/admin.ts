import { createAdminSupabase } from "@/lib/supabase";

/**
 * OAuth／MCP 用的 DB 存取（取代快樂手 lib/mcp-oauth/owner.ts：那邊是 Supabase Auth＋profiles.role，
 * Nina 是 admin_users＋nina_admin cookie）。
 *
 * OAuth token 裡只有 admin id（sub）與簽發當時的撤銷版號（ep），沒有 cookie 可讀——所以每一次 MCP 請求、
 * 每一次換 token 都用 service role、no-store 重查：帳號還在、仍啟用（active）、仍有 AI 連線資格
 * （mcp_allowed）、版號沒變（mcp_oauth_epoch）。任何一項不成立，下一個請求就失效。
 *
 * 查詢出錯一律 throw（fail closed）：/api/mcp 回 503、token 端點回 500，都不發東西、也不誤報成「已撤銷」。
 * 🔴 一律用 createAdminSupabase()（預設 no-store）；不可以傳 allowNextCache，否則撤銷不會即時生效。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type McpAdminRow = {
  id: string;
  email: string;
  name: string | null;
  active: boolean;
  mcp_allowed: boolean;
  mcp_oauth_epoch: number;
};

export type McpAdmin = { adminId: string; email: string; name: string | null; displayName: string; epoch: number };

/** 純判斷：這一列＋token 裡的版號 → 可以用的管理員，或 null（不放行）。 */
export function mcpAdminDecision(row: McpAdminRow | null, epoch: number): McpAdmin | null {
  if (!row) return null;
  if (row.active !== true) return null;
  if (row.mcp_allowed !== true) return null;
  if (typeof row.mcp_oauth_epoch !== "number" || row.mcp_oauth_epoch !== epoch) return null;
  return {
    adminId: row.id,
    email: row.email,
    name: row.name,
    displayName: row.name?.trim() || row.email,
    epoch: row.mcp_oauth_epoch,
  };
}

function db() {
  const client = createAdminSupabase();
  if (!client) throw new Error("db_not_configured");
  return client;
}

/** 讀一位管理員的 MCP 相關欄位。查無（或 id 不是 UUID）回 null；查詢失敗 throw。 */
export async function readMcpAdminRow(adminId: string): Promise<McpAdminRow | null> {
  if (typeof adminId !== "string" || !UUID_RE.test(adminId)) return null;
  const { data, error } = await db()
    .from("admin_users")
    .select("id, email, name, active, mcp_allowed, mcp_oauth_epoch")
    .eq("id", adminId)
    .maybeSingle();
  if (error) throw new Error(`[mcp-oauth] 讀取 admin_users 失敗：${error.message}`);
  return (data as McpAdminRow | null) ?? null;
}

/** 每一次 MCP 請求／換 token：token 的 sub＋ep → 現在還能用的管理員；不能用回 null；查詢失敗 throw。 */
export async function lookupMcpAdmin(adminId: string, epoch: number): Promise<McpAdmin | null> {
  return mcpAdminDecision(await readMcpAdminRow(adminId), epoch);
}

/** 撤銷這位管理員所有 AI 連線：epoch 原子 +1（RPC，DB trigger 保證只增不減）。回新的值；失敗 throw。 */
export async function bumpMcpEpoch(adminId: string): Promise<number> {
  const { data, error } = await db().rpc("bump_admin_mcp_epoch", { p_admin_id: adminId });
  if (error) throw new Error(`[mcp-oauth] 撤銷失敗：${error.message}`);
  const value = Array.isArray(data) ? data[0] : data;
  const epoch = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(epoch)) throw new Error("[mcp-oauth] 撤銷失敗：找不到這個管理員");
  return epoch;
}

/**
 * 記下「這個 jti 用過了」（mcp_oauth_used_codes 主鍵擋重放，跨 instance）。
 * 回 true＝第一次；false＝已經用過；其他錯誤 throw（呼叫端不可當成第一次）。
 * 授權碼用 "code:<jti>"，兩步確認的 confirm_token 用 "confirm:<nonce>"（同一張表、前綴分開）。
 */
export async function markJtiUsed(key: string, expiresAtSeconds: number): Promise<boolean> {
  const client = db();
  const { error } = await client
    .from("mcp_oauth_used_codes")
    .insert({ jti: key, expires_at: new Date(expiresAtSeconds * 1000).toISOString() });
  if (error) {
    if (error.code === "23505") return false;
    throw new Error(`[mcp-oauth] 寫入 mcp_oauth_used_codes 失敗：${error.message}`);
  }
  // 順手清掉早就過期的紀錄（盡力而為，失敗不影響結果）。
  try {
    await client.from("mcp_oauth_used_codes").delete().lt("expires_at", new Date(Date.now() - 60_000).toISOString());
  } catch {
    /* ignore */
  }
  return true;
}

export const markOAuthCodeUsed = (jti: string, exp: number) => markJtiUsed(`code:${jti}`, exp);
export const consumeConfirmNonce = (nonce: string, exp: number) => markJtiUsed(`confirm:${nonce}`, exp);
