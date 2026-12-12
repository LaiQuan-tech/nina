// 把預檢測試用的合成樣本寫到指定資料夾（正式站上傳實測用）：sample.ai、legacy.ai、nopdf.ai、sample.cdr、legacy.cdr。
// 用法：npx tsx scripts/writePreflightSamples.ts <輸出資料夾>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { buildIllustratorPdf, buildLegacyAi, buildNoPdfContentAi, buildRiffCdr, buildZipCdr } from "../lib/preflight/testSamples";

async function main() {
  const out = process.argv[2];
  if (!out) throw new Error("請指定輸出資料夾");
  mkdirSync(out, { recursive: true });
  const png = await sharp({ create: { width: 240, height: 144, channels: 3, background: "#1d4ed8" } }).png().toBuffer();
  writeFileSync(join(out, "sample.ai"), await buildIllustratorPdf());
  writeFileSync(join(out, "legacy.ai"), buildLegacyAi());
  writeFileSync(join(out, "nopdf.ai"), await buildNoPdfContentAi());
  writeFileSync(join(out, "sample.cdr"), buildZipCdr(new Uint8Array(png)));
  writeFileSync(join(out, "legacy.cdr"), buildRiffCdr("D"));
  console.log("written to", out);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
