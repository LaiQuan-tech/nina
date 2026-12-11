import { createHash } from "node:crypto";
import { z } from "zod";
import { guidanceFromErrors, parseFilename } from "@/lib/filename/parser";
import { EXT_ALLOW } from "@/lib/filename/segments";
import { directDownloadUrl, RemoteFetchError } from "@/lib/net/remoteFile";
import { formatMegabytes, MAX_UPLOAD_BYTES } from "@/lib/upload/limits";
import { safeFileName } from "@/lib/upload/path";
import { sniffPrintFile, SNIFF_REASON_MESSAGE } from "@/lib/upload/sniff";
import { MAX_FILE_NAME_CHARS } from "@/lib/upload/ticket";
import type { McpDeps } from "../deps";
import { CONFIRM_TOKEN_ARG, TWO_STEP_NOTE, twoStep, UNTRUSTED_NOTE, WRITE_SENSITIVE, type ExecCtx, type Snapshot } from "../shared";
import { adminOrderUrl } from "../views";
import type { ToolRegistrar } from "./registrar";

/** 每位管理員每日上限（台北時間午夜重置；從 audit_log 的 mcp.<工具> 筆數計算）。 */
export const FROM_URL_DAILY_LIMIT = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  ai: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  tif: "image/tiff",
  tiff: "image/tiff",
  psd: "image/vnd.adobe.photoshop",
  cdr: "application/octet-stream",
};

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 第二步存檔的固定路徑：由 confirm_token 的 nonce（與簽發月份）推導，格式跟客人上傳一樣
 * （orders/<yyyymm>/<10 hex>-<安全檔名>，lib/upload/path.ts）。同一張 token 重送一定算出同一條路徑，
 * 配合 work_orders.storage_path 唯一索引（work_orders_storage_path_key）就是冪等：重送回既有工單、不重建。
 */
export function urlOrderStoragePath(ctx: ExecCtx, fileName: string): string {
  const d = new Date(ctx.iat * 1000);
  const yyyymm = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const rand = createHash("sha256").update(`nina.mcp.url-order|${ctx.nonce}`).digest("hex").slice(0, 10);
  return `orders/${yyyymm}/${rand}-${safeFileName(fileName)}`;
}

