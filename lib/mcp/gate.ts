import { bearerChallenge, classifyMcpBearer, oauthBaseUrl, PRODUCTION_ORIGIN, resourceFor } from "@/lib/mcp-oauth/core";
import type { McpAdmin } from "@/lib/mcp-oauth/admin";
import type { McpActor } from "./actor";

/**
 * /api/mcp 的閘門（照搬快樂手 route.ts 的 authenticate／originAllowed，改成只收 OAuth）。純組裝、依賴可注入，
 * lib/mcp/gate.test.ts 直接打這支驗 401／403／503。
 *
 *   1. Origin：沒帶照常（伺服器對伺服器的 MCP 客戶端本來就不送）；有帶就必須在白名單（擋 DNS rebinding 與瀏覽器跨站呼叫）。
 *   2. Bearer：只收這個站簽的 OAuth access token。沒帶／不對 → 401，**一定帶 resource_metadata**
 *      （claude.ai 靠它找到 authorization server；少了會顯示「Couldn't reach the MCP server」）。
 *   3. 每一次都 no-store 重查 admin_users（active、mcp_allowed、epoch）。查詢失敗 → 503＋retry-after
 *      （查不到不等於被撤銷，不能讓客戶端以為 token 壞了而要管理員重新授權）；不放行 → 401 authorization revoked。
 */

export const ALLOWED_ORIGINS: readonly string[] = [
  PRODUCTION_ORIGIN,
  "https://claude.ai",
  "https://claude.com",
  "https://chatgpt.com",
  "https://agent.meta.ai",
];

export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null || origin === "") return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // MCP Inspector 等本機工具
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export type GateDeps = {
  /** 目前可用的 OAuth secret；OAuth 沒開回 null。 */
  secret(): string | null;
  /** token 的 sub＋ep → 現在還能用的管理員；不能用回 null；查詢失敗 throw。 */
  lookup(adminId: string, epoch: number): Promise<McpAdmin | null>;
  now?(): number;
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export async function authenticateMcp(req: Request, deps: GateDeps): Promise<{ actor: McpActor } | { deny: Response }> {
  if (!originAllowed(req)) return { deny: json(403, { error: "forbidden_origin" }) };

  const secret = deps.secret();
  const base = oauthBaseUrl(req.url);
  const unauthorized = (invalid: boolean, description?: string) =>
    json(
      401,
      { error: "unauthorized" },
      // OAuth 沒開：只有裸的 Bearer（沒有 authorization server 可以指）。
      { "www-authenticate": secret ? bearerChallenge(base, invalid ? "invalid_token" : undefined, description) : "Bearer" }
    );

  const bearer = classifyMcpBearer(req.headers.get("authorization"), secret, base, deps.now?.());
  if (bearer.kind === "deny") {
    return {
      deny: unauthorized(bearer.reason === "invalid", bearer.reason === "invalid" ? "token is invalid or expired" : undefined),
    };
  }

  let admin: McpAdmin | null;
  try {
    admin = await deps.lookup(bearer.token.sub, bearer.token.ep);
  } catch (err) {
    console.error("[mcp] OAuth 身分查詢失敗", err instanceof Error ? err.message : err);
    return { deny: json(503, { error: "temporarily_unavailable" }, { "retry-after": "5" }) };
  }
  if (!admin) return { deny: unauthorized(true, "authorization revoked") };
  return {
    actor: {
      adminId: admin.adminId,
      email: admin.email,
      name: admin.name,
      displayName: admin.displayName,
      client: bearer.token.cid,
      aud: resourceFor(base),
    },
  };
}
