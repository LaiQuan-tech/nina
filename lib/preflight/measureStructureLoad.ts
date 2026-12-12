// 測試輔助（structureLimits.test.ts 以子行程執行）：在乾淨的行程裡對一個結構樣本跑 runPreflight，
// 用 process.resourceUsage().maxRSS 量真正的峰值 RSS 增量，輸出一行 JSON。
// 用法：node --import tsx lib/preflight/measureStructureLoad.ts <kind> <n>
import { runPreflight } from "./index";
import { buildStructurePdf, type StructureKind } from "./testSamples";

async function main() {
  const kind = process.argv[2] as StructureKind;
  const n = Number(process.argv[3]);
  const bytes = buildStructurePdf(kind, n);
  const base = process.resourceUsage().maxRSS;
  const t0 = Date.now();
  const r = await runPreflight({ bytes, fileName: "s.pdf" });
  const out = {
    kind,
    n,
    fileMb: +(bytes.length / 1048576).toFixed(2),
    ms: Date.now() - t0,
    peakRssGrowthMb: Math.round((process.resourceUsage().maxRSS - base) / 1024),
    status: r.status,
    codes: r.issues.map((i) => i.code),
  };
  process.stdout.write(JSON.stringify(out) + "\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
