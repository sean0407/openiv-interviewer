-- 回復 0015_leave.sql，要人手動執行，在單一交易裡。先換回沒有這個功能的網站，並停掉 /leave/sweep 的排程。
-- 已經有公司開始刪或刪完就不能回復（丟 company_deleted）：付款紀錄已經沒有下單的人，舊的規則存不下。只能往前修。
-- 還在 7 天等待中的要求會不見，那些公司恢復正常，要由人告訴他們。
-- 最後把 public.migrations 裡 0015_leave.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
lock table iv.tenants, iv.pay_orders, iv.pay_invoices, iv.quota_ledger, iv.audit in access exclusive mode;
do $$ begin
  if exists (select 1 from iv.tenants where status in ('deleting', 'deleted')) then raise exception 'company_deleted'; end if;
  -- 0016 還在就先回復 0016，不然下面會蓋掉線上會議的同意檢查
  if to_regprocedure('iv.invite_call(text)') is not null then raise exception 'later_first'; end if;
end $$;
drop trigger check_leaving on iv.pay_orders;
drop trigger keep_row on iv.pay_orders;
drop trigger keep_row on iv.pay_invoices;
drop trigger keep_rows on iv.pay_orders;
drop trigger keep_rows on iv.pay_invoices;
create trigger keep_rows before delete or truncate on iv.pay_orders for each statement execute function iv.keep_payment();
create trigger keep_rows before delete or truncate on iv.pay_invoices for each statement execute function iv.keep_payment();
alter table iv.pay_orders alter column created_by set not null;
-- 沒有公司刪過，就不會有刪了才收到的錢
drop function iv.pay_close_deleted(text, boolean, text, timestamptz, text, timestamptz);
create or replace function iv.pay_paid(p_trade_no text, p_amount integer, p_ecpay_no text, p_auth_no text, p_paid_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders;
begin
  perform 1 from iv.tenants where id = (select tenant_id from iv.pay_orders where trade_no = p_trade_no) for no key update;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found or p_amount is distinct from o.amount or p_ecpay_no is null or p_paid_at is null
    or (o.ecpay_no is not null and o.ecpay_no <> p_ecpay_no) then raise exception 'pay_mismatch'; end if;
  if o.status in ('paid', 'refunding', 'refunded') then
    if o.auth_no is null and p_auth_no is not null then update iv.pay_orders set auth_no = p_auth_no where id = o.id; end if;
    return false;
  end if;
  update iv.pay_orders set status = 'paid', ecpay_no = p_ecpay_no, auth_no = p_auth_no, paid_at = p_paid_at, tried_at = null where id = o.id;
  insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values (o.tenant_id, 'purchase', o.credits, o.id);
  insert into iv.pay_invoices (order_id, tenant_id, relate_no) values (o.id, o.tenant_id, o.trade_no);
  return true;
end $$;
create or replace function iv.pay_stuck(p_now timestamptz) returns table (kind text, trade_no text, since timestamptz) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.kind, x.trade_no, x.since from (
    select case when o.auth_no is null or o.auth_bad_at is not null then 'auth' else 'refund' end, o.trade_no, coalesce(o.auth_bad_at, o.refund_at), case when o.auth_bad_at is not null then interval '0' when o.auth_no is null then interval '1 hour' else interval '24 hours' end from iv.pay_orders o where o.status = 'refunding'
    union all
    select 'invoice', o.trade_no, case o.status when 'paid' then o.paid_at else o.refunded_at end, interval '24 hours' from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id
      where (v.status = 'todo' and o.status in ('paid', 'refunded')) or (v.status = 'issued' and o.status = 'refunded')
  ) x (kind, trade_no, since, wait) where x.since < p_now - x.wait order by x.since $$;
alter table iv.pay_orders drop column gone_open;
drop trigger keep_log on iv.audit;
drop trigger no_change on iv.audit;
create trigger no_change before update or delete on iv.audit for each statement execute function iv.no_change();
drop trigger keep_log on iv.quota_ledger;
drop trigger no_change on iv.quota_ledger;
create trigger no_change before update or delete or truncate on iv.quota_ledger for each statement execute function iv.no_change();
drop trigger keep_deleted on iv.tenants;
alter table iv.tenants drop constraint tenants_status_check, add constraint tenants_status_check check (status in ('active', 'suspended'));
create or replace function iv.check_standard() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then raise exception 'standard_not_draft'; end if;
    return new;
  end if;
  if old.status = 'final' then raise exception 'standard_final'; end if;
  if tg_op = 'DELETE' then return old; end if;
  if new.status = 'final' and (select count(*) from iv.skills where standard_id = new.id) not between 4 and 6 then raise exception 'bad_skill_count'; end if;
  return new;
end $$;
create or replace function iv.check_skill() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s record;
begin
  if tg_op = 'INSERT' and iv.from_site() and not iv.leads_standard(new.standard_id) then raise exception 'forbidden'; end if;
  for s in select status from iv.standards
    where id in (case when tg_op <> 'INSERT' then old.standard_id end, case when tg_op <> 'DELETE' then new.standard_id end)
    order by id for no key update
  loop
    if s.status = 'final' then raise exception 'standard_final'; end if;
  end loop;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create or replace function iv.check_notice() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if old.published_at is not null then raise exception 'notice_published'; end if;
  if tg_op = 'DELETE' then return old; end if;
  if new.published_at is not null and iv.from_site() then new.published_at := now(); end if;
  return new;
end $$;
create or replace function iv.keep_lead() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.jobs where id = old.job_id for no key update;
  if old.lead and not iv.has_lead(old.job_id) then raise exception 'last_lead'; end if;
  return null;
end $$;
create or replace function iv.keep_payment() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
declare o jsonb; n jsonb; k text;
begin
  if tg_op <> 'UPDATE' then raise exception 'append_only'; end if;
  o := to_jsonb(old); n := to_jsonb(new);
  -- 訂單的 id 才要比：發票的 id 是算出來的，這時還沒有值
  if tg_table_name = 'pay_orders' and o -> 'id' is distinct from n -> 'id' then raise exception 'append_only'; end if;
  foreach k in array array['order_id', 'tenant_id', 'trade_no', 'plan', 'credits', 'amount', 'tax_id', 'buyer_name', 'carrier', 'created_by', 'created_at', 'relate_no'] loop
    if o -> k is distinct from n -> k then raise exception 'append_only'; end if;
  end loop;
  foreach k in array array['ecpay_no', 'number', 'issued_at'] loop
    if o ->> k is not null and o -> k is distinct from n -> k then raise exception 'append_only'; end if;
  end loop;
  if o ->> 'auth_no' is not null and o -> 'auth_no' is distinct from n -> 'auth_no'
    and (jsonb_array_length(n -> 'closings') > jsonb_array_length(o -> 'closings') and n -> 'closings' -> -1 ->> 'auth_no' = n ->> 'auth_no') is not true then raise exception 'append_only'; end if;
  if n ->> 'barcode' is not null and o -> 'barcode' is distinct from n -> 'barcode' then raise exception 'append_only'; end if;
  if tg_table_name = 'pay_orders' and (select jsonb_agg(x order by i) from jsonb_array_elements(n -> 'closings') with ordinality c (x, i) where i <= jsonb_array_length(o -> 'closings'))
    is distinct from nullif(o -> 'closings', '[]') then raise exception 'append_only'; end if;
  return new;
end $$;
create or replace function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if p_mode is null or p_mode not in ('room', 'call', 'manual') then raise exception 'bad_mode'; end if;
  if not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  select * into i from iv.interviews where id = p_id;
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  select * into i from iv.interviews where id = p_id for no key update;
  if not found or not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  if i.status = 'ended' then raise exception 'interview_ended'; end if;
  if i.status = 'live' then
    -- 換方式不能當成重送，不然可以先開再改成不扣場
    if i.mode <> p_mode then
      if 'manual' in (i.mode, p_mode) then raise exception 'already_started'; end if;
      if v_status <> 'active' then raise exception 'candidate_closed'; end if;
      if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
      update iv.interviews set mode = p_mode where id = p_id;
    end if;
    return i.started_at;
  end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;
drop function iv.signup_open(text, text);
create function iv.signup_open(p_token text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s iv.signups; v_tenant uuid; v_account uuid;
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
  insert into iv.quota_ledger (tenant_id, kind, amount) values (v_tenant, 'trial', 3);
  insert into iv.audit (tenant_id, actor, action, target, detail) values (v_tenant, v_account, 'tenants.signup', v_tenant::text, '{"changed": []}');
  delete from iv.signups where token_hash = s.token_hash;
end $$;
revoke all on function iv.signup_open(text) from public;
grant execute on function iv.signup_open(text) to iv_app;
drop function iv.leave_run(integer, integer), iv.leave_purge(uuid, integer), iv.leave_part(uuid, integer), iv.leave_size(uuid), iv.leave_slices(jsonb), iv.leave_person(uuid, uuid, uuid), iv.leave_company(uuid), iv.leave_time(timestamptz), iv.leave_export(text), iv.leave_cancel(), iv.leave_ask(text, text),
  iv.leave_view(), iv.leave_stuck(uuid), iv.leave_companies(), iv.leave_sign_in(text, text), iv.leave_admin(), iv.check_leaving(), iv.keep_log(), iv.keep_deleted();
drop table iv.leave_exports, iv.leavings;
drop index iv.lines_edited, iv.scores_tenant, iv.ai_scores_tenant, iv.requests_tenant, iv.consents_tenant, iv.invites_tenant;
drop function iv.purging(uuid), iv.leaving(uuid), iv.tax_mark(text, text);
reset role;
