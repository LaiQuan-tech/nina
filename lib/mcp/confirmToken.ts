import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * MCP 兩步確認的 confirm_token（改自快樂手 lib/admin/mcp-token.ts）。
 *
 * 第一步（不帶 token）零寫入，回預覽＋token；第二步帶回 token 才執行。token 綁：
 *   · sub：操作人（admin id）——快樂手沒綁，Nina 補上：A 管理員的 AI 拿到的 token，B 的連線不能用。
 *   · aud：簽發的站（正式站／本機），本機簽的不能拿去正式站用。
 *   · tool＋參數雜湊（key 排序後的 JSON 的 sha256）：參數一改就失效。
 *   · state：工單狀態指紋（updated_at 等），執行前跟 DB 現況逐字比對，狀態變了就失效。
 *   · 10 分鐘效期；iat 不能在未來、exp−iat 不能超過 TTL（擋「拿到金鑰自己簽一張長效的」）。
 * 「用過即失效」另外靠 nonce 寫進 mcp_oauth_used_codes（主鍵擋重放，跨 instance），見 lib/mcp/tools。
 *
 * 金鑰：lib/mcp-oauth/core.ts 的 resolveMcpSecrets().confirm（HKDF info "nina.mcp-confirm.v1"），
 * 與 OAuth 金鑰、後台 cookie 金鑰互相獨立。純 node:crypto，單元測試直接 import。
 */

export const CONFIRM_TTL_SECONDS = 10 * 60;

/** 工具參數（可巢狀：update_work_order 的 fields、set_work_order_items 的 items）。雜湊時遞迴排序 key。 */
export type ConfirmArgs = Record<string, unknown>;

export type ConfirmPayload = {
  v: 1;
  tool: string;
  sub: string;
  aud: string;
  /** sha256(canonical args) 的 base64url */
  ah: string;
  state: string;
  iat: number;
  exp: number;
  nonce: string;
};

export type ConfirmExpect = { tool: string; sub: string; aud: string; args: ConfirmArgs; state: string };

export type ConfirmFailure =
  | "malformed"
  | "bad_signature"
  | "expired"
  | "wrong_actor"
  | "wrong_site"
  | "wrong_tool"
  | "args_changed"
  | "state_changed";

export const CONFIRM_FAILURE_MESSAGE: Record<ConfirmFailure, string> = {
  malformed: "這個 confirm_token 格式不對（可能被截斷或改過），請重新呼叫一次（不帶 confirm_token）取得新的。",
  bad_signature: "這個 confirm_token 的簽章不正確，可能被竄改過，已拒絕。",
  expired: "這個 confirm_token 已經過期（10 分鐘），請重新呼叫一次（不帶 confirm_token）取得新的。",
  wrong_actor: "這個 confirm_token 不是發給目前這位管理員的，已拒絕。",
  wrong_site: "這個 confirm_token 不是這個站簽發的，已拒絕。",
  wrong_tool: "這個 confirm_token 不是這個工具發的，已拒絕。請重新呼叫一次（不帶 confirm_token）取得新的。",
  args_changed: "參數與產生 confirm_token 時不同，已拒絕。請用新的參數重新呼叫一次（不帶 confirm_token）取得新的。",
  state_changed:
    "這張工單在預覽之後已經變動過（可能已經執行過，或被其他人改過），這個 confirm_token 已失效。請重新查看最新狀態後再決定。",
};

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function canonicalValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[key];
      if (x !== undefined) out[key] = canonicalValue(x);
    }
    return out;
  }
  return v;
}

/** 參數的正規化 JSON：每一層 key 排序、undefined 拿掉。{a,b} 與 {b,a} 是同一組參數。 */
export function canonicalArgs(args: ConfirmArgs): string {
  return JSON.stringify(canonicalValue(args));
}

export function argsHash(args: ConfirmArgs): string {
  return b64url(createHash("sha256").update(canonicalArgs(args)).digest());
}

function mac(key: Buffer, body: string): Buffer {
  return createHmac("sha256", key).update(`confirm|${body}`).digest();
}

export function signConfirmToken(
  key: Buffer,
  input: ConfirmExpect,
  now: number = Math.floor(Date.now() / 1000)
): { token: string; payload: ConfirmPayload } {
  const payload: ConfirmPayload = {
    v: 1,
    tool: input.tool,
    sub: input.sub,
    aud: input.aud,
    ah: argsHash(input.args),
    state: input.state,
    iat: now,
    exp: now + CONFIRM_TTL_SECONDS,
    nonce: b64url(randomBytes(16)),
  };
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  return { token: `${body}.${b64url(mac(key, body))}`, payload };
}

const TOKEN_RE = /^[A-Za-z0-9_-]{16,4096}\.[A-Za-z0-9_-]{43}$/;

/** 驗證順序是刻意的：先驗簽章才解析內容，沒驗過的 payload 一個字都不信。 */
export function verifyConfirmToken(
  key: Buffer,
  token: unknown,
  expect: ConfirmExpect,
  now: number = Math.floor(Date.now() / 1000)
): { ok: true; payload: ConfirmPayload } | { ok: false; reason: ConfirmFailure; message: string } {
  const fail = (reason: ConfirmFailure) => ({ ok: false as const, reason, message: CONFIRM_FAILURE_MESSAGE[reason] });
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return fail("malformed");
  const [body, sig] = token.split(".");
  const want = mac(key, body);
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return fail("bad_signature");
  let p: ConfirmPayload;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ConfirmPayload;
  } catch {
    return fail("malformed");
  }
  if (
    !p ||
    p.v !== 1 ||
    typeof p.tool !== "string" ||
    typeof p.sub !== "string" ||
    typeof p.aud !== "string" ||
    typeof p.ah !== "string" ||
    typeof p.state !== "string" ||
    typeof p.nonce !== "string" ||
    typeof p.iat !== "number" ||
    typeof p.exp !== "number"
  ) {
    return fail("malformed");
  }
  if (now >= p.exp || p.iat > now + 60 || p.exp - p.iat > CONFIRM_TTL_SECONDS) return fail("expired");
  if (p.sub !== expect.sub) return fail("wrong_actor");
  if (p.aud !== expect.aud) return fail("wrong_site");
  if (p.tool !== expect.tool) return fail("wrong_tool");
  if (p.ah !== argsHash(expect.args)) return fail("args_changed");
  if (p.state !== expect.state) return fail("state_changed");
  return { ok: true, payload: p };
}
