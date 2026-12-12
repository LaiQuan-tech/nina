import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { runPreflight } from "./index";
import { countStructures, structureLimitExceeded, STRUCTURE_LIMITS } from "./structureLimits";
import { buildObjStmArraysPdf, buildStructurePdf, type StructureKind } from "./testSamples";

type Measured = { kind: string; n: number; ms: number; peakRssGrowthMb: number; status: string; codes: string[] };

/** 在乾淨的子行程裡跑 runPreflight，量真正的峰值 RSS 增量（同一行程內 maxRSS 會被前面的測試墊高）。 */
function measureInChild(kind: StructureKind, n: number): Measured {
  const r = spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "measureStructureLoad.ts"), kind, String(n)], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.trim().split("\n").pop()!;
  return JSON.parse(line) as Measured;
}

test("結構計數：10MB 隨機 bytes（模擬全壓縮大檔）× 3 次都不會觸發上限", () => {
  for (let k = 0; k < 3; k++) {
    const c = countStructures(randomBytes(10 * 1024 * 1024));
    assert.equal(structureLimitExceeded(c), null, JSON.stringify(c));
    assert.ok(c.brackets < STRUCTURE_LIMITS.brackets / 5, JSON.stringify(c)); // 約 4.1 萬，離 50 萬很遠
    assert.ok(c.dicts < 1000 && c.objs < 10, JSON.stringify(c));
  }
});

test("結構計數：`[`、`<<`、`obj`（含 endobj）數對；`<<<` 不重複算", () => {
  const c = countStructures(new Uint8Array(Buffer.from("1 0 obj [ << /a [1] >> ] endobj <<< objobj")));
  assert.deepEqual(c, { brackets: 2, dicts: 2, objs: 4 });
});

test("超過上限（amp2 三種結構、amp3 無效物件、混合、9.5MB 原尺寸）→ SAFETY_LIMIT，而且很快（<500ms）", async () => {
  const cases: Array<[StructureKind, number]> = [
    ["a1", 520_000],
    ["dict", 210_000],
    ["dd", 110_000],
    ["badobjs", 110_000],
    ["mixed", 300_000],
    ["a1", 3_000_000], // amp2 `[0]` 原尺寸約 8.6MB
    ["dict", 2_400_000], // amp2 `<<>>` 原尺寸約 9.2MB
    ["dd", 950_000], // amp2 `<</a<<>>>>` 原尺寸約 9MB
    ["badobjs", 460_000], // amp3 原尺寸約 9.5MB
  ];
  for (const [kind, n] of cases) {
    const t0 = Date.now();
    const r = await runPreflight({ bytes: buildStructurePdf(kind, n), fileName: "s.pdf" });
    const ms = Date.now() - t0;
    assert.deepEqual([r.status, r.issues.map((i) => i.code)], ["unsupported", ["SAFETY_LIMIT"]], `${kind}×${n}`);
    assert.ok(ms < 500, `${kind}×${n} ${ms}ms`);
  }
});

test("上限邊緣（子行程實測）→ 跑得完、峰值 RSS 增量 <300MB、<5 秒", () => {
  const cases: Array<[StructureKind, number]> = [
    ["a1", 490_000],
    ["dict", 195_000],
    ["dd", 95_000],
    ["badobjs", 95_000],
    ["mixed", 280_000],
  ];
  for (const [kind, n] of cases) {
    const m = measureInChild(kind, n);
    assert.notEqual(m.status, "unsupported", `${kind}×${n} 不應被擋：${m.codes}`);
    assert.ok(m.peakRssGrowthMb < 300, `${kind}×${n} rss +${m.peakRssGrowthMb}MB`);
    assert.ok(m.ms < 5000, `${kind}×${n} ${m.ms}ms`);
  }
});

test("物件串流解開後才出現的大量陣列（原始 bytes 看不到）→ pdfLibGuard 在 decode 輸出上計數 → SAFETY_LIMIT", async () => {
  const pdf = buildObjStmArraysPdf(600_000);
  assert.ok(pdf.length < 10 * 1024);
  assert.equal(structureLimitExceeded(countStructures(pdf)), null, "原始 bytes 這關看不出來");
  const t0 = Date.now();
  const r = await runPreflight({ bytes: pdf, fileName: "o.pdf" });
  assert.deepEqual([r.status, r.issues.map((i) => i.code)], ["unsupported", ["SAFETY_LIMIT"]]);
  assert.ok(Date.now() - t0 < 1000);
});
