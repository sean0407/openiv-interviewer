-- 回復 db/0011_ops.sql，在單一交易裡執行。不會自動套用：程式只看 db/ 這一層。要比 0006 先回復。
-- 有任何一筆操作紀錄就拒絕：誰退了款、停了誰，紀錄不能丟；之後只能往前改。沒有紀錄就代表開關沒動過、也沒停過任何人。
-- 先把網站換回不用 0011 的版本，再執行。最後把 public.migrations 裡 0011_ops.sql 那一列拿掉。還沒寄出的錯誤通知會一起消失。
set local role iv_owner;
lock table iv.ops_log, iv.ops_switches, iv.memberships in access exclusive mode;
do $$ begin
  if exists (select 1 from iv.ops_log) then raise exception 'ops_log_exist'; end if;
end $$;
-- 換回原本的三個函式（和 0002、0006 一字不差），才能拿掉它們用到的
create or replace function iv.ai_on() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.ai_limit_micro_usd > iv.ai_used(t.id, true) from iv.tenants t where t.id = iv.tenant() and iv.member() $$;
create or replace function iv.pay_refund_block(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_pending bigint; v_used bigint; v_before bigint;
begin
  if not iv.is_admin() then return 'forbidden'; end if;
  select * into o from iv.pay_orders where id = p_order and tenant_id = iv.tenant();
  if not found then return 'not_found'; end if;
  if o.status <> 'paid' then return 'refund_state'; end if;
  if (p_now < o.paid_at + interval '168 hours') is not true then return 'refund_late'; end if;
  v_pending := iv.pending(o.tenant_id);
  select v_pending - coalesce(sum(l.amount) filter (where l.kind = 'use'), 0),
      coalesce(sum(l.amount) filter (where l.kind <> 'use' and (l.order_id is null or (p.paid_at, p.id) < (o.paid_at, o.id))), 0)
    into v_used, v_before from iv.quota_ledger l left join iv.pay_orders p on p.id = l.order_id where l.tenant_id = o.tenant_id;
  if v_used > v_before or iv.balance(o.tenant_id) - v_pending < o.credits then return 'refund_used'; end if;
  return null;
end $$;
create or replace function iv.pay_refund(p_order uuid, p_now timestamptz) returns iv.pay_orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_no text;
begin
  if not iv.is_admin() then raise exception 'forbidden'; end if;
  perform 1 from iv.tenants where id = iv.tenant() for no key update;
  perform 1 from iv.pay_orders where id = p_order and tenant_id = iv.tenant() for no key update;
  v_no := iv.pay_refund_block(p_order, p_now);
  case v_no
    when 'forbidden' then raise exception 'forbidden';
    when 'not_found' then raise exception 'not_found';
    when 'refund_state' then raise exception 'refund_state';
    when 'refund_late' then raise exception 'refund_late';
    when 'refund_used' then raise exception 'refund_used';
    else null;
  end case;
  update iv.pay_orders set status = 'refunding', refund_at = p_now, auth_bad_at = null, tries = tries + 1,
    tried_at = case when not exists (select 1 from iv.pay_state where paused_until > p_now) then p_now end where id = p_order returning * into o;
  insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values (o.tenant_id, 'refund', -o.credits, o.id);
  -- 整列會回給網站，營運的紀錄（帳號與理由）不能跟著出去
  o.closings := '[]';
  return o;
end $$;
drop trigger check_signup_switch on iv.signups;
drop trigger check_signup_switch on iv.tenants;
drop trigger keep_stopped on iv.memberships;
alter table iv.memberships drop column ops_was_active;
drop function iv.ops_begin(text, text, text, text), iv.ops_end(uuid, text), iv.ops_orders(uuid, text), iv.ops_company(uuid, text), iv.ops_people(uuid, text), iv.ops_gone(uuid), iv.ops_ai_cost(uuid, date, date), iv.ops_status(uuid), iv.ops_history(uuid, integer),
  iv.ops_refund(uuid, text), iv.ops_settle_refund(uuid, text, text, text, timestamptz), iv.ops_set_company(uuid, text, boolean), iv.ops_set_member(uuid, text, boolean), iv.ops_switch(uuid, text, boolean), iv.ops_use(uuid, text[], text), iv.ops_target(text), iv.ops_company_of(text), iv.ops_mask(text),
  iv.pay_refund_go(uuid, uuid, timestamptz, boolean), iv.pay_refund_why(uuid, timestamptz), iv.ai_state(), iv.check_signup_switch(), iv.keep_stopped(), iv.switch_on(text),
  iv.alert_add(text, text, timestamptz), iv.alert_take(timestamptz), iv.alert_sent(text, integer, text[], timestamptz), iv.alert_due(iv.alerts, timestamptz);
drop table iv.ops_log, iv.ops_switches, iv.alerts;
drop function iv.ops_reasons(text), iv.ops_reason_text(text), iv.ops_ticket(text);
create or replace function iv.pay_note(p_order uuid, p_result text, p_reason text, p_now timestamptz, p_auth_no text default null) returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_reason text := iv.plain(p_reason);
begin
  if p_now is null then raise exception 'pay_mismatch'; end if;
  if (v_reason ~ '[^\s\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]' and length(v_reason) <= 500) is not true then raise exception 'bad_reason'; end if;
  update iv.pay_orders set closings = closings || (jsonb_build_object('at', p_now, 'db_at', now(), 'by', session_user, 'result', p_result, 'reason', v_reason)
      || case when p_auth_no is null then '{}' else jsonb_build_object('auth_no', p_auth_no, 'was', auth_no) end),
    auth_no = coalesce(p_auth_no, auth_no), auth_bad_at = case when p_auth_no is null then auth_bad_at end where id = p_order;
end $$;
reset role;
