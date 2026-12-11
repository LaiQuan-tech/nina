import { IMAGE_SLOTS, type ImageSlot } from "@/lib/site/imageSlots";
import { findImageSlot } from "@/lib/site/imageUpload";

/**
 * MCP 站圖工具認得的圖位：正式的 IMAGE_SLOTS（前台契約，跟後台換圖同一份）。
 *
 * 另有一個**只在本機**存在的測試圖位 test.mcp：端對端驗證換圖／AI 重產時，正式執行只准打在它身上，
 * 不碰正式 13 個圖位。條件＝MCP_OAUTH_DEV=1 且不在 Vercel（跟本機開 OAuth 的開關同一個），
 * 正式站（VERCEL=1）永遠認不得它。前台 mapReadyRows 只取 IMAGE_SLOTS 的 key，這個圖位的列不會出現在首頁。
 */
export const MCP_TEST_SLOT: ImageSlot = {
  slotKey: "test.mcp",
  groupKey: "work",
  label: "（本機測試）MCP 換圖驗證",
  alt: "MCP 換圖驗證用測試圖",
  aspect: "4:3",
  sort: 999,
  subject: "一張簡單的測試圖：白色桌面上放著一卷空白的 PVC 輸出材料，俯視構圖。",
};

export function localTestSlotEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MCP_OAUTH_DEV === "1" && !env.VERCEL;
}

export function mcpImageSlot(slotKey: string, env: Record<string, string | undefined> = process.env): ImageSlot | null {
  const slot = findImageSlot(slotKey);
  if (slot) return slot;
  if (slotKey === MCP_TEST_SLOT.slotKey && localTestSlotEnabled(env)) return MCP_TEST_SLOT;
  return null;
}

export function slotKeysHint(): string {
  return IMAGE_SLOTS.map((s) => `${s.slotKey}（${s.label}）`).join("、");
}
