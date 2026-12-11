-- Nina 遠端 MCP（讓 AI 透過 OAuth 以管理員身分操作後台）所需結構。冪等、全為新增。
-- 2026-12-11 已用 Management API 套用正式庫。RLS 開、0 policy（只有 service_role 讀寫）。

-- ── 誰可以授權 AI 連線 ＋ 撤銷版號 ──
alter table public.admin_users
  add column if not exists mcp_allowed     boolean not null default false,
  add column if not exists mcp_oauth_epoch integer not null default 0;

do $$ begin
  alter table public.admin_users
    add constraint admin_users_mcp_oauth_epoch_nonneg check (mcp_oauth_epoch >= 0);
exception when duplicate_object then null; end $$;

-- 版號只能變大；停用帳號、拿掉授權資格、改密碼時自動 +1（之後重新啟用，舊 token 也不會復活）。
create or replace function public.admin_users_mcp_epoch_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.mcp_oauth_epoch < old.mcp_oauth_epoch then
    raise exception 'mcp_oauth_epoch cannot decrease (% -> %)', old.mcp_oauth_epoch, new.mcp_oauth_epoch;
  end if;
  if (old.active and not new.active)
     or (old.mcp_allowed and not new.mcp_allowed)
     or (new.password_hash is distinct from old.password_hash) then
    new.mcp_oauth_epoch := greatest(new.mcp_oauth_epoch, old.mcp_oauth_epoch + 1);
  end if;
  return new;
end $$;
drop trigger if exists trg_admin_users_mcp_epoch on public.admin_users;
create trigger trg_admin_users_mcp_epoch
  before update on public.admin_users
  for each row execute function public.admin_users_mcp_epoch_guard();

-- 一鍵撤銷：原子 +1。
create or replace function public.bump_admin_mcp_epoch(p_admin_id uuid)
returns integer language sql security invoker set search_path = public as $$
  update public.admin_users set mcp_oauth_epoch = mcp_oauth_epoch + 1
   where id = p_admin_id returning mcp_oauth_epoch;
$$;
revoke all on function public.bump_admin_mcp_epoch(uuid) from public, anon, authenticated;
grant execute on function public.bump_admin_mcp_epoch(uuid) to service_role;
revoke all on function public.admin_users_mcp_epoch_guard() from public, anon, authenticated;

-- ── 稽核（只能新增）──
create table if not exists public.audit_log (
  id           bigint generated always as identity primary key,
  actor_id     uuid references public.admin_users (id) on delete set null,
  actor_email  text,
  actor_role   text not null default 'admin' check (actor_role in ('admin', 'mcp', 'system')),
  mcp_client   text,
  action       text not null,
  entity       text not null,
  entity_id    text,
  summary      text not null,
  diff         jsonb,
  created_at   timestamptz not null default now()
);
alter table public.audit_log enable row level security;
revoke all on table public.audit_log from anon, authenticated;
create index if not exists audit_log_created_idx on public.audit_log (created_at desc);
create index if not exists audit_log_entity_idx  on public.audit_log (entity, entity_id, created_at desc);
create index if not exists audit_log_action_idx  on public.audit_log (action, created_at desc);
create index if not exists audit_log_actor_idx   on public.audit_log (actor_id, created_at desc);

create or replace function public.audit_log_append_only()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' and old.actor_id is not null and new.actor_id is null
     and (to_jsonb(new) - 'actor_id') = (to_jsonb(old) - 'actor_id') then
    return new;   -- 只允許管理員帳號被刪時 FK 自動 set null
  end if;
  raise exception 'audit_log is append-only';
end $$;
drop trigger if exists trg_audit_log_append_only on public.audit_log;
create trigger trg_audit_log_append_only before update or delete on public.audit_log
  for each row execute function public.audit_log_append_only();
revoke all on function public.audit_log_append_only() from public, anon, authenticated;

-- ── OAuth 授權碼只能用一次（跨 instance）──
create table if not exists public.mcp_oauth_used_codes (
  jti text primary key,
  expires_at timestamptz not null
);
create index if not exists mcp_oauth_used_codes_exp_idx on public.mcp_oauth_used_codes (expires_at);
alter table public.mcp_oauth_used_codes enable row level security;
revoke all on table public.mcp_oauth_used_codes from anon, authenticated;
