// 交給 pdf-lib 之前（以及 pdf-lib 解開物件串流之後）的「結構數量」上限——與詞法無關，只數 bytes。
//
// 為什麼：pdf-lib 會把整份檔（含解開的物件串流）的每個陣列、字典、間接物件都建成 JS 物件，沒有任何上限。
// 9.5MB 未壓縮的 `[0][0]…` 讓載入 RSS +1.5GB、`<<>>…` +1.47GB；46 萬個無效物件 `N 0 obj ) endobj` 要跑 16 秒
// （超過縮圖 job 的 15 秒逾時，背景又取消不了）。詞法掃描器（./pdfSafety.ts）可以被落單 `(` 之類的手法騙過，
// 所以這裡刻意不做詞法分析：單趟掃 buffer，數 `[`、`<<`、`obj`（含 endobj 裡的）出現次數。
//
// 實測（Node 25、pdf-lib 1.17.1，單一行程 maxRSS 增量；腳本見回報）：
//   `[0]`  × 50 萬 → +239MB／0.21s；× 100 萬 → +373MB；× 300 萬（8.6MB）→ +905MB
//   `<<>>` × 10 萬 → +45MB；× 20 萬 → +93MB；× 240 萬（9.2MB）→ +649MB
//   `<</a<<>>>>`（每單位 2 個 `<<`）× 10 萬 → +90MB；× 20 萬 → +176MB
//   `N 0 obj <<>> endobj` × 10 萬 → +111MB／1.65s；× 46 萬 → +209MB／7.9s
//   `N 0 obj ) endobj`（無效物件，pdf-lib 走容錯）× 5 萬 → 1.23s；× 10 萬 → 2.47s；× 46 萬 → 11.4s
//   → 每個 `[`≈0.48KB、每個 `<<`≈0.46KB、每個物件≈1.1KB（obj 計數含 endobj，所以每個 `obj` 字樣≈0.55KB）、
//     無效物件≈25µs。
// 上限：`[` ≤ 50 萬、`<<` ≤ 20 萬、`obj` 字樣 ≤ 20 萬（≈10 萬個物件、≤2.5s）；另外加權總成本
// （0.48·[ ＋ 0.46·<< ＋ 0.55·obj，單位 KB）≤ 250MB，避免三種混在一起各自擦邊、加總爆掉。
// 上限邊緣經完整 runPreflight 實測（子行程 maxRSS 增量；structureLimits.test.ts 會重跑並斷言 <300MB、<5s）：
//   `[0]`×49 萬 → +241MB／0.33s；`<<>>`×19.5 萬 → +94MB；`<</a<<>>>>`×9.5 萬 → +90MB；
//   無效物件×9.5 萬 → +142MB／2.4s；混合（`[`28 萬＋`<<`11.2 萬＋無效物件 5.6 萬，加權 247MB）→ +255MB／1.9s。
//   超過上限的版本（含 9.5MB 的 amp2／amp3 原樣本）在這一關 <25ms、+1MB 就回 SAFETY_LIMIT。
// 正常檔不會誤擋：壓縮資料裡這些字元隨機出現——10MB 隨機 bytes 約 4.1 萬個 `[`、160 個 `<<`、0 個 `obj`
// （測試裡實跑驗證）；未壓縮的大型 Illustrator／印刷 PDF 物件數通常在數萬以內。
//
// 物件串流解開後的內容 pdf-lib 也會建物件，原始 bytes 看不到——pdfLibGuard 在 DecodeStream.decode() 的輸出上用同一套
// 計數累加進同一份預算（見 ./pdfLibGuard.ts）。

export const STRUCTURE_LIMITS = {
  brackets: 500_000,
  dicts: 200_000,
  objs: 200_000,
  /** 加權總成本上限（KB）。 */
  costKb: 250 * 1024,
};

export type StructureCounts = { brackets: number; dicts: number; objs: number };

export function emptyCounts(): StructureCounts {
  return { brackets: 0, dicts: 0, objs: 0 };
}

/** 單趟數 `[`、`<<`、`obj`。純 bytes 比對，不管它們在不在字串或串流資料裡（寧可多數）。 */
export function countStructures(b: Uint8Array, into: StructureCounts = emptyCounts()): StructureCounts {
  let brackets = 0;
  let dicts = 0;
  let objs = 0;
  const n = b.length;
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c === 0x5b) brackets++; // [
    else if (c === 0x3c) {
      if (b[i + 1] === 0x3c) {
        dicts++; // <<
        i++;
      }
    } else if (c === 0x6f && b[i + 1] === 0x62 && b[i + 2] === 0x6a) {
      objs++; // obj
      i += 2;
    }
  }
  into.brackets += brackets;
  into.dicts += dicts;
  into.objs += objs;
  return into;
}

export function structureCostKb(c: StructureCounts): number {
  return 0.48 * c.brackets + 0.46 * c.dicts + 0.55 * c.objs;
}

/** 回 null＝在上限內；否則回超過的是哪一項（給 log）。 */
export function structureLimitExceeded(c: StructureCounts): string | null {
  if (c.brackets > STRUCTURE_LIMITS.brackets) return `brackets ${c.brackets}`;
  if (c.dicts > STRUCTURE_LIMITS.dicts) return `dicts ${c.dicts}`;
  if (c.objs > STRUCTURE_LIMITS.objs) return `objs ${c.objs}`;
  if (structureCostKb(c) > STRUCTURE_LIMITS.costKb) return `cost ${Math.round(structureCostKb(c))}KB`;
  return null;
}
