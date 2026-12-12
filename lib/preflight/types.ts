// 檔案預檢（preflight）的結果格式與純函式工具。這支零依賴、不碰 pdf-lib／zlib：
// 後台工單頁與 MCP view 只 import 這裡（與 ./view），頁面的 import 鏈不會把解析器拖進來。

export type PreflightLevel = "error" | "warn" | "info";
export type PreflightStatus = "ok" | "warn" | "error" | "unsupported";
export type PreflightKind =
  | "ai-pdf"
  | "ai-ps"
  | "pdf"
  | "ps"
  | "cdr-zip"
  | "cdr-riff"
  | "unknown";

export type PreflightIssue = { level: PreflightLevel; code: string; message: string };
export type SizeMm = { w: number; h: number };

export type PreflightResult = {
  v: 1;
  status: PreflightStatus;
  kind: PreflightKind;
  app?: string;
  appVersion?: string;
  pages?: number;
  trimMm?: SizeMm;
  mediaMm?: SizeMm;
  bleedMm?: number | null;
  colorSpaces?: string[];
  spotColors?: string[];
  fontsNotEmbedded?: string[];
  issues: PreflightIssue[];
  checkedAt: string;
};

/** 工單上的成品尺寸（work_orders.size_w／size_h／size_unit，size_unit 預設 'cm'）。 */
export type OrderSize = { w: number | null | undefined; h: number | null | undefined; unit: string | null | undefined };

export type PreflightInput = {
  bytes: Uint8Array;
  fileName: string;
  orderSize?: OrderSize | null;
  now?: () => Date;
};

/** 只對這幾種副檔名跑預檢（其餘點陣檔沒有字體／出血框可查）。 */
export const PREFLIGHT_EXTS = ["ai", "cdr", "pdf"] as const;

export function fileExtOf(name: string | null | undefined): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? "").trim());
  return m ? m[1].toLowerCase() : "";
}

export function shouldPreflight(ext: string | null | undefined): boolean {
  return (PREFLIGHT_EXTS as readonly string[]).includes(String(ext ?? "").toLowerCase().replace(/^\./, ""));
}

const LEVEL_RANK: Record<PreflightLevel, number> = { info: 0, warn: 1, error: 2 };

/** status＝issues 最高等級；沒有 warn／error＝ok。 */
export function statusFromIssues(issues: PreflightIssue[]): PreflightStatus {
  let max = 0;
  for (const i of issues) max = Math.max(max, LEVEL_RANK[i.level] ?? 0);
  return max === 2 ? "error" : max === 1 ? "warn" : "ok";
}

export const PT_TO_MM = 25.4 / 72;

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 工單尺寸換算成 mm；缺值／非正數／不認得的單位 → null（呼叫端略過比對）。 */
export function orderSizeToMm(size: OrderSize | null | undefined): { mm: SizeMm | null; unknownUnit: string | null } {
  if (!size) return { mm: null, unknownUnit: null };
  const w = Number(size.w);
  const h = Number(size.h);
  if (size.w == null || size.h == null || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { mm: null, unknownUnit: null };
  }
  const unit = String(size.unit ?? "cm").trim().toLowerCase() || "cm";
  const factor: Record<string, number> = { mm: 1, cm: 10, m: 1000, in: 25.4, inch: 25.4, "\"": 25.4 };
  const f = factor[unit];
  if (!f) return { mm: null, unknownUnit: unit };
  return { mm: { w: round1(w * f), h: round1(h * f) }, unknownUnit: null };
}

const STATUSES: PreflightStatus[] = ["ok", "warn", "error", "unsupported"];
const LEVELS: PreflightLevel[] = ["error", "warn", "info"];

function isSize(v: unknown): v is SizeMm {
  return !!v && typeof v === "object" && Number.isFinite((v as SizeMm).w) && Number.isFinite((v as SizeMm).h);
}

function strArr(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
}

/**
 * 把 DB 讀回來的 jsonb 收斂成 PreflightResult；不像預檢結果（null、舊版、被手動改壞）→ null。
 * 給後台頁與 MCP 用：畫面只吃這裡回的東西，jsonb 長怎樣都不會讓頁面 crash。
 */
export function asPreflight(value: unknown): PreflightResult | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || !STATUSES.includes(v.status as PreflightStatus) || typeof v.kind !== "string") return null;
  const issues: PreflightIssue[] = Array.isArray(v.issues)
    ? v.issues
        .filter(
          (i): i is PreflightIssue =>
            !!i &&
            typeof i === "object" &&
            LEVELS.includes((i as PreflightIssue).level) &&
            typeof (i as PreflightIssue).code === "string" &&
            typeof (i as PreflightIssue).message === "string"
        )
        .map((i) => ({ level: i.level, code: i.code, message: i.message }))
    : [];
  return {
    v: 1,
    status: v.status as PreflightStatus,
    kind: v.kind as PreflightKind,
    app: typeof v.app === "string" ? v.app : undefined,
    appVersion: typeof v.appVersion === "string" ? v.appVersion : undefined,
    pages: typeof v.pages === "number" && Number.isFinite(v.pages) ? v.pages : undefined,
    trimMm: isSize(v.trimMm) ? { w: v.trimMm.w, h: v.trimMm.h } : undefined,
    mediaMm: isSize(v.mediaMm) ? { w: v.mediaMm.w, h: v.mediaMm.h } : undefined,
    bleedMm: typeof v.bleedMm === "number" && Number.isFinite(v.bleedMm) ? v.bleedMm : v.bleedMm === null ? null : undefined,
    colorSpaces: strArr(v.colorSpaces),
    spotColors: strArr(v.spotColors),
    fontsNotEmbedded: strArr(v.fontsNotEmbedded),
    issues,
    checkedAt: typeof v.checkedAt === "string" ? v.checkedAt : "",
  };
}
