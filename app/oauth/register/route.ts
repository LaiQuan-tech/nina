import { handleRegister } from "@/lib/mcp-oauth/http";

/** MCP OAuth（移植自快樂手）：見 lib/mcp-oauth/http.ts。OAuth 沒開時 404。 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return handleRegister(req);
}
export const OPTIONS = POST;
