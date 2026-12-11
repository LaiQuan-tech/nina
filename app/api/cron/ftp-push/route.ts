import { NextResponse } from "next/server";
import { getActiveAdminFromCookies } from "@/lib/admin/adminSession";
import { createAdminSupabase } from "@/lib/supabase";
import { attemptFtpPush, FTP_ROW_COLUMNS, type FtpRow } from "@/lib/ftp/push";
import { isValidCronSecret } from "@/lib/cron/cronAuth";

// Vercel Cron 定期打這支（見 vercel.json 的 crons 設定），把 ftp_status='pending' 的工單
// 逐筆推上 NAS；也允許已登入（且帳號仍啟用）的後台管理員直接打這支手動觸發。這支路徑不在 middleware.ts
// 的 /api/admin/* 保護範圍內（matcher 沒收 /api/cron/*），認證邏輯全部自己做。
export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const BATCH_LIMIT = 20;

async function hasValidAdminCookie(): Promise<boolean> {
  // cookie 有效之外還要帳號現在仍啟用（停用的管理員不能再觸發推送）。
  return (await getActiveAdminFromCookies()).ok;
}

async function isAuthorized(req: Request): Promise<boolean> {
  if (isValidCronSecret(req.headers.get("authorization"), process.env.CRON_SECRET)) return true;
  return hasValidAdminCookie();
}

async function handlePendingBatch(req: Request) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const db = createAdminSupabase();
  if (!db) return NextResponse.json({ ok: false, error: "db_not_configured" }, { status: 502 });

  const { data, error } = await db
    .from("work_orders")
    .select(FTP_ROW_COLUMNS)
    .eq("ftp_status", "pending")
    .eq("is_demo", false)
    .order("created_at", { ascending: true })
    .limit(BATCH_LIMIT);

  if (error) {
    console.error("[cron/ftp-push] 撈待推清單失敗:", error.message);
    return NextResponse.json({ ok: false, error: "list_failed" }, { status: 502 });
  }

  // 逐筆推送；狀態機（失敗 tries+1、未達上限維持 pending、達上限才 failed）在 lib/ftp/push.ts 的
  // attemptFtpPush，跟收檔背景推、後台重推、MCP 重推是同一份。單筆失敗不會讓其他筆停擺（它永不 throw）。
  const rows = (data ?? []) as FtpRow[];
  let ok = 0;
  let failed = 0;
  for (const row of rows) {
    const outcome = await attemptFtpPush(row);
    if (outcome.result === "ok") ok++;
    else failed++;
  }

  return NextResponse.json({ processed: rows.length, ok, failed });
}

// Vercel Cron 一律用 GET 觸發；POST 留給手動 curl 測試方便。
export async function GET(req: Request) {
  return handlePendingBatch(req);
}

export async function POST(req: Request) {
  return handlePendingBatch(req);
}
