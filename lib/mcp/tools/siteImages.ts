import { z } from "zod";
import { buildPrompt, type ImageSlot } from "@/lib/site/imageSlots";
import { MAX_SITE_IMAGE_BYTES, validateImageBytes, type SiteImageExtension } from "@/lib/site/imageUpload";
import { directDownloadUrl, RemoteFetchError } from "@/lib/net/remoteFile";
import { formatMegabytes } from "@/lib/upload/limits";
import { looksLikeHtml, sniffSiteImageMime, SNIFF_REASON_MESSAGE } from "@/lib/upload/sniff";
import type { McpDeps } from "../deps";
import type { SiteImageDbRow } from "../data";
import { mcpImageSlot, slotKeysHint } from "../siteSlots";
import {
  CONFIRM_TOKEN_ARG,
  DRY_RUN_ARG,
  DRY_RUN_NOTE,
  EXPECTED_UPDATED_AT_ARG,
  PREVIEW_TOKEN_ARG,
  previewThenRun,
  TWO_STEP_NOTE,
  twoStep,
  WRITE,
  WRITE_SENSITIVE,
  type ExecResult,
  type Plan,
  type Snapshot,
} from "../shared";
import { sha256Hex } from "./fromUrl";
import type { ToolRegistrar } from "./registrar";

/** 每位管理員每日上限（台北時間午夜重置；從 audit_log 的 mcp.<工具> 筆數計算）。 */
export const SITE_IMAGE_DAILY_LIMITS = {
  replace_site_image_from_url: 20,
  regenerate_site_image: 10,
} as const;

/**
 * AI 生成的時間預算。/api/mcp 的 maxDuration 是 60 秒：第二步前面還有預檢、驗 token、寫稽核（約 1–2 秒），
 * 後面還要 sharp 解碼＋上傳＋寫 DB（約 2–5 秒），所以生成本身最多給 42 秒，而且只試 1 次（Gemini 影像
 * 每張約 20–25 秒，重試一定超時；也避免一次呼叫燒兩次費用）。超時就中止連線、回清楚的錯誤，什麼都沒寫。
 */
export const IMAGE_GEN_TIMEOUT_MS = 42_000;
/** 從工具開始執行算起，生成最晚要在第 50 秒結束（留 10 秒給解碼、上傳、寫 DB 與冷啟動）。 */
const REQUEST_BUDGET_MS = 50_000;
/** 剩不到 20 秒就不呼叫 AI（Gemini 影像每張約 20–25 秒，硬叫只會逾時又燒費用）。 */
const MIN_GEN_MS = 20_000;

const SLOT_ARG = z.string().trim().min(1).max(60).describe("圖位 key（例 hero.main、service.canvas、work.1；可用 list_site_images 查）");

const ALT_ARG = z.string().trim().min(2).max(200);

const EXT_BY_MIME: Record<string, SiteImageExtension> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

const VALIDATION_MESSAGE: Record<string, string> = {
  empty_file: "圖片是空的。",
  too_large: `圖片超過 ${MAX_SITE_IMAGE_BYTES / 1024 / 1024} MB（跟後台換圖同一個上限）。`,
  unsupported_type: "只接受 JPG、PNG 或 WebP。",
  invalid_signature: "檔案內容不是有效的圖片格式。",
  invalid_image: "圖片已損壞、無法解碼，或像素超過 2500 萬（防解壓縮炸彈）。",
};

function unknownSlot(key: string): { ok: false; error: string } {
  return { ok: false, error: `沒有「${key}」這個圖位。可用的圖位：${slotKeysHint()}` };
}

function currentView(row: SiteImageDbRow | null) {
  if (!row) return { has_image: false };
  return {
    has_image: Boolean(row.storage_path),
    public_url: row.public_url,
    alt: row.alt,
    source: row.source,
    model: row.model,
    size: row.width && row.height ? `${row.width}x${row.height}` : null,
    status: row.status,
    updated_at: row.updated_at,
  };
}

type CheckedImage =
  | { ok: false; error: string }
  | { ok: true; bytes: Uint8Array; mime: string; ext: SiteImageExtension; width: number; height: number };

/** 跟後台換圖同一套驗證：格式白名單＋magic bytes、4 MB、sharp 解碼＋像素上限。 */
async function checkImage(deps: McpDeps, bytes: Uint8Array): Promise<CheckedImage> {
  if (looksLikeHtml(bytes)) return { ok: false, error: SNIFF_REASON_MESSAGE.html };
  const mime = sniffSiteImageMime(bytes);
  if (!mime) return { ok: false, error: VALIDATION_MESSAGE.unsupported_type };
  const v = validateImageBytes(bytes, mime, bytes.length);
  if (!v.ok) return { ok: false, error: VALIDATION_MESSAGE[v.error] ?? "圖片驗證失敗。" };
  const decoded = await deps.data.decodeSiteImage(bytes, v.extension);
  if (!decoded.ok) return { ok: false, error: VALIDATION_MESSAGE.invalid_image };
  return { ok: true, bytes, mime, ext: EXT_BY_MIME[mime] ?? v.extension, width: decoded.width, height: decoded.height };
}

