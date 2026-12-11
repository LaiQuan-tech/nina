import assert from "node:assert/strict";
import test from "node:test";
import { hasSameAdminOrigin } from "./adminRequest";

test("管理後台寫入請求必須明確帶同源 Origin", () => {
  assert.equal(hasSameAdminOrigin(new Request("https://nina.example/api/admin/assistant", { method: "POST" })), false);
  assert.equal(
    hasSameAdminOrigin(
      new Request("https://nina.example/api/admin/assistant", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      }),
    ),
    false,
  );
  assert.equal(
    hasSameAdminOrigin(
      new Request("https://nina.example/api/admin/assistant", {
        method: "POST",
        headers: { Origin: "https://nina.example" },
      }),
    ),
    true,
  );
});

// ── 2026-12-11：停用的管理員要立刻失效（每次重查 admin_users.active） ──────────
import { authorizeAdminRequest } from "./adminRequest";
import { resolveActiveAdmin } from "./adminSession";
import { createSessionToken } from "@/lib/adminAuth";

const TEST_SECRET = "test-admin-session-secret-0123456789abcdef";
const ADMIN_ID = "11111111-2222-4333-8444-555555555555";
const sameOrigin = () =>
  new Request("https://nina.example/api/admin/order/x", { method: "PATCH", headers: { Origin: "https://nina.example" } });
const account = (active: boolean) => ({ id: ADMIN_ID, email: "a@x.tw", name: "小美", active });

test("🔴 停用帳號的 cookie 打後台 API 一律 401（cookie 簽章與效期都還有效）", async () => {
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  const token = await createSessionToken(TEST_SECRET, { id: ADMIN_ID, email: "a@x.tw" });
  const lookups: string[] = [];
  const disabled = await authorizeAdminRequest(sameOrigin(), {
    token: () => token,
    lookup: async (id) => {
      lookups.push(id);
      return account(false);
    },
  });
  assert.deepEqual(disabled, { ok: false, status: 401, error: "unauthorized" });
  assert.deepEqual(lookups, [ADMIN_ID], "每次都要重查 DB");
  // 帳號被刪掉也是 401
  assert.deepEqual(await authorizeAdminRequest(sameOrigin(), { token: () => token, lookup: async () => null }), {
    ok: false,
    status: 401,
    error: "unauthorized",
  });
  // 啟用中才放行，並帶出帳號（給事件記名用）
  const ok = await authorizeAdminRequest(sameOrigin(), { token: () => token, lookup: async () => account(true) });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.adminId, ADMIN_ID);
});

test("🔴 查 admin_users 失敗：回 503（不可以當成還有效放行，也不要誤報成沒登入）", async () => {
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  const token = await createSessionToken(TEST_SECRET, { id: ADMIN_ID, email: "a@x.tw" });
  const r = await authorizeAdminRequest(sameOrigin(), {
    token: () => token,
    lookup: async () => {
      throw new Error("db down");
    },
  });
  assert.deepEqual(r, { ok: false, status: 503, error: "unavailable" });
});

test("沒 cookie、簽章不對、跨站 Origin：都不會去查 DB", async () => {
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET;
  let called = 0;
  const lookup = async () => {
    called++;
    return account(true);
  };
  assert.deepEqual(await authorizeAdminRequest(sameOrigin(), { token: () => undefined, lookup }), {
    ok: false,
    status: 401,
    error: "unauthorized",
  });
  const forged = await createSessionToken("another-secret-0123456789abcdef0123456789", { id: ADMIN_ID, email: "a@x.tw" });
  assert.equal((await authorizeAdminRequest(sameOrigin(), { token: () => forged, lookup })).ok, false);
  const crossSite = new Request("https://nina.example/api/admin/x", { method: "POST", headers: { Origin: "https://evil.example" } });
  assert.deepEqual(await authorizeAdminRequest(crossSite, { token: () => forged, lookup }), {
    ok: false,
    status: 403,
    error: "bad_origin",
  });
  assert.equal(called, 0);
  // resolveActiveAdmin（layout／scan 頁共用）同一套規則
  const token = await createSessionToken(TEST_SECRET, { id: ADMIN_ID, email: "a@x.tw" });
  assert.deepEqual(await resolveActiveAdmin(token, TEST_SECRET, async () => account(false)), { ok: false, reason: "inactive" });
  assert.equal((await resolveActiveAdmin(token, TEST_SECRET, async () => account(true))).ok, true);
  assert.deepEqual(await resolveActiveAdmin(token, undefined, lookup), { ok: false, reason: "no_session" });
});
