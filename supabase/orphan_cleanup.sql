-- 每日孤兒檔清理（/api/cron/orphan-cleanup）用的列舉函式。
-- 列出 print-files bucket 裡「沒有任何工單參照」且建立超過 p_older_than_hours 小時的物件，只限兩種路徑：
--   1. 印刷檔原檔 orders/<yyyymm>/<10 hex>-<安全檔名>（lib/upload/path.ts newPrintFilePath）
--   2. 自動縮圖  thumbs/<uuid>-auto-<lease>.jpg（lib/storage.ts AUTO_THUMBNAIL_PATH_RE）
-- 人工補圖（thumbs/*-manual-*）與其他任何路徑永遠不列。參照判斷 = work_orders.storage_path / thumbnail_path
-- （含 is_demo 列，示範單的檔也不刪）。同一條 SQL 內 join，不會有「讀到一半工單表」的問題；
-- 保險：work_orders 沒有任何非示範單（is_demo=false）時回空（避免表被清空／權限壞掉時把整個 bucket 當孤兒）。
-- 只列不刪：刪除一律走 Storage API（storage.objects 不可用 SQL 刪）。
create or replace function public.list_orphan_print_files(
  p_older_than_hours integer default 24,
  p_limit integer default 200
)
returns table (name text, created_at timestamptz, size bigint)
language sql
stable
security definer
set search_path = public, storage
as $$
  select o.name, o.created_at, nullif(o.metadata->>'size', '')::bigint
  from storage.objects o
  where o.bucket_id = 'print-files'
    and exists (select 1 from public.work_orders where is_demo = false)
    and o.created_at < now() - make_interval(hours => greatest(p_older_than_hours, 24))
    and (
      o.name ~ '^orders/[0-9]{6}/[0-9a-f]{10}-[A-Za-z0-9._-]{1,80}$'
      or o.name ~ '^thumbs/[0-9a-f-]{36}-auto-[0-9A-Za-z-]+\.jpg$'
    )
    and not exists (select 1 from public.work_orders w where w.storage_path = o.name)
    and not exists (select 1 from public.work_orders w where w.thumbnail_path = o.name)
  order by o.created_at
  limit least(greatest(p_limit, 1), 500);
$$;

revoke all on function public.list_orphan_print_files(integer, integer) from public, anon, authenticated;
grant execute on function public.list_orphan_print_files(integer, integer) to service_role;