async function writeImage(
  deps: McpDeps,
  slot: ImageSlot,
  img: Extract<CheckedImage, { ok: true }>,
  opts: { expectedPreviousPath: string | null; alt?: string; source: "upload" | "ai"; model?: string | null; prompt?: string }
): Promise<ExecResult> {
  const actor = deps.actor();
  try {
    const image = await deps.data.replaceSiteImage({
      slot,
      bytes: img.bytes,
      mimeType: img.mime,
      extension: img.ext,
      adminId: actor.adminId,
      width: img.width,
      height: img.height,
      alt: opts.alt,
      source: opts.source,
      model: opts.model ?? null,
      prompt: opts.prompt,
      expectedPreviousPath: opts.expectedPreviousPath,
    });
    return {
      ok: true,
      result: {
        slot_key: slot.slotKey,
        public_url: image.publicUrl,
        alt: image.alt,
        size: `${img.width}x${img.height}`,
        source: opts.source,
        message: "已換上新圖，首頁重新整理就會看到；舊圖檔已刪除。",
      },
      auditDiff: { storage_path: image.storagePath, previous_storage_path: opts.expectedPreviousPath, source: opts.source },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "site_image_conflict") {
      return { ok: false, error: "這個圖位在預覽之後已經被換過（可能是同事在後台換的），這次沒有執行。請重新取得 confirm_token。" };
    }
    console.error("[mcp] 換站圖失敗", msg);
    return { ok: false, error: "圖片上傳失敗，原圖沒有變更。請稍後再試。" };
  }
}

