import { z } from "zod";
import { progressLabel } from "@/lib/members";
import { STATION_LABELS, type StationKey } from "@/lib/workOrder/barcode";
import { aiEventName } from "../actor";
import type { McpDeps } from "../deps";
import { CONFIRM_TOKEN_ARG, ORDER_ARG, TWO_STEP_NOTE, twoStep, WRITE_SENSITIVE, type Snapshot } from "../shared";
import { ftpView, stationLabel } from "../views";
import { loadProductionOrder } from "./read";
import type { ToolRegistrar } from "./registrar";

/** 每位管理員每日上限（台北時間午夜重置；從 audit_log 的 mcp.<工具> 筆數計算）。 */
export const DAILY_LIMITS = {
  get_original_file_link: 30,
  retry_ftp_push: 20,
  set_work_order_status: 50,
} as const;

export const ORIGINAL_LINK_SECONDS = 600;

const STATUS_LABEL_NOTE = "open 已收件／in_progress 製作中／done 已完成";

export function registerConfirmTools(server: ToolRegistrar, deps: McpDeps) {
  /* ---------------------------------------------------------- mark_delivered */
  server.registerTool(
    "mark_delivered",
    {
      title: "送貨簽收",
      description:
        "替一張正式工單記「送貨簽收」站別事件（跟現場掃描送貨簽收條碼同一套），工單會變成「已完成」——客人在會員頁會看到已完成。" +
        "回報人記成「你的名字（AI）」。" +
        TWO_STEP_NOTE,
      inputSchema: z.object({ order: ORDER_ARG, confirm_token: CONFIRM_TOKEN_ARG }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(deps, "mark_delivered", { order: args.order }, args.confirm_token, {}, async (): Promise<Snapshot> => {
        const found = await loadProductionOrder(deps, args.order);
        if (!found.ok) return found;
        const order = found.order;
        if (!order.order_no) return { ok: false, error: "這張工單沒有工單編號，無法記錄送貨簽收。" };
        const events = await deps.data.workOrderEvents(order.id, 1000);
        const already = events.some((e) => e.station === "delivered");
        const actor = deps.actor();
        return {
          ok: true,
          ref: `${order.order_no} 送貨簽收`,
          entity: "work_order",
          entityId: order.id,
          state: order.updated_at,
          preview: {
            order_no: order.order_no,
            customer_name: order.customer_name,
            design_name: order.design_name,
            current: { station: stationLabel(order.station), status: progressLabel(order.status) },
            after: { station: STATION_LABELS.delivered, status: progressLabel("done") },
            event_admin_name: aiEventName(actor),
            warnings: [
              "客人在會員頁會看到這張單「已完成」。",
              ...(already ? ["這張工單已經記過送貨簽收，再記一次會標示為重複。"] : []),
            ],
          },
          execute: async () => {
            const r = await deps.data.recordStationScan({
              orderNo: order.order_no as string,
              station: "delivered",
              adminId: actor.adminId,
              adminName: aiEventName(actor),
            });
            if (!r.ok) return { ok: false, error: r.error === "scan_failed" ? "記錄失敗（資料庫暫時異常），請稍後再試。" : `記錄失敗：${r.error}` };
            return {
              ok: true,
              result: {
                station: r.station,
                duplicate: r.duplicate,
                progress: { ...r.progress, status_label: progressLabel(r.progress.status) },
              },
              auditDiff: { duplicate: r.duplicate, progress: r.progress },
            };
          },
        };
      })
  );

  /* ---------------------------------------------------------- set_work_order_status */
  server.registerTool(
    "set_work_order_status",
    {
      title: "手動改工單狀態",
      description:
        `手動覆寫一張正式工單的狀態（${STATUS_LABEL_NOTE}，客人在會員頁看得到），必填原因 note。` +
        "會在站別時間軸補一筆事件（站別沿用目前站別、備註寫明手動改狀態與原因；工單還沒有任何站別時只記稽核）。" +
        "⚠️ 狀態平常由站別掃描自動推算，下一次掃描會依全部事件重算、覆蓋這次的手動設定。" +
        `每位管理員每日上限 ${DAILY_LIMITS.set_work_order_status} 次。` +
        TWO_STEP_NOTE,
      inputSchema: z.object({
        order: ORDER_ARG,
        status: z.enum(["open", "in_progress", "done"]).describe(STATUS_LABEL_NOTE),
        note: z.string().trim().min(2).max(200).describe("為什麼要手動改（會寫進事件備註與稽核）"),
        confirm_token: CONFIRM_TOKEN_ARG,
      }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(
        deps,
        "set_work_order_status",
        { order: args.order, status: args.status, note: args.note },
        args.confirm_token,
        { dailyLimit: DAILY_LIMITS.set_work_order_status },
        async (): Promise<Snapshot> => {
          const found = await loadProductionOrder(deps, args.order);
          if (!found.ok) return found;
          const order = found.order;
          const status = args.status as "open" | "in_progress" | "done";
          if (order.status === status) return { ok: false, error: `這張工單的狀態已經是「${progressLabel(status)}」，不用改。` };
          const actor = deps.actor();
          const station = (order.station as StationKey | null) ?? null;
          const note = `AI 手動改狀態：${progressLabel(order.status)}→${progressLabel(status)}；原因：${args.note}`;
          return {
            ok: true,
            ref: `${order.order_no ?? order.id} 狀態 ${order.status}→${status}`,
            entity: "work_order",
            entityId: order.id,
            state: order.updated_at,
            preview: {
              order_no: order.order_no,
              customer_name: order.customer_name,
              status: { from: order.status, from_label: progressLabel(order.status), to: status, to_label: progressLabel(status) },
              event: station
                ? { station, station_label: STATION_LABELS[station], admin_name: aiEventName(actor), note }
                : "工單還沒有任何站別，不補站別事件（只記稽核）",
              warnings: [
                "客人在會員頁看得到這個狀態。",
                "下一次站別掃描會依全部事件重算狀態，覆蓋這次的手動設定。",
              ],
            },
            execute: async () => {
              const r = await deps.data.updateWorkOrderIfUnchanged(order.id, { status }, order.updated_at);
              if (!r.ok) {
                return {
                  ok: false,
                  error: r.reason === "conflict" ? "工單在確認之後被改過，沒有執行。請重新取得 confirm_token。" : "寫入失敗，狀態沒有被改動。",
                };
              }
              let eventRecorded = false;
              if (station) {
                eventRecorded = await deps.data.insertStationEvent({
                  workOrderId: order.id,
                  station,
                  adminId: actor.adminId,
                  adminName: aiEventName(actor),
                  note,
                });
              }
              return {
                ok: true,
                result: {
                  status,
                  status_label: progressLabel(status),
                  event_recorded: eventRecorded,
                  ...(station && !eventRecorded ? { warning: "狀態已改，但站別事件沒有補上（已記在稽核）。" } : {}),
                },
                auditDiff: { from: order.status, to: status, note: args.note, event_recorded: eventRecorded },
              };
            },
          };
        }
      )
  );

  /* ---------------------------------------------------------- retry_ftp_push */
  server.registerTool(
    "retry_ftp_push",
    {
      title: "重推 NAS",
      description:
        "把一張正式工單的客人印刷檔重新推上美強光 Synology NAS（FTP，跟後台「重推 NAS」按鈕同一套：連續失敗次數歸 0 再推一次；" +
        "這次失敗會維持待推送、交給每日排程繼續重試）。⚠️ 會覆蓋 NAS 上同一路徑的同名檔（同事若在 NAS 上改過那個檔會被蓋掉）。" +
        `每位管理員每日上限 ${DAILY_LIMITS.retry_ftp_push} 次。` +
        TWO_STEP_NOTE,
      inputSchema: z.object({ order: ORDER_ARG, confirm_token: CONFIRM_TOKEN_ARG }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(
        deps,
        "retry_ftp_push",
        { order: args.order },
        args.confirm_token,
        { dailyLimit: DAILY_LIMITS.retry_ftp_push },
        async (): Promise<Snapshot> => {
          const found = await loadProductionOrder(deps, args.order);
          if (!found.ok) return found;
          const order = found.order;
          const row = await deps.data.ftpRow(order.id);
          if (row === undefined) return { ok: false, error: "讀取資料失敗，請稍後再試。" };
          if (!row || row.is_demo) return { ok: false, error: "找不到這張工單（只處理正式資料）。" };
          const path = await deps.data.ftpPreviewPath(order);
          const ftp = ftpView(order);
          return {
            ok: true,
            ref: `${order.order_no ?? order.id} 重推 NAS`,
            entity: "work_order",
            entityId: order.id,
            state: `${order.updated_at}|${order.ftp_status ?? "null"}|${ftp.tries}`,
            preview: {
              order_no: order.order_no,
              file_name: order.file_name,
              customer_name: order.customer_name,
              current: ftp,
              remote_path: path.filePath,
              ftp_configured: path.configured,
              warnings: [
                "會覆蓋 NAS 上同一路徑的同名檔。",
                ...(order.ftp_status === "ok" ? ["這張工單之前已經推送成功，確定要再推一次嗎？"] : []),
                ...(path.configured ? [] : ["這個環境沒有設定 FTP 連線資訊，執行一定會失敗。"]),
              ],
            },
            execute: async () => {
              const out = await deps.data.retryFtp(row);
              if (out.result === "ok") {
                return { ok: true, result: { ftp_status: "ok", remote_path: out.remotePath }, auditDiff: { ftp_status: "ok" } };
              }
              if (out.result === "skipped") return { ok: false, error: "這是 demo 展示資料，已拒絕。" };
              return {
                ok: false,
                error: `推送失敗（${out.error}）。狀態：${out.ftp_status}，連續失敗 ${out.tries} 次${
                  out.ftp_status === "pending" ? "，每日排程會繼續重試" : ""
                }。`,
              };
            },
          };
        }
      )
  );

  /* ---------------------------------------------------------- get_original_file_link */
  server.registerTool(
    "get_original_file_link",
    {
      title: "客人原檔下載連結",
      description:
        `產生一張正式工單的客人原始印刷檔 ${ORIGINAL_LINK_SECONDS / 60} 分鐘有效的下載網址。⚠️ 這是客人的機密原檔，` +
        "任何拿到網址的人在效期內都能下載，請只給需要的人。" +
        `每位管理員每日上限 ${DAILY_LIMITS.get_original_file_link} 次。稽核只記檔案路徑，不記網址。` +
        TWO_STEP_NOTE,
      inputSchema: z.object({ order: ORDER_ARG, confirm_token: CONFIRM_TOKEN_ARG }),
      annotations: WRITE_SENSITIVE,
    },
    async (args) =>
      twoStep(
        deps,
        "get_original_file_link",
        { order: args.order },
        args.confirm_token,
        { dailyLimit: DAILY_LIMITS.get_original_file_link },
        async (): Promise<Snapshot> => {
          const found = await loadProductionOrder(deps, args.order);
          if (!found.ok) return found;
          const order = found.order;
          if (!order.storage_path) return { ok: false, error: "這張工單沒有原始檔。" };
          return {
            ok: true,
            ref: `${order.order_no ?? order.id} 原檔下載連結`,
            entity: "work_order",
            entityId: order.id,
            state: order.storage_path,
            preview: {
              order_no: order.order_no,
              file_name: order.file_name,
              customer_name: order.customer_name,
              link_valid_minutes: ORIGINAL_LINK_SECONDS / 60,
              warnings: ["這是客人的機密原檔；網址在效期內任何人都能下載。"],
            },
            execute: async () => {
              const url = await deps.data.signOriginal(order.storage_path, order.file_name, ORIGINAL_LINK_SECONDS);
              if (!url) return { ok: false, error: "產生下載網址失敗（檔案可能不存在），請稍後再試。" };
              return {
                ok: true,
                result: {
                  file_name: order.file_name,
                  download_url: url,
                  expires_in_seconds: ORIGINAL_LINK_SECONDS,
                  expires_at: new Date(deps.now().getTime() + ORIGINAL_LINK_SECONDS * 1000).toISOString(),
                },
                // 🔴 只記路徑與效期，絕不記網址（網址本身就是 bearer 憑證）
                auditDiff: { storage_path: order.storage_path, expires_in_seconds: ORIGINAL_LINK_SECONDS },
              };
            },
          };
        }
      )
  );
}
