-- 回復 db/0019_tax.sql，在單一交易裡執行。不會自動套用：程式只看 db/ 這一層。要比 0017 先回復。
-- 取消或改過任何一家的統編就拒絕：紀錄不能丟，而且回復之後，保留的統編誰都搶得走。
-- 裝過還原紀錄的資料庫，回復之後要換回 0019 之前的程式，再執行 node scripts/restore.ts install：新版的會用到已經不在的資料表，裝不上去。
-- 先把網站換回不用 iv.tax_lost 的版本，再執行。最後把 public.migrations 裡 0019_tax.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
lock table iv.tenants, iv.ops_log, iv.tax_claims, iv.tax_redo in access exclusive mode;
do $$ begin
  if exists (select 1 from iv.ops_log where action like 'tax.%') or exists (select 1 from iv.tax_claims) or exists (select 1 from iv.tax_redo) then raise exception 'ops_log_exist'; end if;
end $$;
drop trigger tax_forget on iv.tenants;
drop trigger tax_wait on iv.tenants;
drop function iv.ops_tax(uuid, text), iv.tax_wait(), iv.tax_open(), iv.tax_doubt(uuid), iv.tax_ready(uuid), iv.tax_mended(iv.tax_redo), iv.tax_turn(uuid, text, text), iv.tax_redone(uuid, uuid, uuid), iv.ops_tax_left(uuid), iv.ops_tax_release(uuid, text, text, text, uuid), iv.ops_tax_set(uuid, text, text, uuid), iv.tax_change(uuid, text), iv.tax_close(uuid), iv.tax_forget(), iv.tax_lost(), iv.tax_held(uuid, text);
-- 換回 0006、0011、0015、0017 的樣子，一字不差
create or replace function iv.pay_draft(p_plan text, p_carrier text, p_barcode text, p_tax_id text, p_buyer_name text, p_now timestamptz, out v_credits integer, out v_amount integer, out v_tax text, out v_buyer text)
language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.is_admin() then raise exception 'forbidden'; end if;
  select x.credits, x.amount into v_credits, v_amount from iv.pay_plan(p_plan) x;
  if not found then raise exception 'bad_plan'; end if;
  if (p_carrier = 'ecpay' or (p_carrier = 'mobile' and p_barcode ~ '^/[0-9A-Z+.-]{7}$')) is not true then raise exception 'bad_carrier'; end if;
  select tax_id, case when tax_id is not null then iv.pay_buyer(name) end into v_tax, v_buyer from iv.tenants where id = iv.tenant() for no key update;
  -- 等鎖的時候可能剛被停用
  if not iv.is_admin() then raise exception 'forbidden'; end if;
  v_tax := coalesce(v_tax, iv.plain(p_tax_id));
  if not iv.tax_id_ok(v_tax) then raise exception 'bad_tax_id'; end if;
  v_buyer := coalesce(v_buyer, iv.pay_buyer(p_buyer_name));
  if v_buyer is null then raise exception 'bad_buyer_name'; end if;
  -- 綠界的發票 Email 最多 80 字，等付了錢才發現就開不出來
  if (select length(email) from iv.memberships where tenant_id = iv.tenant() and account_id = iv.me()) > 80 then raise exception 'buyer_email_too_long'; end if;
  -- 每一張沒付的都要一直去問綠界；一直按會拖到別家公司。待付款只算一小時內的，不會被放著沒付的卡住一天；
  -- 失敗、逾時的還要回頭查 7 天，所以 24 小時內沒付成的合計也有上限
  if (select count(*) from iv.pay_orders where tenant_id = iv.tenant() and status = 'pending' and created_at > p_now - interval '1 hour') >= 5
    or (select count(*) from iv.pay_orders where tenant_id = iv.tenant() and status in ('pending', 'failed', 'expired') and created_at > p_now - interval '24 hours') >= 20 then raise exception 'too_many_orders'; end if;
  -- 排程停了，漏掉的通知補不回、發票也不會開，所以不收新的錢
  if not exists (select 1 from iv.pay_state where swept_at >= p_now - interval '60 minutes') then raise exception 'pay_stopped'; end if;
