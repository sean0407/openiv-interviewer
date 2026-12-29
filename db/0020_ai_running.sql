-- 同時送出 AI（CONTRACT.md「同時送出」）：每一次送出前先在這裡佔一個位子，對方回完、費用記好才還，同一家才不會一起衝過上限。
-- 也放選公司要用的 iv.my_tax_ids（「開放前檢查補的」）。
-- 在 0011 之後套用：用到它的 iv.ai_state。換掉 0002 的稽核讀取規則：中間的檔案若也改過，要先合在一起。
-- 只加東西，舊版網站照常能用。先套這個檔，再上新版網站；回復檔是 db/rollback/0020_ai_running.sql，要比 0011 先回復。
set local role iv_owner;
-- 外鍵要鎖成員表，規則要鎖稽核。等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';

create table iv.ai_running (
  -- 網站自己產生的，一次送出一個
  id uuid primary key,
  tenant_id uuid not null,
  account_id uuid not null,
  at timestamptz not null default clock_timestamp(),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id) on delete cascade
);
create index on iv.ai_running (tenant_id, account_id);
-- 沒有任何規則，也不給 iv_app 權限：只能經過下面兩個函式
alter table iv.ai_running enable row level security;
create trigger log_change after insert or update or delete on iv.ai_running for each row execute function iv.log_change();
-- 和 AI 用量一樣不給管理員看：看得出誰、什麼時候在用 AI
alter policy see on iv.audit using (tenant_id = iv.tenant() and iv.is_admin()
  and case split_part(action, '.', 1) when 'ai_usage' then false when 'ai_running' then false
    when 'scores' then not iv.blind(split_part(target, ':', 1)::uuid) when 'ai_scores' then not iv.blind(split_part(target, ':', 1)::uuid) else true end);

-- 佔一個位子：on 才有佔到。limit、stopped 和 iv.ai_state 一樣；busy 是等別的回完再試；不是啟用中的成員是 null
create function iv.ai_start(p_run uuid) returns text language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
-- 一次最久 3 分鐘：超過 4 分鐘的是程式中途停掉，沒有人會來還
declare v_limit bigint; v_state text; v_n integer; v_lost timestamptz;
begin
  if not iv.member() then return null; end if;
  -- 同一家一個一個來，下面的數字才算得準
  select ai_limit_micro_usd into v_limit from iv.tenants where id = iv.tenant() for no key update;
  if p_run is null or exists (select 1 from iv.ai_running where id = p_run) then raise exception 'refused'; end if;
  -- 先數位子再看用量：記費用和還位子不用排這個隊，都是先記再還。反過來的話，剛記好又還掉的那一個兩邊都看不到，會多送
  v_lost := clock_timestamp() - interval '4 minutes';
  select count(*) into v_n from iv.ai_running where tenant_id = iv.tenant() and at > v_lost;
  -- 等鎖的時候可能剛被停用、停止或用完，所以現在才問
  v_state := iv.ai_state();
  if v_state is distinct from 'on' then return v_state; end if;
  -- 還不知道花多少的，每個先算 0.2 美元。沒有別的在跑就可以送：上限很小的公司才用得到
  if v_n >= 10 or (v_n > 0 and iv.ai_used(iv.tenant(), true) + v_n * 200000 >= v_limit) then return 'busy'; end if;
  delete from iv.ai_running where tenant_id = iv.tenant() and at <= v_lost;
  insert into iv.ai_running (id, tenant_id, account_id) values (p_run, iv.tenant(), iv.me());
  return 'on';
end $$;
-- 還自己的那一個。不看 active：送出之後才被停用或停權的也要還。已經還了、不是自己的，什麼都不做
create function iv.ai_done(p_run uuid) returns void language sql security definer set search_path = pg_catalog, pg_temp as $$
  delete from iv.ai_running where id = p_run and tenant_id = iv.tenant() and account_id = iv.me() $$;

-- 選公司時分辨同名的：自己所在、使用中的公司（iv.my_tenants），加上停止使用頁列得出來的（iv.leave_companies，停權的也有）。沒有登記是 null
create function iv.my_tax_ids() returns table (tenant_id uuid, tax_id text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.id, t.tax_id from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.account_id = iv.me() and m.active and (t.status = 'active' or t.id in (select c.tenant_id from iv.leave_companies() c)) $$;

revoke all on function iv.ai_start(uuid), iv.ai_done(uuid), iv.my_tax_ids() from public;
grant execute on function iv.ai_start(uuid), iv.ai_done(uuid), iv.my_tax_ids() to iv_app;
reset role;