export function registerFromUrlTools(server: ToolRegistrar, deps: McpDeps) {
  server.registerTool(
    "create_work_order_from_url",
    {
      title: "從網址建立工單",
      description:
        "客人用 LINE／Google 雲端硬碟／Dropbox 等傳來印刷檔時，用檔案的公開 https 網址直接建成一張正式工單（跟客人自己上傳同一套：" +
        "檔名必須符合收稿命名規則、副檔名限 " +
        EXT_ALLOW.join("／") +
        `、單檔 ${formatMegabytes(MAX_UPLOAD_BYTES)} 以內；建單後背景自動產縮圖並推送到 NAS）。` +
        "Google 雲端硬碟／Dropbox 的分享連結會自動轉成下載網址（檔案要設成「知道連結的人都能查看」）。" +
        "第一步會下載並檢查檔案（內容必須跟副檔名相符、不能是網頁），回檔名解析、ERP 比對、大小與 sha256；" +
        "第二步重新下載、確認是同一個檔案才建單。可選 member_id 把工單掛到某位正式會員底下（寄送資料會帶會員預設）。" +
        `每位管理員每日上限 ${FROM_URL_DAILY_LIMIT} 次。` +
        UNTRUSTED_NOTE +
        TWO_STEP_NOTE,
      inputSchema: z.object({
        url: z.string().trim().min(8).max(2000).describe("檔案的公開 https 網址（Google 雲端硬碟／Dropbox 分享連結也可以）"),
        file_name: z
          .string()
          .trim()
          .min(5)
          .max(MAX_FILE_NAME_CHARS)
          .describe("工單要用的完整檔名（必須符合收稿命名規則，可先用 validate_filename 檢查）"),
        member_id: z.string().trim().regex(UUID_RE, "member_id 必須是會員 UUID").optional().describe("選填：會員 UUID（可用 list_members 查）"),
        confirm_token: CONFIRM_TOKEN_ARG,
      }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(
        deps,
        "create_work_order_from_url",
        { url: args.url, file_name: args.file_name, member_id: args.member_id },
        args.confirm_token,
        { dailyLimit: FROM_URL_DAILY_LIMIT },
        async (): Promise<Snapshot> => {
          const fileName = String(args.file_name);
          const parsed = parseFilename(fileName);
          if (!parsed.ok) {
            return { ok: false, error: `檔名不符合收稿命名規則，沒有下載也沒有建單。${guidanceFromErrors(parsed)}` };
          }
          const ext = parsed.segments.ext;
          if (!EXT_ALLOW.includes(ext)) {
            return { ok: false, error: `副檔名 .${ext} 不收（只收 ${EXT_ALLOW.join("、")}）。` };
          }

          let member: { id: string; name: string; company: string | null } | null = null;
          if (args.member_id) {
            const m = await deps.data.getMember(String(args.member_id));
            if (!m) return { ok: false, error: `找不到會員 ${args.member_id}（只接受正式會員）。` };
            member = { id: m.id, name: m.name, company: m.company };
          }

          const source = directDownloadUrl(String(args.url));
          let fetched;
          try {
            fetched = await deps.data.fetchRemote(source, MAX_UPLOAD_BYTES);
          } catch (err) {
            if (err instanceof RemoteFetchError) return { ok: false, error: `${err.message}（沒有建單）` };
            throw err;
          }
          const sniff = sniffPrintFile(fetched.bytes, ext);
          if (!sniff.ok) return { ok: false, error: `${SNIFF_REASON_MESSAGE[sniff.reason]}（沒有建單）` };
          const sha = sha256Hex(fetched.bytes);
          const product = await deps.data.lookupProduct(parsed.segments.spec);
          const s = parsed.segments;
          const bytes = fetched.bytes;
          const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

          const done = (row: { id: string; order_no: string | null }, created: boolean) => ({
            ok: true as const,
            result: {
              created,
              order_no: row.order_no,
              id: row.id,
              admin_url: adminOrderUrl(row.id),
              background: created ? "縮圖與推送 NAS 已在背景進行，稍後可用 get_work_order 查看結果。" : "這張工單之前已經建立過，沒有重建。",
            },
            auditDiff: { order_id: row.id, order_no: row.order_no, created, sha256: sha, size: bytes.length },
          });

          return {
            ok: true,
            ref: `從網址建單 ${fileName}`,
            entity: "work_order",
            entityId: `url:${sha.slice(0, 16)}`,
            state: `${sha}|${member?.id ?? "-"}`,
            preview: {
              file_name: fileName,
              parsed: {
                serial: s.serial,
                payment: s.payment,
                customer: s.customer,
                category: s.category,
                date: s.date,
                owner: s.owner,
                design: s.design,
                size: `${s.sizeW}x${s.sizeH}${s.sizeUnit}`,
                material: s.material,
                product_name: s.productName,
                total_qty: s.totalQty,
                spec: s.spec,
                ext: s.ext,
              },
              erp: { matched: product.matched, product_code: product.productCode, product_name: product.productName || null },
              file: {
                size_bytes: bytes.length,
                size_label: formatMegabytes(bytes.length),
                sha256_prefix: sha.slice(0, 16),
                detected: sniff.kind,
                source_host: new URL(fetched.finalUrl).hostname,
                redirects: fetched.redirects,
              },
              member: member ?? "未指定（工單不掛會員）",
              warnings: [
                "會建立一張正式工單，背景自動產縮圖並推送到美強光 NAS（跟客人上傳一樣）。",
                ...(member ? ["工單會出現在這位會員的會員頁（客人看得到）。"] : []),
                ...(product.matched ? [] : ["ERP 商品主檔比對不到這個規格碼，建單後護貝膜／油墨等欄位要人工補。"]),
                "第二步會重新下載，檔案內容跟這次不同就不會建單。",
              ],
            },
            execute: async (ctx) => {
              const path = urlOrderStoragePath(ctx, fileName);
              const existing = await deps.data.orderByStoragePath(path);
              if (existing) return done(existing, false);
              const stored = await deps.data.storePrintFile(path, bytes, contentType);
              if (stored === "error") return { ok: false, error: "檔案存進收稿空間失敗，沒有建單。請稍後重新取得 confirm_token 再試。" };
              const r = await deps.data.finalizeUrlOrder({ parsed, fileName, storagePath: path, memberId: member?.id ?? null });
              if (!r.ok) {
                if (stored === "created") await deps.data.removePrintFile(path);
                return { ok: false, error: "建立工單失敗（資料庫暫時異常），檔案已清掉、沒有留下半套資料。請稍後重新取得 confirm_token 再試。" };
              }
              // 工單已經建好、背景工作也開始了：之後任何錯誤都不能冒出去讓 AI 以為「沒建成」而重建一張
              let row: { id: string; order_no: string | null } | null = null;
              try {
                row = await deps.data.orderByStoragePath(path);
              } catch (err) {
                console.error("[mcp] 建單後回查工單編號失敗（工單已建立）", err instanceof Error ? err.message : err);
              }
              return done(row ?? { id: r.orderId, order_no: null }, r.created);
            },
            replay: async (ctx) => {
              const row = await deps.data.orderByStoragePath(urlOrderStoragePath(ctx, fileName));
              if (row) return done(row, false);
              return {
                ok: false,
                error:
                  "這個 confirm_token 已經用過，但還查不到它建的工單——可能上一次還在執行中，或上一次失敗了。" +
                  "請先用 list_work_orders（搜尋檔名）確認有沒有建成，確定沒有再重新取得 confirm_token，避免重複建單。",
              };
            },
          };
        }
      )
  );
}
