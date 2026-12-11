import { NextResponse } from "next/server";
import { authorizeAdminRequest } from "@/lib/admin/adminRequest";
import { attemptFtpPush, readFtpRow } from "@/lib/ftp/push";

// 手動重推可能要等一次完整 FTP 連線＋上傳（見 lib/ftp/push.ts 的 20s 連線逾時），
// 沿用縮圖端點的慣例給足 60s（見 app/api/admin/order/[id]/thumbnail/route.ts）。
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST → 後台「重推 NAS」按鈕：tries 歸 0、標回 pending（即使這次同步呼叫逾時或連線中斷，下一輪 Cron
 * 還是會撿到這筆繼續重試），接著當場同步推一次——手動觸發要讓人立刻在畫面上看到成敗。
 * 狀態機與收檔背景推、Cron、MCP 共用 lib/ftp/push.ts 的 attemptFtpPush（2026-12-11 收斂；以前這裡失敗
 * 直接標 failed、tries=1，Cron 之後就不再自動重試）。現在失敗＝tries 1、維持 pending，Cron 會接著重試。
 */
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const auth = await authorizeAdminRequest(req);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });

  const row = await readFtpRow(params.id);
  if (row === undefined) return NextResponse.json({ ok: false, error: "db_unavailable" }, { status: 502 });
  if (!row) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  if (row.is_demo) {
    return NextResponse.json({ ok: false, error: "demo_read_only" }, { status: 403 });
  }

  const outcome = await attemptFtpPush(row, { resetTries: true });
  if (outcome.result === "ok") return NextResponse.json({ ok: true, ftp_status: "ok" });
  if (outcome.result === "skipped") {
    return NextResponse.json({ ok: false, error: "demo_read_only" }, { status: 403 });
  }
  return NextResponse.json(
    { ok: false, ftp_status: outcome.ftp_status, error: outcome.error },
    { status: 502 }
  );
}
