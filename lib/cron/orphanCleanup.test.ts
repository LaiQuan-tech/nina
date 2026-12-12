import { test } from "node:test";
import assert from "node:assert/strict";
import { isCleanablePath, runOrphanCleanup, MAX_DELETE_PER_RUN, type OrphanCandidate } from "./orphanCleanup";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const OLD = "2026-12-10T00:00:00Z";
const FRESH = "2026-12-12T06:00:00Z";
const ORDER = "orders/202612/0123456789-file.pdf";
const THUMB = "thumbs/11111111-2222-3333-4444-555555555555-auto-lease1.jpg";

function makeDeps(candidates: OrphanCandidate[], opts: { removeError?: string } = {}) {
  const removedCalls: string[][] = [];
  const audits: { summary: string; diff: Record<string, unknown> }[] = [];
  return {
    removedCalls,
    audits,
    deps: {
      listOrphans: async () => candidates,
      removeObjects: async (paths: string[]) => {
        removedCalls.push(paths);
        return { removed: opts.removeError ? [] : paths, error: opts.removeError };
      },
      audit: async (e: { summary: string; diff: Record<string, unknown> }) => {
        audits.push(e);
      },
      now: () => NOW,
    },
  };
}

test("isCleanablePath：只認原檔與自動縮圖", () => {
  assert.equal(isCleanablePath(ORDER), true);
  assert.equal(isCleanablePath(THUMB), true);
  assert.equal(isCleanablePath("thumbs/11111111-2222-3333-4444-555555555555-manual-front-1.jpg"), false);
  assert.equal(isCleanablePath("orders/202612/../secret.pdf"), false);
  assert.equal(isCleanablePath("site/hero.jpg"), false);
  assert.equal(isCleanablePath(""), false);
});

test("刪除舊孤兒並寫稽核", async () => {
  const { deps, removedCalls, audits } = makeDeps([
    { name: ORDER, created_at: OLD, size: 2 * 1024 * 1024 },
    { name: THUMB, created_at: OLD, size: 1024 },
  ]);
  const r = await runOrphanCleanup(deps);
  assert.deepEqual(removedCalls, [[ORDER, THUMB]]);
  assert.equal(r.removed, 2);
  assert.equal(r.bytes, 2 * 1024 * 1024 + 1024);
  assert.equal(audits.length, 1);
  assert.match(audits[0].summary, /刪除 2 個/);
});

test("DB 回了不合規路徑或太新的檔：TS 端擋下不刪", async () => {
  const { deps, removedCalls } = makeDeps([
    { name: "thumbs/x-manual-front-1.jpg", created_at: OLD, size: 1 },
    { name: ORDER, created_at: FRESH, size: 1 },
    { name: ORDER, created_at: "not-a-date", size: 1 },
  ]);
  const r = await runOrphanCleanup(deps);
  assert.equal(removedCalls.length, 0);
  assert.equal(r.removed, 0);
  assert.equal(r.skipped, 3);
});

test("dryRun 只回報不刪也不寫稽核", async () => {
  const { deps, removedCalls, audits } = makeDeps([{ name: ORDER, created_at: OLD, size: 1 }]);
  const r = await runOrphanCleanup(deps, { dryRun: true });
  assert.equal(removedCalls.length, 0);
  assert.equal(audits.length, 0);
  assert.deepEqual(r.paths, [ORDER]);
});

test("沒有孤兒：不呼叫刪除、不寫稽核", async () => {
  const { deps, removedCalls, audits } = makeDeps([]);
  const r = await runOrphanCleanup(deps);
  assert.equal(r.found, 0);
  assert.equal(removedCalls.length, 0);
  assert.equal(audits.length, 0);
});

test("單次上限與分批刪除", async () => {
  const many: OrphanCandidate[] = Array.from({ length: MAX_DELETE_PER_RUN + 50 }, (_, i) => ({
    name: `orders/202612/${i.toString(16).padStart(10, "0")}-f.pdf`,
    created_at: OLD,
    size: 1,
  }));
  const { deps, removedCalls } = makeDeps(many);
  const r = await runOrphanCleanup(deps);
  assert.equal(r.removed, MAX_DELETE_PER_RUN);
  assert.equal(removedCalls.length, 2);
  assert.ok(removedCalls.every((c) => c.length <= 100));
});

test("Storage 刪除失敗：記錯誤並寫稽核", async () => {
  const { deps, audits } = makeDeps([{ name: ORDER, created_at: OLD, size: 1 }], { removeError: "boom" });
  const r = await runOrphanCleanup(deps);
  assert.equal(r.removed, 0);
  assert.deepEqual(r.errors, ["boom"]);
  assert.equal(audits.length, 1);
});