end $$;
create or replace function iv.pay_invoice_next(p_now timestamptz) returns table (order_id uuid, work text, relate_no text, tries integer, number text, issued_at timestamptz,
  plan text, credits integer, amount integer, tax_id text, buyer_name text, carrier text, barcode text, email text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare o iv.pay_orders; i iv.pay_invoices;
begin
  if exists (select 1 from iv.pay_state s where s.paused_until > p_now) then return; end if;
  -- 訂單也一起鎖：剛好在退款就跳過
  select v.* into i from iv.pay_invoices v join iv.pay_orders p on p.id = v.order_id
    where ((v.status = 'todo' and p.status in ('paid', 'refunded')) or (v.status = 'issued' and p.status = 'refunded'))
      and (v.tried_at is null or v.tried_at <= p_now - interval '10 minutes' * power(2, least(greatest(v.tries, 1) - 1, 4)))
    order by v.tried_at nulls first, p.paid_at limit 1 for no key update of p, v skip locked;
  if not found then return; end if;
  update iv.pay_invoices v set tried_at = p_now, tries = v.tries + 1 where v.order_id = i.order_id returning v.* into i;
  select * into o from iv.pay_orders p where p.id = i.order_id;
  return query select o.id, case o.status when 'paid' then 'issue' else 'cancel' end, i.relate_no, i.tries, i.number, i.issued_at, o.plan, o.credits, o.amount, o.tax_id, o.buyer_name,
    case when i.ecpay_at is null then o.carrier else 'ecpay' end, case when i.ecpay_at is null then o.barcode end,
    (select m.email from iv.memberships m where m.tenant_id = o.tenant_id and m.account_id = o.created_by);
end $$;
create or replace function iv.pay_stuck(p_now timestamptz) returns table (kind text, trade_no text, since timestamptz) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.kind, x.trade_no, x.since from (
    select case when o.auth_no is null or o.auth_bad_at is not null then 'auth' else 'refund' end, o.trade_no, coalesce(o.auth_bad_at, o.refund_at), case when o.auth_bad_at is not null then interval '0' when o.auth_no is null then interval '1 hour' else interval '24 hours' end from iv.pay_orders o where o.status = 'refunding'
    union all
    select 'invoice', o.trade_no, case o.status when 'paid' then o.paid_at else o.refunded_at end, interval '24 hours' from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id
      where (v.status = 'todo' and o.status in ('paid', 'refunded')) or (v.status = 'issued' and o.status = 'refunded')
    union all
    select 'deleted', o.trade_no, o.paid_at, interval '0' from iv.pay_orders o where o.gone_open
  ) x (kind, trade_no, since, wait) where x.since < p_now - x.wait or x.kind = 'deleted' order by x.since $$;
create or replace function iv.leave_ask(p_name text, p_key text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t iv.tenants; v_now timestamptz; v_due timestamptz;
begin
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  select * into t from iv.tenants where id = iv.tenant() for no key update;
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  if iv.leaving(t.id) then raise exception 'leave_asked'; end if;
  if btrim(p_name) is distinct from btrim(t.name) then raise exception 'bad_company_name'; end if;
  -- 沒有密鑰就留不下比對值，之後會重複送試用
  if (length(p_key) >= 32) is not true then raise exception 'refused'; end if;
  v_now := clock_timestamp(); v_due := v_now + interval '7 days';
  insert into iv.leavings (tenant_id, asked_by, asked_at, due_at, mark) values (t.id, iv.me(), v_now, v_due, iv.tax_mark(t.tax_id, p_key));
  return v_due;
end $$;
create or replace function iv.signup_open(p_token text, p_key text default null) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s iv.signups; v_tenant uuid; v_account uuid; v_trial boolean;
begin
  select * into s from iv.signups where token_hash = iv.hash(p_token) for update;
  if not found or s.created_at <= clock_timestamp() - interval '1 hour' then raise exception 'signup_expired'; end if;
  -- 要先於對錯：次數還沒提交，不能說結果
  if s.tried_in = pg_current_xact_id() then raise exception 'signup_same_step'; end if;
  if not s.passed then
    if s.tries >= 5 then raise exception 'signup_tries'; end if;
    raise exception 'bad_code';
  end if;
  -- 同一個統編同時開通：後到的會在這裡等先到的提交
  insert into iv.tenants (name, tax_id) values (s.company, s.tax_id) on conflict (tax_id) do nothing returning id into v_tenant;
  if v_tenant is null then raise exception 'tax_id_taken'; end if;
  -- 已經是別家公司成員的 Email：同一個帳號，登入後自己選公司
  insert into iv.accounts (email) values (s.email) on conflict (email) do nothing;
  select id into v_account from iv.accounts where email = s.email;
  -- 也給招募權限：管理員不能替自己加，只有一個人的公司就永遠開不了職缺。這時還沒有任何應徵者，沒有東西會被繞過
  insert into iv.memberships (tenant_id, account_id, email, name, is_admin, can_hire) values (v_tenant, v_account, s.email, s.name, true, true);
  -- 刪除過的公司用同一個統編回來：照樣開通，但 3 場只送過一次
  v_trial := not exists (select 1 from iv.leavings where done_at is not null and mark = iv.tax_mark(s.tax_id, p_key));
  if v_trial then insert into iv.quota_ledger (tenant_id, kind, amount) values (v_tenant, 'trial', 3); end if;
  insert into iv.audit (tenant_id, actor, action, target, detail) values (v_tenant, v_account, 'tenants.signup', v_tenant::text, '{"changed": []}');
  delete from iv.signups where token_hash = s.token_hash;
  return v_trial;
end $$;
create or replace function iv.ops_switch(p_run uuid, p_name text, p_stop boolean) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_changed boolean;
begin
  perform iv.ops_use(p_run, array[p_name || case when p_stop then '.stop' else '.start' end], p_name);
  insert into iv.ops_switches as s (name, stopped, changed_at, changed_by) values (p_name, p_stop, clock_timestamp(), session_user)
    on conflict (name) do update set stopped = excluded.stopped, changed_at = excluded.changed_at, changed_by = excluded.changed_by where s.stopped <> excluded.stopped;
  v_changed := found;
  perform iv.ops_end(p_run, 'done');
  return v_changed;
end $$;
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
create or replace function iv.ops_end(p_run uuid, p_code text) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
begin
  perform 1 from iv.ops_log l where l.run = p_run and l.code is null and l.who = session_user for update;
  if not found then return false; end if;
  insert into iv.ops_log (run, action, target, code)
    select l.run, l.action, l.target, case when p_code ~ '^[A-Za-z0-9_]{1,40}$' then p_code else 'unavailable' end
      from iv.ops_log l where l.run = p_run and l.code is null and l.who = session_user
    on conflict do nothing;
  return found;
end $$;
drop table iv.tax_claims, iv.tax_redo;
reset role;
