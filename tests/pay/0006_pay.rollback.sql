-- 回復 db/0006_pay.sql，在單一交易裡執行。不會自動套用：程式只看 db/ 這一層。
-- 只要有任何一張訂單就拒絕：付款紀錄與已加的場次不能丟，之後只能往前改。
-- 先停掉會用到收款的網站版本；0005 也要回復的話，這個先做。最後把 public.migrations 裡 0006_pay.sql 那一列拿掉。
set local role iv_owner;
lock table iv.pay_orders, iv.pay_invoices, iv.quota_ledger in access exclusive mode;
do $$ begin
  if exists (select 1 from iv.pay_orders) then raise exception 'pay_orders_exist'; end if;
end $$;
drop trigger check_order_entry on iv.quota_ledger;
drop function iv.pay_start(text, text, text, text, text, timestamptz), iv.pay_refund_block(uuid, timestamptz), iv.pay_refund(uuid, timestamptz), iv.pay_paid(text, integer, text, text, timestamptz),
  iv.pay_unpaid(text, text, timestamptz), iv.pay_next(timestamptz, text), iv.pay_checks_paused(timestamptz), iv.pay_auth_bad(uuid, integer, timestamptz), iv.pay_refund_seen(uuid, integer, timestamptz), iv.pay_check(text, text, text, text, text, timestamptz), iv.pay_draft(text, text, text, text, text, timestamptz), iv.pay_unfinished(), iv.pay_refunded(uuid, timestamptz), iv.pay_refund_failed(uuid, integer), iv.pay_invoice_next(timestamptz),
  iv.pay_invoice_to_ecpay(uuid, integer, timestamptz), iv.pay_invoice_done(uuid, integer, text, text, timestamptz), iv.pay_swept(timestamptz), iv.pay_pause(timestamptz), iv.pay_pause_checks(timestamptz), iv.pay_stuck(timestamptz),
  iv.pay_close_refund(text, boolean, text, timestamptz), iv.pay_set_auth(text, text, text, timestamptz), iv.pay_invoice_ecpay(text, text, timestamptz),
  iv.pay_invoice_by_hand(text, text, text, timestamptz, text, timestamptz), iv.pay_note(uuid, text, text, timestamptz, text), iv.pay_buyer(text), iv.pay_plan(text), iv.check_order_entry();
-- 這一欄的外鍵、檢查與索引會一起消失
alter table iv.quota_ledger drop column order_id;
alter table iv.tenants drop column pay_checks;
drop table iv.pay_invoices, iv.pay_orders, iv.pay_state;
drop function iv.keep_payment();
revoke usage on schema iv from iv_pay, iv_ops;
reset role;
drop role iv_pay, iv_ops;
