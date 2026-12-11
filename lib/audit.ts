import { createAdminSupabase } from "@/lib/supabase";

/**
 * 操作稽核（public.audit_log，見 supabase/mcp_schema.sql）：只能新增（DB trigger 擋 update／delete），
 * RLS 開 0 policy，只有 service_role 寫得進去。
 *
 * 兩種寫法（照搬快樂手 lib/admin/audit.ts 的分工）：
 *   · writeAudit：一般操作。寫失敗**不 throw**、只大聲 log——稽核掛了不能讓營運操作跟著失敗。
 *   · writeAuditStrict：「那一列本身就是資料」的情況（每日上限要靠它計數）。回 false 時呼叫端必須拒絕執行。
 * 🔴 不要把簽名網址、token、cookie、密碼放進 summary／diff（簽名網址本身就是 bearer 憑證）。
 */

export type AuditActor = {
  /** admin_users.id；排程等非人身分給 null。 */
  id: string | null;
  email: string | null;
  role: "admin" | "mcp" | "system";
  /** 透過 MCP 時是哪一個連接器（OAuth client 的 cid）。 */
  mcpClient?: string | null;
};

export type AuditEntry = {
  action: string;
  entity: string;
  entityId?: string | null;
  summary: string;
  diff?: Record<string, unknown> | null;
};

const SUMMARY_MAX = 500;

export function auditRow(actor: AuditActor, entry: AuditEntry) {
  return {
    actor_id: actor.id,
    actor_email: actor.email,
    actor_role: actor.role,
    mcp_client: actor.mcpClient ?? null,
    action: entry.action.slice(0, 120),
    entity: entry.entity.slice(0, 60),
    entity_id: entry.entityId ?? null,
    summary: entry.summary.length > SUMMARY_MAX ? `${entry.summary.slice(0, SUMMARY_MAX)}…` : entry.summary,
    diff: entry.diff ?? null,
  };
}

export async function writeAuditStrict(actor: AuditActor, entry: AuditEntry): Promise<boolean> {
  try {
    const db = createAdminSupabase();
    if (!db) {
      console.error("[audit] 沒有 DB 設定，稽核沒有寫入", entry.action);
      return false;
    }
    const { error } = await db.from("audit_log").insert(auditRow(actor, entry));
    if (error) {
      console.error("[audit] 寫入失敗", entry.action, error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[audit] 寫入例外", entry.action, err instanceof Error ? err.message : err);
    return false;
  }
}

export async function writeAudit(actor: AuditActor, entry: AuditEntry): Promise<void> {
  await writeAuditStrict(actor, entry);
}

/** 台北時間今天 00:00 的 ISO 字串（台灣沒有日光節約，固定 +8）。 */
export function taipeiDayStartIso(now: Date): string {
  const offset = 8 * 60 * 60 * 1000;
  const day = 24 * 60 * 60 * 1000;
  const start = Math.floor((now.getTime() + offset) / day) * day - offset;
  return new Date(start).toISOString();
}

/** 某位管理員從 since 起做過幾次某個 action（每日上限用）。查詢失敗 throw——呼叫端要拒絕執行，不可當成 0。 */
export async function countAuditActions(actorId: string, action: string, sinceIso: string): Promise<number> {
  const db = createAdminSupabase();
  if (!db) throw new Error("db_not_configured");
  const { count, error } = await db
    .from("audit_log")
    .select("id", { count: "exact", head: true })
    .eq("actor_id", actorId)
    .eq("action", action)
    .gte("created_at", sinceIso);
  if (error) throw new Error(`audit_log count failed: ${error.message}`);
  return count ?? 0;
}

export type AuditLogRow = {
  id: number;
  actor_id: string | null;
  actor_email: string | null;
  actor_role: string;
  mcp_client: string | null;
  action: string;
  entity: string;
  entity_id: string | null;
  summary: string;
  diff: Record<string, unknown> | null;
  created_at: string;
};

/** 最近的 MCP 相關稽核（action 以 "mcp." 開頭：授權、撤銷、AI 的讀取／預覽／執行）。actorId 有給就只看那個人。 */
export async function listMcpAudit(opts: { actorId?: string; limit?: number; mcpOnly?: boolean } = {}): Promise<AuditLogRow[]> {
  const db = createAdminSupabase();
  if (!db) throw new Error("db_not_configured");
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
  let query = db
    .from("audit_log")
    .select("id, actor_id, actor_email, actor_role, mcp_client, action, entity, entity_id, summary, diff, created_at")
    .like("action", "mcp.%");
  if (opts.actorId) query = query.eq("actor_id", opts.actorId);
  if (opts.mcpOnly) query = query.eq("actor_role", "mcp");
  const { data, error } = await query.order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(`audit_log query failed: ${error.message}`);
  return (data as AuditLogRow[] | null) ?? [];
}
