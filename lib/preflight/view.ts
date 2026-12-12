// 後台「檔案預檢」卡片的顯示規則（純函式，零依賴）：狀態徽章、版本、尺寸、出血的文字與配色。
import { asPreflight, type PreflightLevel, type PreflightResult, type PreflightStatus } from "./types";

export const PREFLIGHT_STATUS_BADGE: Record<PreflightStatus, { label: string; bg: string; fg: string }> = {
  ok: { label: "通過", bg: "#dcfce7", fg: "#15803d" },
  warn: { label: "注意", bg: "#ffedd5", fg: "#c2410c" },
  error: { label: "有問題", bg: "#fee2e2", fg: "#b91c1c" },
  unsupported: { label: "無法檢查", bg: "#f1f5f9", fg: "#475569" },
};

export const PREFLIGHT_LEVEL_COLOR: Record<PreflightLevel, string> = {
  error: "#b91c1c",
  warn: "#c2410c",
  info: "#64748b",
};

const KIND_LABEL: Record<string, string> = {
  "ai-pdf": "AI（PDF 相容）",
  "ai-ps": "AI（舊版 PostScript）",
  pdf: "PDF",
  ps: "PostScript／EPS",
  "cdr-zip": "CDR（X4 以後）",
  "cdr-riff": "CDR（舊版）",
  unknown: "無法辨識",
};

export type PreflightCardModel =
  | { state: "hidden" }
  | { state: "pending" }
  | {
      state: "checked";
      badge: { label: string; bg: string; fg: string };
      rows: Array<{ label: string; value: string }>;
      issues: Array<{ color: string; level: PreflightLevel; message: string }>;
      checkedAt: string | null;
    };

function fmtSize(s: { w: number; h: number } | undefined): string | null {
  return s ? `${s.w} × ${s.h} mm` : null;
}

function fmtTime(iso: string): string | null {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

/**
 * 卡片要顯示什麼：不是 ai／cdr／pdf → hidden；preflight 是 null／壞資料 → pending（尚未檢查）；
 * 其餘 → 徽章＋資訊列＋問題清單。輸入的 preflight 是 DB 原值（unknown），任何形狀都不會 throw。
 */
export function preflightCardModel(applicable: boolean, raw: unknown): PreflightCardModel {
  if (!applicable) return { state: "hidden" };
  const pf: PreflightResult | null = asPreflight(raw);
  if (!pf) return { state: "pending" };
  const rows: Array<{ label: string; value: string }> = [];
  rows.push({ label: "格式", value: KIND_LABEL[pf.kind] ?? pf.kind });
  const ver = [pf.app, pf.appVersion].filter(Boolean).join(" ");
  if (ver) rows.push({ label: "版本", value: ver });
  if (pf.pages !== undefined) rows.push({ label: "頁數", value: String(pf.pages) });
  const trim = fmtSize(pf.trimMm);
  const media = fmtSize(pf.mediaMm);
  if (trim) rows.push({ label: "成品尺寸", value: trim });
  if (media && media !== trim) rows.push({ label: "頁面尺寸", value: media });
  if (pf.bleedMm !== undefined) rows.push({ label: "出血", value: pf.bleedMm === null ? "無法判斷" : `${pf.bleedMm} mm` });
  if (pf.colorSpaces && pf.colorSpaces.length > 0) rows.push({ label: "色彩空間", value: pf.colorSpaces.join("、") });
  return {
    state: "checked",
    // CDR 只讀得到版本、字體與色彩檢查不到：沒有 warn/error 時不顯示「通過」，避免美工誤以為檔案沒問題。
    badge:
      pf.status === "ok" && pf.kind.startsWith("cdr")
        ? { label: "僅讀版本", bg: "#f1f5f9", fg: "#475569" }
        : PREFLIGHT_STATUS_BADGE[pf.status],
    rows,
    issues: pf.issues.map((i) => ({ color: PREFLIGHT_LEVEL_COLOR[i.level], level: i.level, message: i.message })),
    checkedAt: fmtTime(pf.checkedAt),
  };
}
