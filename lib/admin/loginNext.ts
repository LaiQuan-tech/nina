/**
 * 後台登入成功後要跳去哪裡（/admin/login?next=…）。只接受站內 /admin 底下的相對路徑，**保留 query**
 * （MCP 授權流程：/oauth/authorize → 未登入 → /admin/login?next=/admin/mcp/connect?<OAuth 參數>，
 * 登入後要帶著全部參數回到同意頁）。其他一律回 /admin：
 *   · 只收 "/admin"、"/admin/…"、"/admin?…"（擋 "//evil.com"、"https://…"、"/administrator" 這類）。
 *   · 反斜線與控制字元一律拒絕（擋 "/admin\\evil" 在某些瀏覽器被當成 "/" 的解析差異）。
 * 開頭固定是 "/admin" 加上 "/" 或 "?"，瀏覽器一定把它當成同源的絕對路徑，不會變成別的網域。
 */
export function safeAdminNext(next: string | null | undefined): string {
  if (typeof next !== "string" || next.length === 0 || next.length > 8192) return "/admin";
  if (!(next === "/admin" || next.startsWith("/admin/") || next.startsWith("/admin?"))) return "/admin";
  // eslint-disable-next-line no-control-regex
  if (/[\\\x00-\x1f\x7f]/.test(next)) return "/admin";
  return next;
}
