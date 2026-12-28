-- 提案：營運指令 settle-refund（還原後、或已經在綠界後台退過，資料庫卻對不起來的退款）。約定見 CONTRACT.md「備份與還原」。
-- 併進 db/0011_ops.sql 時：
--   一、iv.ops_log 的 action 清單，'invoice-hand' 後面加 'settle-refund'；
--   二、iv.ops_orders 的 iv.ops_use 清單，'invoice-hand' 後面加 'settle-refund'；
--   三、下面的函式放在 iv.ops_refund 後面，revoke 與 grant 加進檔尾那兩段；
--   四、db/rollback/0011_ops.sql 的 drop function 加 iv.ops_settle_refund(uuid, text, text, text, timestamptz)。
-- 併進去之後把這個檔拿掉（tests/ops-kit.ts 看到函式已經在，就不會再套用）。
set local role iv_owner;

-- 一、二：還沒併進去之前，照著現在的內容改
alter table iv.ops_log drop constraint ops_log_action_check;
alter table iv.ops_log add constraint ops_log_action_check check (action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log',
    'refund', 'company.stop', 'company.start', 'member.stop', 'member.start', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start',
    'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand', 'settle-refund'));
do $plan$ declare v text := pg_get_functiondef('iv.ops_orders(uuid, text)'::regprocedure); begin
  if v not like '%''invoice-hand'']%' then raise exception 'ops_orders changed'; end if;
  execute replace(v, '''invoice-hand'']', '''invoice-hand'', ''settle-refund'']');
end $plan$;

-- 三：人先到綠界後台看過這一筆，照結果記。只改資料庫，不會排進佇列，所以不會送退款。回傳場次動了多少
--   refunded       錢退了。沒加過場次的（待付款、失敗、逾時）直接記成退完，要給綠界的交易編號與付款時間，之後補查就不會再加場次；已付款的收回這一包，不夠收回就 refund_used
--   refunded-kept  錢退了，但場次已經用掉、收不回來：只記退款，場次不動。夠收回的不能用
--   not-refunded   錢沒退：維持現在的樣子，只留紀錄
create function iv.ops_settle_refund(p_run uuid, p_trade_no text, p_how text, p_ecpay_no text, p_paid_at timestamptz) returns integer language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare l iv.ops_log := iv.ops_use(p_run, array['settle-refund'], p_trade_no); o iv.pay_orders; v_paid boolean; v_moved integer := 0;
begin
  -- 和退款、扣場、收款同一個順序鎖
  perform 1 from iv.tenants where id = (select tenant_id from iv.pay_orders where trade_no = p_trade_no) for no key update;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  v_paid := o.status = 'paid';
  -- 還在退的用 close-refund；退完的不用再記
  if o.status in ('refunding', 'refunded') or p_how is null or p_how not in ('refunded', 'refunded-kept', 'not-refunded') or (p_how = 'refunded-kept' and not v_paid) then raise exception 'refund_state'; end if;
  if p_how = 'refunded' and not v_paid then
    if (p_ecpay_no ~ '^[A-Za-z0-9]{1,20}$' and p_paid_at between o.created_at - interval '1 day' and now()) is not true or (o.ecpay_no is not null and o.ecpay_no <> p_ecpay_no)
      or exists (select 1 from iv.pay_orders x where x.ecpay_no = p_ecpay_no and x.id <> o.id) then raise exception 'pay_mismatch'; end if;
  elsif p_ecpay_no is not null or p_paid_at is not null then raise exception 'pay_mismatch';
  end if;
  perform iv.pay_note(o.id, 'settled_' || replace(p_how, '-', '_'), l.reason, now());
  if p_how = 'refunded' and not v_paid then
    update iv.pay_orders set status = 'refunded', ecpay_no = p_ecpay_no, paid_at = p_paid_at, refund_at = now(), refunded_at = now(), tried_at = null where id = o.id;
  elsif v_paid and p_how <> 'not-refunded' then
    if iv.balance(o.tenant_id) - iv.pending(o.tenant_id) >= o.credits then
      if p_how = 'refunded-kept' then raise exception 'refund_state'; end if;
      v_moved := -o.credits;
    elsif p_how = 'refunded' then raise exception 'refund_used';
    end if;
    update iv.pay_orders set status = 'refunding', refund_at = now(), auth_bad_at = null, tries = tries + 1 where id = o.id;
    if v_moved <> 0 then insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values (o.tenant_id, 'refund', v_moved, o.id); end if;
    perform iv.pay_refunded(o.id, now());
  end if;
  perform iv.ops_end(p_run, 'done');
  return v_moved;
end $$;
revoke all on function iv.ops_settle_refund(uuid, text, text, text, timestamptz) from public;
grant execute on function iv.ops_settle_refund(uuid, text, text, text, timestamptz) to iv_ops;
reset role;
