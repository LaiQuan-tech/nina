-- Nina 收稿：.ai／.cdr／.pdf 收檔後的自動檔案預檢結果（lib/preflight）。冪等，可重複執行。
-- 縮圖 job（lib/thumbnail/job.ts）下載原檔後順手跑預檢，只 update 這一欄（不碰 thumbnail_*）。
-- null＝未檢查（舊單、非 ai/cdr/pdf、或預檢寫入失敗）。格式見 lib/preflight/types.ts PreflightResult：
--   { v:1, status:'ok'|'warn'|'error'|'unsupported', kind, app?, appVersion?, pages?, trimMm?, mediaMm?,
--     bleedMm?, colorSpaces?, spotColors?, fontsNotEmbedded?, issues:[{level,code,message}], checkedAt }
-- RLS 沿用 work_orders 既有設定（service_role 專用）。

alter table public.work_orders add column if not exists preflight jsonb;

comment on column public.work_orders.preflight is
  '檔案預檢結果（lib/preflight/types.ts PreflightResult）；null＝未檢查';
