import { isGeneratedPrintFilePath } from "@/lib/upload/path";

/**
 * 每日孤兒檔清理：print-files bucket 裡沒有任何工單參照的印刷檔原檔／自動縮圖。
 * 來源：從網址建單（MCP）或客人直傳時，檔案已存好但流程在建工單前被中斷（逾時、斷線）。
 *
 * 安全設計（多層，任何一層不過就不刪）：
 *  1. 列舉在 DB 端（list_orphan_print_files）：只列建立超過 24 小時、路徑格式正確、沒被 work_orders 參照的物件；
 *     work_orders 是空表時回空。上傳票券效期 1 小時，24 小時後不可能再有工單去參照它。
 *  2. 這裡再用同一組路徑規則檢查一次（DB 端規則若被改壞，TS 端仍擋）。
 *  3. 每次最多刪 MAX_DELETE_PER_RUN 個；更多的留給隔天，避免一次大量誤刪。
 *  4. dryRun 只回報不刪。
 */

export const ORPHAN_MIN_AGE_HOURS = 24;
export const MAX_DELETE_PER_RUN = 200;
const REMOVE_CHUNK = 100;

const AUTO_THUMBNAIL_PATH_RE = /^thumbs\/[0-9a-f-]{36}-auto-[0-9A-Za-z-]+\.jpg$/;

export function isCleanablePath(path: string): boolean {
  return isGeneratedPrintFilePath(path) || (typeof path === "string" && AUTO_THUMBNAIL_PATH_RE.test(path));
}

export type OrphanCandidate = { name: string; created_at: string; size: number | null };

export type OrphanCleanupDeps = {
  listOrphans: (olderThanHours: number, limit: number) => Promise<OrphanCandidate[]>;
  removeObjects: (paths: string[]) => Promise<{ removed: string[]; error?: string }>;
  audit: (entry: { summary: string; diff: Record<string, unknown> }) => Promise<void>;
  now?: () => number;
};

export type OrphanCleanupResult = {
  dryRun: boolean;
  found: number;
  skipped: number;
  removed: number;
  bytes: number;
  errors: string[];
  paths: string[];
};

export async function runOrphanCleanup(deps: OrphanCleanupDeps, opts: { dryRun?: boolean } = {}): Promise<OrphanCleanupResult> {
  const dryRun = Boolean(opts.dryRun);
  const now = deps.now ?? Date.now;
  const minAgeMs = ORPHAN_MIN_AGE_HOURS * 3600 * 1000;

  const candidates = await deps.listOrphans(ORPHAN_MIN_AGE_HOURS, MAX_DELETE_PER_RUN);
  const safe = candidates
    .filter((c) => isCleanablePath(c.name))
    .filter((c) => {
      const t = Date.parse(c.created_at);
      return Number.isFinite(t) && now() - t >= minAgeMs;
    })
    .slice(0, MAX_DELETE_PER_RUN);

  const result: OrphanCleanupResult = {
    dryRun,
    found: candidates.length,
    skipped: candidates.length - safe.length,
    removed: 0,
    bytes: 0,
    errors: [],
    paths: safe.map((c) => c.name),
  };
  if (dryRun || safe.length === 0) return result;

  const sizeOf = new Map(safe.map((c) => [c.name, c.size ?? 0]));
  const removedPaths: string[] = [];
  for (let i = 0; i < safe.length; i += REMOVE_CHUNK) {
    const chunk = safe.slice(i, i + REMOVE_CHUNK).map((c) => c.name);
    try {
      const r = await deps.removeObjects(chunk);
      removedPaths.push(...r.removed);
      if (r.error) result.errors.push(r.error);
    } catch (err) {
      result.errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  result.removed = removedPaths.length;
  result.bytes = removedPaths.reduce((s, p) => s + (sizeOf.get(p) ?? 0), 0);
  result.paths = removedPaths;

  if (result.removed > 0 || result.errors.length > 0) {
    try {
      await deps.audit({
        summary: `每日孤兒檔清理：刪除 ${result.removed} 個（${(result.bytes / 1024 / 1024).toFixed(1)} MB）${result.errors.length ? `，${result.errors.length} 個錯誤` : ""}`,
        diff: { removed: removedPaths, errors: result.errors, skipped: result.skipped },
      });
    } catch (err) {
      result.errors.push(`audit: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
