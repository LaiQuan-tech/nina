import { NextResponse } from "next/server";
import { getActiveAdminFromCookies } from "@/lib/admin/adminSession";
import { createAdminSupabase } from "@/lib/supabase";
import { isValidCronSecret } from "@/lib/cron/cronAuth";
import { runOrphanCleanup, type OrphanCandidate } from "@/lib/cron/orphanCleanup";

// Vercel Cron 每日打這支（見 vercel.json），清掉 print-files bucket 裡沒有工單參照、超過 24 小時的
// 印刷檔原檔／自動縮圖（規則與防護見 lib/cron/orphanCleanup.ts、supabase/orphan_cleanup.sql）。
// 認證同 ftp-push：CRON_SECRET 或仍啟用的後台管理員 cookie（cookie＋GET 強制只回報）。?dry=1 只回報不刪。
export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const BUCKET = "print-files";

type Auth = "cron" | "admin" | null;

async function authorize(req: Request): Promise<Auth> {
  if (isValidCronSecret(req.headers.get("authorization"), process.env.CRON_SECRET)) return "cron";
  return (await getActiveAdminFromCookies()).ok ? "admin" : null;
}

async function handle(req: Request) {
  const auth = await authorize(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const db = createAdminSupabase();
  if (!db) return NextResponse.json({ ok: false, error: "db_not_configured" }, { status: 502 });

  // 管理員 cookie 走 GET 一律只回報不刪：跨站連結（SameSite=Lax 會帶 cookie）不能讓管理員在不知情下觸發刪除。
  // 真刪只有 Vercel Cron（CRON_SECRET）或管理員 POST。
  const dryRun = new URL(req.url).searchParams.get("dry") === "1" || (auth === "admin" && req.method !== "POST");

  try {
    const result = await runOrphanCleanup(
      {
        listOrphans: async (olderThanHours, limit) => {
          const { data, error } = await db.rpc("list_orphan_print_files", {
            p_older_than_hours: olderThanHours,
            p_limit: limit,
          });
          if (error) throw new Error(`list_failed: ${error.message}`);
          return (data ?? []) as OrphanCandidate[];
        },
        removeObjects: async (paths) => {
          const { data, error } = await db.storage.from(BUCKET).remove(paths);
          const removed = (data ?? []).map((o: { name: string }) => o.name).filter((n) => paths.includes(n));
          return { removed, error: error?.message };
        },
        audit: async ({ summary, diff }) => {
          const { error } = await db.from("audit_log").insert({
            actor_role: "system",
            action: "storage.orphan_cleanup",
            entity: "storage",
            entity_id: BUCKET,
            summary,
            diff,
          });
          if (error) throw new Error(error.message);
        },
      },
      { dryRun }
    );
    if (result.errors.length) console.error("[cron/orphan-cleanup] errors:", result.errors);
    return NextResponse.json({ ok: result.errors.length === 0, ...result });
  } catch (err) {
    console.error("[cron/orphan-cleanup] failed:", err);
    return NextResponse.json({ ok: false, error: "cleanup_failed" }, { status: 502 });
  }
}

// Vercel Cron 一律用 GET 觸發；POST 留給手動測試。
export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
