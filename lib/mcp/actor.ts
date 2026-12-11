import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 這一次 MCP 請求是「哪一位管理員、透過哪一個連接器」在操作。
 *
 * /api/mcp 驗完 OAuth token、重查 admin_users 之後，用 runMcpRequest 把整個 MCP 請求包起來；
 * 工具裡用 currentMcpActor() 取。快樂手的版本在 scope 外會退回機器身分，Nina 沒有機器身分：
 * 🔴 不在 scope 內一律 throw（寧可工具失敗，也不要寫出沒有主人的資料或稽核）。
 */
export type McpActor = {
  adminId: string;
  email: string;
  name: string | null;
  /** 事件／稽核顯示用（name 優先，否則 email）。 */
  displayName: string;
  /** OAuth client 的 cid（sha256(client_id) 前 22 字），稽核的 mcp_client。 */
  client: string;
  /** 這次請求的 resource（正式站或本機的 /api/mcp），confirm_token 綁站用。 */
  aud: string;
};

const store = new AsyncLocalStorage<McpActor>();

export function runMcpRequest<T>(actor: McpActor, fn: () => T): T {
  return store.run(actor, fn);
}

export function currentMcpActor(): McpActor {
  const actor = store.getStore();
  if (!actor) throw new Error("[mcp] 不在 MCP 請求範圍內，拒絕執行（沒有操作人）");
  return actor;
}

/** 工單站別事件的 admin_name：「<姓名>（AI）」，讓現場一眼看出是 AI 代為回報。 */
export function aiEventName(actor: Pick<McpActor, "displayName">): string {
  return `${actor.displayName}（AI）`;
}