export function registerSiteImageTools(server: ToolRegistrar, deps: McpDeps) {
  /* ---------------------------------------------------------- replace_site_image_from_url */
  server.registerTool(
    "replace_site_image_from_url",
    {
      title: "從網址換官網圖片",
      description:
        "用一張圖片的公開 https 網址替換官網某個圖位的圖（跟後台「網站圖片」換圖同一套：只收 JPG／PNG／WebP、" +
        `${MAX_SITE_IMAGE_BYTES / 1024 / 1024} MB 以內、會實際解碼檢查；換上後首頁立即顯示新圖、舊圖檔刪除）。` +
        "Google 雲端硬碟／Dropbox 分享連結會自動轉成下載網址。alt（圖片替代文字）選填，不填沿用目前的。" +
        `每位管理員每日上限 ${SITE_IMAGE_DAILY_LIMITS.replace_site_image_from_url} 次。` +
        TWO_STEP_NOTE,
      inputSchema: z.object({
        slot_key: SLOT_ARG,
        url: z.string().trim().min(8).max(2000).describe("圖片的公開 https 網址"),
        alt: ALT_ARG.optional().describe("選填：新的替代文字（給視障者與搜尋引擎看的圖片說明，2–200 字）"),
        confirm_token: CONFIRM_TOKEN_ARG,
      }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(
        deps,
        "replace_site_image_from_url",
        { slot_key: args.slot_key, url: args.url, alt: args.alt },
        args.confirm_token,
        { dailyLimit: SITE_IMAGE_DAILY_LIMITS.replace_site_image_from_url },
        async (): Promise<Snapshot> => {
          const slot = mcpImageSlot(String(args.slot_key));
          if (!slot) return unknownSlot(String(args.slot_key));
          const row = await deps.data.siteImageRow(slot.slotKey);
          let fetched;
          try {
            fetched = await deps.data.fetchRemote(directDownloadUrl(String(args.url)), MAX_SITE_IMAGE_BYTES);
          } catch (err) {
            if (err instanceof RemoteFetchError) return { ok: false, error: `${err.message}（原圖沒有變更）` };
            throw err;
          }
          const img = await checkImage(deps, fetched.bytes);
          if (!img.ok) return { ok: false, error: `${img.error}（原圖沒有變更）` };
          const sha = sha256Hex(img.bytes);
          const previousPath = row?.storage_path ?? null;
          // 沒指定 alt：沿用目前的（業主可能用 update_site_image_alt 改過）；預覽會列出換圖後的 alt 讓使用者確認。
          const altAfter = args.alt ?? (row?.alt?.trim() ? row.alt : slot.alt);
          return {
            ok: true,
            ref: `站圖 ${slot.slotKey}（${slot.label}）換圖`,
            entity: "site_image",
            entityId: slot.slotKey,
            // alt 也綁進去：兩步之間 alt 被改過，實際寫入的就不是預覽顯示的 → 失效重來
            state: `${sha}|${previousPath ?? "none"}|${altAfter}`,
            preview: {
              slot: { key: slot.slotKey, label: slot.label, aspect: slot.aspect },
              current: currentView(row),
              new_image: {
                format: img.ext,
                size: `${img.width}x${img.height}`,
                bytes: img.bytes.length,
                size_label: formatMegabytes(img.bytes.length),
                sha256_prefix: sha.slice(0, 16),
                source_host: new URL(fetched.finalUrl).hostname,
              },
              alt_after: altAfter,
              warnings: [
                "首頁會立即換成新圖（公開可見），舊圖檔會被刪除、無法復原。",
                ...(slot.aspect ? [`這個圖位的版面比例是 ${slot.aspect}，比例差太多前台會裁切。`] : []),
              ],
            },
            execute: () =>
              writeImage(deps, slot, img, { expectedPreviousPath: previousPath, alt: altAfter, source: "upload" }),
          };
        }
      )
  );

  /* ---------------------------------------------------------- regenerate_site_image */
  server.registerTool(
    "regenerate_site_image",
    {
      title: "AI 重產官網圖片",
      description:
        "用 AI（Gemini 影像模型）依圖位的既定描述重新產生一張官網圖片並換上（可用 extra_prompt 補充想要的畫面）。" +
        "第一步只回會用的完整 prompt、模型與預估時間，**不會呼叫 AI、不產生費用**；第二步才真的生成（約 20–40 秒，只試 1 次，" +
        `超過 ${IMAGE_GEN_TIMEOUT_MS / 1000} 秒就中止並回錯誤，原圖不動），生成成功才照換圖流程換上（首頁立即顯示、舊圖檔刪除）。` +
        `每次生成都會產生 AI 費用。每位管理員每日上限 ${SITE_IMAGE_DAILY_LIMITS.regenerate_site_image} 次。` +
        TWO_STEP_NOTE,
      inputSchema: z.object({
        slot_key: SLOT_ARG,
        extra_prompt: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .optional()
          .describe("選填：附加在圖位既定描述後面的補充（例：改成夜景、多一點綠色植物）。畫面不能有文字的規則仍然有效。"),
        confirm_token: CONFIRM_TOKEN_ARG,
      }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(
        deps,
        "regenerate_site_image",
        { slot_key: args.slot_key, extra_prompt: args.extra_prompt },
        args.confirm_token,
        { dailyLimit: SITE_IMAGE_DAILY_LIMITS.regenerate_site_image },
        async (): Promise<Snapshot> => {
          const startedAt = Date.now();
          const slot = mcpImageSlot(String(args.slot_key));
          if (!slot) return unknownSlot(String(args.slot_key));
          const gen = await deps.data.imageGenInfo();
          if (!gen.configured) return { ok: false, error: "這個環境沒有設定 AI 影像金鑰（GEMINI_API_KEY），無法生成。" };
          const row = await deps.data.siteImageRow(slot.slotKey);
          const subject = args.extra_prompt ? `${slot.subject}\n補充要求：${args.extra_prompt}` : slot.subject;
          const prompt = buildPrompt(subject);
          const previousPath = row?.storage_path ?? null;
          return {
            ok: true,
            ref: `站圖 ${slot.slotKey}（${slot.label}）AI 重產`,
            entity: "site_image",
            entityId: slot.slotKey,
            // 模型也綁進去：兩步之間 GEMINI_IMAGE_MODEL 被改掉，執行的模型就跟預覽不同 → 失效重來
            state: `${previousPath ?? "none"}|${gen.model}`,
            preview: {
              slot: { key: slot.slotKey, label: slot.label, aspect: slot.aspect },
              current: currentView(row),
              prompt,
              model: gen.model,
              aspect: slot.aspect,
              estimated_seconds: "約 20–40 秒",
              timeout_seconds: IMAGE_GEN_TIMEOUT_MS / 1000,
              attempts: 1,
              alt_after: slot.alt,
              warnings: [
                "確認後會呼叫 AI 生成一次，會產生費用（這一步還沒有呼叫）。",
                "生成成功會直接換上首頁（公開可見），舊圖檔會被刪除、無法復原；生成失敗或逾時原圖不動。",
                "AI 生成的畫面每次都不同，不保證比現在的好；不滿意可以再重產或用 replace_site_image_from_url 換回實拍。",
              ],
            },
            execute: async () => {
              let generated;
              // 時間預算從這次請求開始算（前面的預檢、驗 token、稽核也吃 maxDuration 60），最多 42 秒。
              const budget = Math.min(IMAGE_GEN_TIMEOUT_MS, REQUEST_BUDGET_MS - (Date.now() - startedAt));
              if (budget < MIN_GEN_MS) {
                return { ok: false, error: "這次請求前段處理太久，剩下的時間不夠 AI 生成，沒有呼叫 AI、原圖沒有變動。請重新取得 confirm_token 再試。" };
              }
              try {
                generated = await deps.data.generateSiteImage({ prompt, aspect: slot.aspect, timeoutMs: budget });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg === "timeout") {
                  return {
                    ok: false,
                    error: `AI 生成超過 ${IMAGE_GEN_TIMEOUT_MS / 1000} 秒，已中止，原圖沒有任何變動。可以稍後重新取得 confirm_token 再試一次。`,
                  };
                }
                if (msg.startsWith("blocked_")) return { ok: false, error: "AI 拒絕生成這個內容（安全規則），原圖沒有變動。請調整 extra_prompt。" };
                if (msg.startsWith("http_402") || msg.startsWith("http_429")) {
                  return { ok: false, error: "AI 影像服務的額度用完或暫時限流（Gemini 回 402／429），原圖沒有變動。請到 Google AI Studio 確認帳務後再試。" };
                }
                if (msg === "gemini_not_configured") return { ok: false, error: "這個環境沒有設定 AI 影像金鑰，原圖沒有變動。" };
                console.error("[mcp] AI 生成站圖失敗", msg);
                return { ok: false, error: `AI 生成失敗（${msg.slice(0, 80)}），原圖沒有變動。可以稍後重新取得 confirm_token 再試一次。` };
              }
              const img = await checkImage(deps, new Uint8Array(generated.bytes));
              if (!img.ok) return { ok: false, error: `AI 產出的圖沒有通過檢查：${img.error}原圖沒有變動。` };
              const r = await writeImage(deps, slot, img, {
                expectedPreviousPath: previousPath,
                source: "ai",
                model: generated.model,
                prompt,
              });
              if (r.ok) r.result.model = generated.model;
              return r;
            },
          };
        }
      )
  );

  /* ---------------------------------------------------------- update_site_image_alt */
  server.registerTool(
    "update_site_image_alt",
    {
      title: "改官網圖片的替代文字",
      description:
        "改官網某個圖位的 alt（圖片替代文字：螢幕閱讀器念給視障者聽、圖片載不出來時顯示、搜尋引擎看的說明）。" +
        "前台首頁直接用這個值。只改文字，不動圖片。" +
        DRY_RUN_NOTE,
      inputSchema: z.object({
        slot_key: SLOT_ARG,
        alt: ALT_ARG.describe("新的替代文字（2–200 字，描述畫面內容，不要塞關鍵字）"),
        expected_updated_at: EXPECTED_UPDATED_AT_ARG,
        preview_token: PREVIEW_TOKEN_ARG,
        dry_run: DRY_RUN_ARG,
      }),
      annotations: WRITE,
    },
    async (args) =>
      previewThenRun(deps, "update_site_image_alt", args, async (): Promise<Plan> => {
        const slot = mcpImageSlot(String(args.slot_key));
        if (!slot) return unknownSlot(String(args.slot_key));
        const row = await deps.data.siteImageRow(slot.slotKey);
        const alt = String(args.alt);
        if (args.dry_run === false) {
          if (!args.expected_updated_at) return { ok: false, error: "正式執行必須帶預覽回傳的 confirm_args（含 expected_updated_at）。請先預覽一次。" };
          if (!row || row.updated_at !== args.expected_updated_at) {
            return { ok: false, error: "這個圖位在預覽之後已經被改過（換圖或改過文字），這次沒有執行。請重新預覽（不帶 expected_* 參數）。" };
          }
        }
        let blocked = "";
        if (!row) blocked = "這個圖位還沒有圖片，沒有替代文字可改（請先換圖）。";
        else if (row.alt === alt) blocked = "新的替代文字跟目前一樣，不用改。";
        return {
          ok: true,
          ref: `站圖 ${slot.slotKey}（${slot.label}）替代文字`,
          entity: "site_image",
          entityId: slot.slotKey,
          current: { alt: row?.alt ?? null, updated_at: row?.updated_at ?? null },
          changes: blocked ? {} : { alt: { from: row?.alt ?? null, to: alt } },
          warnings: blocked ? [] : ["首頁會立即使用新的替代文字。"],
          willExecute: !blocked,
          blockedReason: blocked,
          confirmArgs: { slot_key: slot.slotKey, alt, expected_updated_at: row?.updated_at ?? "" },
          execute: async () => {
            const r = await deps.data.updateSiteImageAlt(slot.slotKey, alt, row!.updated_at);
            if (!r.ok) {
              return {
                ok: false,
                error: r.reason === "conflict" ? "這個圖位在預覽之後已經被改過，這次沒有執行。請重新預覽。" : "寫入失敗，替代文字沒有被改動。",
              };
            }
            return { ok: true, result: { slot_key: slot.slotKey, alt, updated_at: r.updated_at }, auditDiff: { from: row!.alt, to: alt } };
          },
        };
      })
  );
}
