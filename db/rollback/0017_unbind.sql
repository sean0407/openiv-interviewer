-- 回復 db/0017_unbind.sql，在單一交易裡執行。不會自動套用：程式只看 db/ 這一層。要比 0011 先回復。
-- 解除過任何人就拒絕：紀錄不能丟，而且回復之後，解除時登出的瀏覽器在 12 小時內又能用。
-- 裝過還原紀錄的資料庫，回復之後要換回 0017 之前的程式，再執行 node scripts/restore.ts install：新版的會用到已經不在的欄位，裝不上去。
-- 先把網站換回不用 login_key 的版本，再執行。最後把 public.migrations 裡 0017_unbind.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
lock table iv.accounts, iv.ops_log in access exclusive mode;
do $$ begin
  if exists (select 1 from iv.ops_log where action = 'member.unbind') or exists (select 1 from iv.accounts where unbound_at is not null) then raise exception 'ops_log_exist'; end if;
end $$;
drop function iv.ops_unbind(uuid, text, boolean), iv.login_key(uuid);
-- 換回 0011 的樣子，一字不差
create or replace function iv.ops_people(p_run uuid, p_key text) returns table (account uuid, name text, email text, is_admin boolean, can_hire boolean, active boolean, stopped boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare l iv.ops_log := iv.ops_use(p_run, array['company', 'company.reveal', 'member.stop', 'member.start'], p_key); v_full boolean := l.action = 'company.reveal';
begin
  return query select m.account_id, case when t.status not in ('active', 'suspended') then null when v_full then m.name else iv.ops_mask(m.name) end, case when t.status not in ('active', 'suspended') then null when v_full then m.email else iv.ops_mask(m.email) end, m.is_admin, m.can_hire, m.active, m.ops_was_active is not null
    from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.tenant_id = iv.ops_company_of(split_part(p_key, '/', 1)) and (p_key !~ '/' or m.account_id::text = lower(split_part(p_key, '/', 2)))
    order by m.is_admin desc, m.created_at, m.account_id;
end $$;
alter table iv.ops_log drop constraint ops_log_action_check;
alter table iv.ops_log add constraint ops_log_action_check check (action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log',
    'refund', 'company.stop', 'company.start', 'member.stop', 'member.start', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start',
    'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand', 'settle-refund', 'close-deleted'));
create or replace function iv.ops_reasons(p_action text) returns text[] language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log') then array['customer_request', 'investigate', 'security', 'legal', 'other']
    when p_action = 'refund' then array['customer_request', 'duplicate', 'our_error', 'legal', 'other']
    when p_action in ('company.stop', 'member.stop') then array['customer_request', 'abuse', 'security', 'legal', 'other']
    when p_action in ('company.start', 'member.start') then array['customer_request', 'our_error', 'resolved', 'legal', 'other']
    when p_action = 'ai.stop' then array['maintenance', 'cost', 'abuse', 'security', 'legal', 'other']
    when p_action = 'signup.stop' then array['maintenance', 'abuse', 'security', 'legal', 'other']
    when p_action in ('ai.start', 'signup.start') then array['resolved', 'maintenance', 'our_error', 'restored', 'other']
    when p_action = 'invoice-ecpay' then array['barcode_invalid', 'ecpay_checked', 'customer_request', 'our_error', 'other']
    when p_action in ('close-refund', 'set-auth', 'invoice-hand', 'settle-refund', 'close-deleted') then array['ecpay_checked', 'customer_request', 'duplicate', 'our_error', 'restored', 'legal', 'other']
    else array[]::text[] end $$;
alter table iv.accounts drop column login_key, drop column unbound_at;
reset role;
