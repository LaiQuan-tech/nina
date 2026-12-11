import assert from "node:assert/strict";
import test from "node:test";
import { safeAdminNext } from "./loginNext";

test("登入後跳轉：保留同意頁的完整 OAuth query", () => {
  const consent =
    "/admin/mcp/connect?client_id=ninac1.abc.def&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&response_type=code&code_challenge=x&code_challenge_method=S256&state=s";
  assert.equal(safeAdminNext(consent), consent);
  assert.equal(safeAdminNext("/admin"), "/admin");
  assert.equal(safeAdminNext("/admin/orders?page=2"), "/admin/orders?page=2");
  assert.equal(safeAdminNext("/admin?x=1"), "/admin?x=1");
});

test("🔴 登入後跳轉：站外、協定相對、反斜線、控制字元一律退回 /admin", () => {
  for (const bad of [
    null,
    undefined,
    "",
    "//evil.com",
    "https://evil.com/admin",
    "/administrator",
    "/admin\\evil.com",
    "/\\evil.com",
    "/admin/\nfoo",
    "javascript:alert(1)",
    "admin/orders",
    "/" + "a".repeat(9000),
  ]) {
    assert.equal(safeAdminNext(bad), "/admin", String(bad));
  }
});
