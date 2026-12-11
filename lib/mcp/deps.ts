import { countAuditActions, taipeiDayStartIso, writeAudit, writeAuditStrict, type AuditEntry } from "@/lib/audit";
import { consumeConfirmNonce } from "@/lib/mcp-oauth/admin";
import { resolveMcpSecrets } from "@/lib/mcp-oauth/core";
import { currentMcpActor, type McpActor } from "./actor";
import { productionData, type McpData } from "./data";

/**
 * 工具需要的一切外部依賴。正式環境用 productionDeps（真的 DB、這次請求的 ALS 身分）；
 * 單元測試換成假的（lib/mcp/tools/*.test.ts），不用連資料庫就能驗「dry_run 不寫入」「confirm token 綁人」
 * 「每日上限」「demo 被排除」這些規則。
 */
export type McpDeps = {
  /** 這次請求的操作人（不在 MCP 請求範圍內會 throw）。 */
  actor(): McpActor;
  now(): Date;
  /** confirm_token 的 HMAC 金鑰；沒有可用金鑰回 null（兩步確認一律拒絕）。 */
  confirmKey(): Buffer | null;
  /** 稽核（以目前操作人、actor_role='mcp'、mcp_client=連接器 cid 寫入）。永不 throw。 */
  audit(entry: AuditEntry): Promise<void>;
  /** 稽核，回 false＝沒寫進去（每日上限靠它計數，呼叫端要拒絕執行）。 */
  auditStrict(entry: AuditEntry): Promise<boolean>;
  /** 目前操作人今天（台北時間）做過幾次 action。查詢失敗 throw。 */
  countToday(action: string): Promise<number>;
  /** confirm_token 只能用一次：第一次回 true；用過回 false；查詢失敗 throw。 */
  consumeConfirmNonce(nonce: string, exp: number): Promise<boolean>;
  data: McpData;
};

function auditActor(actor: McpActor) {
  return { id: actor.adminId, email: actor.email, role: "mcp" as const, mcpClient: actor.client };
}

export const productionDeps: McpDeps = {
  actor: currentMcpActor,
  now: () => new Date(),
  confirmKey: () => resolveMcpSecrets()?.confirm ?? null,
  audit: (entry) => writeAudit(auditActor(currentMcpActor()), entry),
  auditStrict: (entry) => writeAuditStrict(auditActor(currentMcpActor()), entry),
  countToday: (action) => countAuditActions(currentMcpActor().adminId, action, taipeiDayStartIso(new Date())),
  consumeConfirmNonce,
  data: productionData,
};
