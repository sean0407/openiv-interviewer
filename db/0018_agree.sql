-- 公司的人同意了哪一版說明與條款（CONTRACT.md「使用者的說明與條款」）。只記誰、哪一種、哪一版、什麼時候，不記 IP、瀏覽器、姓名、Email。
-- 要不要擋由網站判斷（core/legal.ts）：現在是哪一版寫在程式裡，資料庫不知道。
set local role iv_owner;
-- 外鍵要鎖成員表。等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';

create table iv.agreements (
  tenant_id uuid not null,
  account_id uuid not null,
  -- user：自己看過；company：管理員代表公司
  kind text not null check (kind in ('user', 'company')),
  version text not null check (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  at timestamptz not null default now(),
  primary key (tenant_id, account_id, kind, version),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id) on delete cascade
);
-- 沒有任何規則，也不給 iv_app 權限：只能經過下面兩個函式
alter table iv.agreements enable row level security;
create trigger log_change after insert on iv.agreements for each row execute function iv.log_change();
-- 只能新增。真的刪除公司時（iv.purging）才刪得掉，跟著成員一起。
-- 不共用 0015 的 iv.keep_log：共用的話，這個檔還在時 0015 就回復不了。0015 回復後沒有 iv.purging，刪除一樣會被擋下來
create function iv.keep_agreement() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if iv.purging(old.tenant_id) then return old; end if;
  raise exception 'audit_is_append_only';
end $$;
create trigger no_change before update or truncate on iv.agreements for each statement execute function iv.no_change();
create trigger keep_log before delete on iv.agreements for each row execute function iv.keep_agreement();

-- 記自己的。同一版再記一次什麼都不做，所以連按、同時按都不會錯
create function iv.agree(p_kind text, p_version text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.member() then raise exception 'forbidden'; end if;
  if p_kind is null or p_kind not in ('user', 'company') or p_version is null or p_version !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'refused'; end if;
  if p_kind = 'company' and not iv.is_admin() then raise exception 'forbidden'; end if;
  insert into iv.agreements (tenant_id, account_id, kind, version) values (iv.tenant(), iv.me(), p_kind, p_version) on conflict do nothing;
end $$;
-- 自己與公司各是 yes（這一版）、old（只有別版）、no。公司那一份不看是誰同意的：那位管理員離開或降權也算數。不是啟用中的成員，零列
create function iv.agreed(p_user text, p_company text) returns table (mine text, company text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when bool_or(a.version = p_user) filter (where a.kind = 'user' and a.account_id = iv.me()) then 'yes'
      when count(*) filter (where a.kind = 'user' and a.account_id = iv.me()) > 0 then 'old' else 'no' end,
    case when bool_or(a.version = p_company) filter (where a.kind = 'company') then 'yes'
      when count(*) filter (where a.kind = 'company') > 0 then 'old' else 'no' end
    from iv.agreements a where a.tenant_id = iv.tenant() having iv.member() $$;

revoke all on function iv.keep_agreement(), iv.agree(text, text), iv.agreed(text, text) from public;
grant execute on function iv.agree(text, text), iv.agreed(text, text) to iv_app;
reset role;
