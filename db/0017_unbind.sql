-- 解除 Google 綁定（CONTRACT.md「解除 Google 綁定」）。換了 Google 帳號或綁錯人時，由營運指令 member-unbind 使用。
-- 在 0011 與 0013 之後套用。這裡換掉 0011 的 iv.ops_reasons 與 iv.ops_people（各只多一個 member.unbind）：中間的檔案若也改過，要先合在一起。
-- 裝過還原紀錄的資料庫，套用之後要用新版程式再執行一次 node scripts/restore.ts install：沒做的話 journal 會停在 old_install，解除不會記進紀錄檔。
-- 先套這個檔，再重新 install，再上新版網站，之後才能用指令：舊版網站不看 login_key，解除了也不會登出。回復檔是 db/rollback/0017_unbind.sql，要比 0011 先回復。
set local role iv_owner;
-- 等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';
lock table iv.accounts, iv.ops_log in access exclusive mode;

-- 登入時記下當時的 login_key，之後每次都比：換了就等於登出。一開始是空的，所以套用時不會有人被登出。
-- 用隨機值，不用流水號：還原之後流水號會倒退，舊的登入又對得上
alter table iv.accounts add column login_key uuid, add column unbound_at timestamptz;
-- 網站讀 login_key 只有這一條路，改不了
create function iv.login_key(p_account uuid) returns uuid language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select login_key from iv.accounts where id = p_account $$;

create or replace function iv.ops_reasons(p_action text) returns text[] language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log') then array['customer_request', 'investigate', 'security', 'legal', 'other']
    when p_action = 'refund' then array['customer_request', 'duplicate', 'our_error', 'legal', 'other']
    when p_action in ('company.stop', 'member.stop') then array['customer_request', 'abuse', 'security', 'legal', 'other']
    when p_action in ('company.start', 'member.start') then array['customer_request', 'our_error', 'resolved', 'legal', 'other']
    when p_action = 'member.unbind' then array['customer_request', 'our_error', 'security', 'restored', 'legal', 'other']
    when p_action = 'ai.stop' then array['maintenance', 'cost', 'abuse', 'security', 'legal', 'other']
    when p_action = 'signup.stop' then array['maintenance', 'abuse', 'security', 'legal', 'other']
    when p_action in ('ai.start', 'signup.start') then array['resolved', 'maintenance', 'our_error', 'restored', 'other']
    when p_action = 'invoice-ecpay' then array['barcode_invalid', 'ecpay_checked', 'customer_request', 'our_error', 'other']
    when p_action in ('close-refund', 'set-auth', 'invoice-hand', 'settle-refund', 'close-deleted') then array['ecpay_checked', 'customer_request', 'duplicate', 'our_error', 'restored', 'legal', 'other']
    else array[]::text[] end $$;
alter table iv.ops_log drop constraint ops_log_action_check;
alter table iv.ops_log add constraint ops_log_action_check check (action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log',
    'refund', 'company.stop', 'company.start', 'member.stop', 'member.start', 'member.unbind', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start',
    'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand', 'settle-refund', 'close-deleted'));
create or replace function iv.ops_people(p_run uuid, p_key text) returns table (account uuid, name text, email text, is_admin boolean, can_hire boolean, active boolean, stopped boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare l iv.ops_log := iv.ops_use(p_run, array['company', 'company.reveal', 'member.stop', 'member.start', 'member.unbind'], p_key); v_full boolean := l.action = 'company.reveal';
begin
  return query select m.account_id, case when t.status not in ('active', 'suspended') then null when v_full then m.name else iv.ops_mask(m.name) end, case when t.status not in ('active', 'suspended') then null when v_full then m.email else iv.ops_mask(m.email) end, m.is_admin, m.can_hire, m.active, m.ops_was_active is not null
    from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.tenant_id = iv.ops_company_of(split_part(p_key, '/', 1)) and (p_key !~ '/' or m.account_id::text = lower(split_part(p_key, '/', 2)))
    order by m.is_admin desc, m.created_at, m.account_id;
end $$;

-- 綁定跟著帳號，不是跟著公司：同一個人在每一家都要重新登入。還有別家公司時要 p_all 才做。
-- 只算使用中與停權的公司：刪除中的本來就沒有人登得進去，它的稽核也正在刪
create function iv.ops_unbind(p_run uuid, p_key text, p_all boolean) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare a iv.accounts; v_tenant uuid := iv.ops_company_of(split_part(p_key, '/', 1)); v_account uuid;
begin
  perform iv.ops_use(p_run, array['member.unbind'], p_key);
  select m.account_id into v_account from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.tenant_id = v_tenant and m.account_id::text = lower(split_part(p_key, '/', 2)) and t.status in ('active', 'suspended');
  if not found then raise exception 'not_found'; end if;
  -- 先鎖公司：正在換電腦憑證的（iv.check_device 也鎖公司）先做完，下面才作廢得到。再鎖帳號：正在登入的先做完
  perform 1 from iv.tenants t where t.id in (select m.tenant_id from iv.memberships m where m.account_id = v_account) order by t.id for no key update;
  select * into a from iv.accounts where id = v_account for update;
  -- 等的時候可能剛被別家公司加入；鎖住帳號之後不會再有新的，所以補鎖一次就齊了
  perform 1 from iv.tenants t where t.id in (select m.tenant_id from iv.memberships m where m.account_id = v_account) order by t.id for no key update;
  if not exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.tenant_id = v_tenant and m.account_id = a.id and t.status in ('active', 'suspended')) then raise exception 'not_found'; end if;
  if a.google_sub is null then raise exception 'ops_same'; end if;
  if p_all is not true and exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.account_id = a.id and m.tenant_id <> v_tenant and t.status in ('active', 'suspended')) then raise exception 'unbind_shared'; end if;
  update iv.accounts set google_sub = null, login_key = gen_random_uuid(), unbound_at = clock_timestamp() where id = a.id;
  update iv.devices set revoked_at = now() where account_id = a.id and revoked_at is null;
  insert into iv.audit (tenant_id, actor, action, target)
    select m.tenant_id, null, 'memberships.unbind', a.id::text from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.account_id = a.id and t.status in ('active', 'suspended') order by m.tenant_id;
  perform iv.ops_end(p_run, 'done');
end $$;

revoke all on function iv.login_key(uuid), iv.ops_unbind(uuid, text, boolean) from public;
grant execute on function iv.login_key(uuid) to iv_app;
grant execute on function iv.ops_unbind(uuid, text, boolean) to iv_ops;
reset role;
