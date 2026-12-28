-- 營運工具：操作紀錄、停用、代為退款、AI 費用、停止開關、錯誤通知。約定見 CONTRACT.md「營運工具」。
-- 在 0006 之後套用（用到 iv_ops 與退款的函式）。這裡換掉 iv.ai_on、iv.pay_refund_block、iv.pay_refund、iv.pay_note：中間的檔案若也改過這四個，要先合在一起。
-- 回復檔是 db/rollback/0011_ops.sql，要比 0006 先回復。
-- 營運身分（iv_ops）沒有任何資料表的權限。這裡的每個函式都要先有一筆已經提交的紀錄（ops_begin）才會做事。
set local role iv_owner;

-- 理由只收固定代碼，沒有自由文字：操作紀錄永遠刪不掉，寫了人名，公司刪除之後還會在。每個動作各有一組；認不得的動作一個都沒有。
-- 要改清單，scripts/ops.ts 的 REASON、REASONS 與 CONTRACT.md 一起改
create function iv.ops_reasons(p_action text) returns text[] language sql immutable set search_path = pg_catalog, pg_temp as $$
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
-- 代碼的句子，寫進訂單的處理紀錄。不認得的是空的
create function iv.ops_reason_text(p_code text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case p_code when 'customer_request' then '客戶要求' when 'duplicate' then '重複付款' when 'our_error' then '我們弄錯了' when 'abuse' then '濫用' when 'security' then '資安問題'
    when 'maintenance' then '維護' when 'cost' then 'AI 費用異常' when 'legal' then '法律要求' when 'resolved' then '問題已經處理好' when 'investigate' then '查問題' when 'ecpay_checked' then '已經在綠界後台核對過'
    when 'barcode_invalid' then '手機條碼不能用' when 'restored' then '還原後照紀錄補記' when 'other' then '其他' end $$;

-- 理由給代碼，存的是固定的句子。營運的每一筆紀錄多記 refund：那時訂單上的是哪一次退款（refund_at，UTC）。還原後補做靠它認出「說沒有退的」是哪一次，不用比兩個時鐘
create or replace function iv.pay_note(p_order uuid, p_result text, p_reason text, p_now timestamptz, p_auth_no text default null) returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_reason text := iv.ops_reason_text(p_reason);
begin
  if p_now is null then raise exception 'pay_mismatch'; end if;
  if v_reason is null then raise exception 'reason_code'; end if;
  update iv.pay_orders set closings = closings || (jsonb_build_object('at', p_now, 'db_at', now(), 'by', session_user, 'result', p_result, 'reason', v_reason)
      || case when refund_at is null then '{}' else jsonb_build_object('refund', to_char(refund_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) end
      || case when p_auth_no is null then '{}' else jsonb_build_object('auth_no', p_auth_no, 'was', auth_no) end),
    auth_no = coalesce(p_auth_no, auth_no), auth_bad_at = case when p_auth_no is null then auth_bad_at end where id = p_order;
end $$;


create function iv.ops_ticket(p text) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select p ~ '\A[A-Za-z0-9-]{1,32}\Z' and p !~ '\n' and p ~ '[0-9]' and length(regexp_replace(p, '[^0-9]', '', 'g')) < 8 $$;
-- 誰、何時、哪一筆、原因、結果。一個動作兩列：開始（code 是空的）與結果。只有開始、沒有結果：做到一半斷了，要去查。
-- 不屬於任何公司，所以沒有 tenant_id；對象、理由、單號與結果都只收固定格式，沒有自由文字，連資料庫擁有者也寫不進去
create table iv.ops_log (
  id bigint generated always as identity primary key,
  run uuid not null,
  at timestamptz not null default clock_timestamp(),
  who text not null default session_user,
  in_tx xid8 not null default pg_current_xact_id(),
  action text not null check (action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log',
    'refund', 'company.stop', 'company.start', 'member.stop', 'member.start', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start',
    'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand', 'settle-refund', 'close-deleted')),
  -- 訂單編號、公司代號、公司代號/帳號代號、日期範圍、開關名稱；對不到的寫 unknown，不留原文
  target text check (target ~ '^[A-Za-z0-9./-]{1,80}$'),
  reason text,
  -- 內部單號，要追查時用。要有數字，而且不能是 8 碼以上的號碼：那多半是電話或統編
  ticket text check (iv.ops_ticket(ticket)),
  code text check (code ~ '^[A-Za-z0-9_]{1,40}$'),
  check (reason is null or reason = any (iv.ops_reasons(action)))
);
create unique index ops_log_one_begin on iv.ops_log (run) where code is null;
create unique index ops_log_one_end on iv.ops_log (run) where code is not null;
create index on iv.ops_log (at desc);
alter table iv.ops_log enable row level security;
create trigger no_change before update or delete or truncate on iv.ops_log for each statement execute function iv.no_change();

-- 停止開關，全站兩列。少了哪一列，那一個就算停止
create table iv.ops_switches (
  name text primary key check (name in ('ai', 'signup')),
  stopped boolean not null,
  changed_at timestamptz,
  changed_by text
);
insert into iv.ops_switches (name, stopped) values ('ai', false), ('signup', false);
alter table iv.ops_switches enable row level security;

-- 等著通知的錯誤，一種一列：固定代碼、次數、時間、訂單編號，沒有錯誤訊息
create table iv.alerts (
  code text primary key check (code in ('db_down', 'db_error', 'page_error', 'ai_failed', 'ai_usage_lost', 'mail_failed', 'pay_config', 'pay_error', 'pay_stuck', 'pay_deleted', 'sweep_stopped', 'other')),
  count integer not null check (count >= 0),
  first_at timestamptz not null,
  last_at timestamptz not null,
  orders text[] not null default '{}' check (cardinality(orders) <= 20),
  sent_at timestamptz,
  trying_at timestamptz,
  -- 最近加過的批號：網站不確定上次有沒有提交時會用同一個批號再送，認得就不再加
  batches uuid[] not null default '{}' check (cardinality(batches) <= 100)
);
alter table iv.alerts enable row level security;

-- 開關。網站每次都重新問，不能記住上次的答案
create function iv.switch_on(p_name text) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select not stopped from iv.ops_switches where name = p_name), false) $$;
-- 現在能不能問 AI：on、limit（這個月用完了）、stopped（營運停的）；不是成員就沒有答案
create function iv.ai_state() returns text language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when not iv.switch_on('ai') then 'stopped' when t.ai_limit_micro_usd > iv.ai_used(t.id, true) then 'on' else 'limit' end
    from iv.tenants t where t.id = iv.tenant() and iv.member() $$;
-- 舊版程式只認得這個，停止時一樣擋得住
create or replace function iv.ai_on() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$ select iv.ai_state() = 'on' $$;
-- 停止新公司登記：申請與開通都擋。用觸發器，所以不必重抄 signup_start 與 signup_open；腳本開公司（不是網站身分）不受影響
create function iv.check_signup_switch() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.from_site() and not iv.switch_on('signup') then raise exception 'signup_stopped'; end if;
  return new;
end $$;
create trigger check_signup_switch before insert on iv.signups for each row execute function iv.check_signup_switch();
create trigger check_signup_switch before insert on iv.tenants for each row execute function iv.check_signup_switch();

-- 營運停用的成員：記下停用前是不是啟用；空的代表營運沒有停他。公司的管理員不能自己把他打開
alter table iv.memberships add column ops_was_active boolean;
create function iv.keep_stopped() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.from_site() and new.active then raise exception 'member_stopped'; end if;
  return new;
end $$;
create trigger keep_stopped before update on iv.memberships for each row when (old.ops_was_active is not null) execute function iv.keep_stopped();

-- 退款的規則只有一份：0006 的內容拆成不檢查身分的 pay_refund_why 與 pay_refund_go，網站與營運共用
create function iv.pay_refund_why(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_pending bigint; v_used bigint; v_before bigint;
begin
  select * into o from iv.pay_orders where id = p_order;
  if not found then return 'not_found'; end if;
  -- 公司開始刪之後不再退：場次帳正在刪或已經沒有了。錢由人到綠界後台處理
  if o.status <> 'paid' or exists (select 1 from iv.tenants where id = o.tenant_id and status not in ('active', 'suspended')) then return 'refund_state'; end if;
  -- 沒加過這一包的場次（公司刪了才收到的錢）：沒有東西可以收回，不能拿別包的來扣
  if (to_jsonb(o) ->> 'gone_open')::boolean is true or not exists (select 1 from iv.quota_ledger l where l.order_id = o.id and l.kind = 'purchase') then return 'refund_state'; end if;
  if (p_now < o.paid_at + interval '168 hours') is not true then return 'refund_late'; end if;
  v_pending := iv.pending(o.tenant_id);
  select v_pending - coalesce(sum(l.amount) filter (where l.kind = 'use'), 0),
      coalesce(sum(l.amount) filter (where l.kind <> 'use' and (l.order_id is null or (p.paid_at, p.id) < (o.paid_at, o.id))), 0)
    into v_used, v_before from iv.quota_ledger l left join iv.pay_orders p on p.id = l.order_id where l.tenant_id = o.tenant_id;
  if v_used > v_before or iv.balance(o.tenant_id) - v_pending < o.credits then return 'refund_used'; end if;
  return null;
end $$;
create or replace function iv.pay_refund_block(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.is_admin() then return 'forbidden'; end if;
  if not exists (select 1 from iv.pay_orders where id = p_order and tenant_id = iv.tenant()) then return 'not_found'; end if;
  return iv.pay_refund_why(p_order, p_now);
end $$;
-- p_ops：營運代為退款。營運的電腦沒有綠界的金鑰，不會當場送，所以 tried_at 是空的，由排程接手
create function iv.pay_refund_go(p_order uuid, p_tenant uuid, p_now timestamptz, p_ops boolean) returns iv.pay_orders language plpgsql set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_no text;
begin
  perform 1 from iv.tenants where id = p_tenant for no key update;
  perform 1 from iv.pay_orders where id = p_order and tenant_id = p_tenant for no key update;
  v_no := case when p_ops then iv.pay_refund_why(p_order, p_now) else iv.pay_refund_block(p_order, p_now) end;
  case v_no
    when 'forbidden' then raise exception 'forbidden';
    when 'not_found' then raise exception 'not_found';
    when 'refund_state' then raise exception 'refund_state';
    when 'refund_late' then raise exception 'refund_late';
    when 'refund_used' then raise exception 'refund_used';
    else null;
  end case;
  update iv.pay_orders set status = 'refunding', refund_at = p_now, auth_bad_at = null, tries = tries + 1,
    tried_at = case when not p_ops and not exists (select 1 from iv.pay_state where paused_until > p_now) then p_now end where id = p_order returning * into o;
  insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values (o.tenant_id, 'refund', -o.credits, o.id);
  -- 整列會回給網站，營運的紀錄（帳號與理由）不能跟著出去
  o.closings := '[]';
  return o;
end $$;
create or replace function iv.pay_refund(p_order uuid, p_now timestamptz) returns iv.pay_orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.is_admin() then raise exception 'forbidden'; end if;
  return iv.pay_refund_go(p_order, iv.tenant(), p_now, false);
end $$;

-- 遮住：只留第一個字，長度也不透露
create function iv.ops_mask(p text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p is null then null when length(p) <= 2 then '***' else left(p, 1) || '***' end $$;
-- 訂單編號、統編或公司代號 → 公司。找不到是空的。刪除中的公司還沒清掉統編，但已經不能用統編找
create function iv.ops_company_of(p_key text) returns uuid language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select tenant_id from iv.pay_orders where trade_no = p_key), (select id from iv.tenants where tax_id = p_key and status in ('active', 'suspended')),
    (select id from iv.tenants where id::text = lower(p_key))) $$;
-- 要記進紀錄的對象。貼錯東西時可能是 Email 或電話，所以對得到的才記，其他一律 unknown；統編換成公司代號
create function iv.ops_target(p text) returns text language sql stable set search_path = pg_catalog, pg_temp as $$
  select case when p is null then null
    when p in ('ai', 'signup') or p ~ '^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$' or exists (select 1 from iv.pay_orders where trade_no = p) then p
    when p ~ '/' then coalesce((select m.tenant_id || '/' || m.account_id from iv.memberships m where m.tenant_id = iv.ops_company_of(split_part(p, '/', 1)) and m.account_id::text = lower(split_part(p, '/', 2))), 'unknown')
    -- 只認公司登記的統編：發票的買受統編好幾家公司可能填同一個，不能拿來找公司
    else coalesce(iv.ops_company_of(p)::text, 'unknown') end $$;

-- 動手前先叫這個，提交之後才做事：之後不管失敗還是斷線，都已經有紀錄。理由或單號不能用時也記一筆，code 說原因，不存那段內容，那個 run 不能再用。
-- 會改資料的與看完整個資的一定要理由；理由要一字不差是那個動作的代碼，other 也不能附說明
create function iv.ops_begin(p_action text, p_target text, p_reason text, p_ticket text default null) returns table (run uuid, code text) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_target text := iv.ops_target(btrim(p_target)); v_ok boolean;
begin
  run := gen_random_uuid();
  if (p_reason = any (iv.ops_reasons(p_action))) is not true and not (p_reason is null and p_action in ('orders', 'company', 'ai-cost', 'status', 'stuck', 'log')) then code := 'reason_code';
  elsif p_ticket is not null and not iv.ops_ticket(p_ticket) then code := 'bad_ticket';
  end if;
  v_ok := code is null;
  insert into iv.ops_log (run, action, target, reason, ticket) values (run, p_action, v_target, case when v_ok then p_reason end, case when v_ok then p_ticket end);
  if not v_ok then insert into iv.ops_log (run, action, target, code) values (run, p_action, v_target, code); end if;
  return next;
end $$;
-- 開始過、是我開的、10 分鐘內、已經提交、還沒結束，而且動作與對象相同，才能做。同一筆同時用兩次，後到的會等，再被擋
create function iv.ops_use(p_run uuid, p_actions text[], p_target text) returns iv.ops_log language plpgsql set search_path = pg_catalog, pg_temp as $$
declare l iv.ops_log;
begin
  select * into l from iv.ops_log where run = p_run and code is null for update;
  if not found or l.who <> session_user or l.in_tx = pg_current_xact_id() or l.at < clock_timestamp() - interval '10 minutes'
    or (l.action = any (p_actions)) is not true or (p_target is not null and l.target is distinct from iv.ops_target(p_target)) then raise exception 'ops_run'; end if;
  -- 要另外查一次：等鎖的時候，前一個可能剛做完
  if exists (select 1 from iv.ops_log where run = p_run and code is not null) then raise exception 'ops_run'; end if;
  return l;
end $$;
-- 記結果：done、preview（只看會改什麼）或失敗的代碼。會改資料的函式自己記 done，和改的資料同一個交易；已經記過回 false。
-- 先鎖開始那一列（和 ops_use 鎖的同一列）：斷線之後動作可能還在資料庫裡等，要等它結束才知道有沒有做。5 秒等不到就丟錯，什麼都不記，叫的人要說「不確定」
create function iv.ops_end(p_run uuid, p_code text) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
begin
  perform 1 from iv.ops_log l where l.run = p_run and l.code is null and l.who = session_user for update;
  if not found then return false; end if;
  insert into iv.ops_log (run, action, target, code)
    select l.run, l.action, l.target, case when p_code ~ '^[A-Za-z0-9_]{1,40}$' then p_code else 'unavailable' end
      from iv.ops_log l where l.run = p_run and l.code is null and l.who = session_user
    on conflict do nothing;
  return found;
end $$;

-- 查訂單：訂單編號，或公司登記的統編（不比發票的買受統編，才不會帶出別家公司）；會改資料的動作只認訂單編號。新的在前面，最多 50 筆。預設遮住；完整的要用 orders.reveal 開始（一定有理由）。從不回手機條碼。refund_block 是現在為什麼不能退，空的是可以
create function iv.ops_orders(p_run uuid, p_key text) returns table (trade_no text, company uuid, company_name text, tax_id text, buyer_name text, email text, plan text, credits integer, amount integer, status text,
  created_at timestamptz, paid_at timestamptz, refund_at timestamptz, refunded_at timestamptz, invoice text, invoice_number text, refund_block text, closings jsonb)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare l iv.ops_log := iv.ops_use(p_run, array['orders', 'orders.reveal', 'refund', 'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand', 'settle-refund', 'close-deleted'], p_key); v_full boolean := l.action = 'orders.reveal';
begin
  -- 刪除中、刪完的公司：訂單照樣查得到，但名稱、統編、買受人、Email 都不帶出來，要理由的那一種也一樣
  return query select o.trade_no, o.tenant_id, case when g.gone then '已刪除的公司' when v_full then t.name else iv.ops_mask(t.name) end, case when g.gone then null when v_full then o.tax_id else iv.ops_mask(o.tax_id) end,
    case when g.gone then null when v_full then o.buyer_name else iv.ops_mask(o.buyer_name) end, case when g.gone then null when v_full then m.email else iv.ops_mask(m.email) end,
    o.plan, o.credits, o.amount, o.status, o.created_at, o.paid_at, o.refund_at, o.refunded_at, v.status, v.number, iv.pay_refund_why(o.id, now()), case when v_full then o.closings end
    from iv.pay_orders o join iv.tenants t on t.id = o.tenant_id cross join lateral (select t.status not in ('active', 'suspended') as gone) g left join iv.memberships m on m.tenant_id = o.tenant_id and m.account_id = o.created_by left join iv.pay_invoices v on v.order_id = o.id
    where o.trade_no = p_key or (l.action in ('orders', 'orders.reveal') and t.tax_id = p_key and not g.gone) order by o.created_at desc, o.trade_no limit 50;
end $$;
-- 一家公司的現況，和它的成員。stopped 是營運停的
create function iv.ops_company(p_run uuid, p_key text) returns table (company uuid, name text, tax_id text, status text, created_at timestamptz, interviews_left bigint, ai_limit_micro_usd bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare l iv.ops_log := iv.ops_use(p_run, array['company', 'company.reveal', 'company.stop', 'company.start'], p_key); v_full boolean := l.action = 'company.reveal';
begin
  -- 刪除中、刪完的：名稱、統編、成員姓名與 Email 都不帶出來，和 ops_orders 一樣
  return query select t.id, case when t.status not in ('active', 'suspended') then '已刪除的公司' when v_full then t.name else iv.ops_mask(t.name) end, case when t.status not in ('active', 'suspended') then null when v_full then t.tax_id else iv.ops_mask(t.tax_id) end, t.status, t.created_at, iv.balance(t.id), t.ai_limit_micro_usd
    from iv.tenants t where t.id = iv.ops_company_of(p_key);
end $$;
create function iv.ops_people(p_run uuid, p_key text) returns table (account uuid, name text, email text, is_admin boolean, can_hire boolean, active boolean, stopped boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare l iv.ops_log := iv.ops_use(p_run, array['company', 'company.reveal', 'member.stop', 'member.start'], p_key); v_full boolean := l.action = 'company.reveal';
begin
  return query select m.account_id, case when t.status not in ('active', 'suspended') then null when v_full then m.name else iv.ops_mask(m.name) end, case when t.status not in ('active', 'suspended') then null when v_full then m.email else iv.ops_mask(m.email) end, m.is_admin, m.can_hire, m.active, m.ops_was_active is not null
    from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.tenant_id = iv.ops_company_of(split_part(p_key, '/', 1)) and (p_key !~ '/' or m.account_id::text = lower(split_part(p_key, '/', 2)))
    order by m.is_admin desc, m.created_at, m.account_id;
end $$;
-- 公司刪了才收到、還沒處理的錢：付款是在刪除之前（true，可能早就開過發票）、刪完之後（false），還是說不準（空的，刪除那段時間）。0015 還沒套用時沒有這種錢
create function iv.ops_gone(p_run uuid) returns table (trade_no text, early boolean) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  perform iv.ops_use(p_run, array['stuck'], null);
  if to_regclass('iv.leavings') is null then return; end if;
  -- 到期之前不可能開始刪
  return query select o.trade_no, case when o.paid_at < l.due_at then true when o.paid_at >= l.done_at then false end
    from iv.pay_orders o left join iv.leavings l on l.tenant_id = o.tenant_id and l.canceled_at is null where o.gone_open;
end $$;
-- AI 費用：每家公司、每日（台灣日期）的金額與次數，只有數字與公司代號。一次最多 92 天
create function iv.ops_ai_cost(p_run uuid, p_from date, p_to date) returns table (day date, company uuid, micro_usd bigint, calls bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  if (p_from <= p_to and p_to - p_from < 92) is not true then raise exception 'bad_range'; end if;
  perform iv.ops_use(p_run, array['ai-cost'], to_char(p_from, 'YYYY-MM-DD') || '..' || to_char(p_to, 'YYYY-MM-DD'));
  return query select u.day, u.tenant_id, sum(u.micro_usd)::bigint, count(*) from iv.ai_usage u where u.day between p_from and p_to group by 1, 2 order by 1, 3 desc, 2;
end $$;
-- 兩個開關的現況
create function iv.ops_status(p_run uuid) returns table (name text, stopped boolean, changed_at timestamptz, changed_by text) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  perform iv.ops_use(p_run, array['status', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start'], null);
  return query select n.n, not iv.switch_on(n.n), s.changed_at, s.changed_by from unnest(array['ai', 'signup']) n (n) left join iv.ops_switches s on s.name = n.n order by 1;
end $$;
-- 看紀錄，新的在前面，最多 500 筆。code 是空的：開始了但沒有結果
create function iv.ops_history(p_run uuid, p_most integer) returns table (at timestamptz, who text, action text, target text, reason text, ticket text, code text) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  perform iv.ops_use(p_run, array['log'], null);
  return query select b.at, b.who, b.action, b.target, b.reason, b.ticket, e.code from iv.ops_log b left join iv.ops_log e on e.run = b.run and e.code is not null
    where b.code is null and b.run <> p_run order by b.at desc, b.id desc limit least(greatest(coalesce(p_most, 50), 1), 500);
end $$;

-- 以下會改資料。時間用資料庫自己的，不收外面給的：不然改個時間就能退 7 天以前的
create function iv.ops_refund(p_run uuid, p_trade_no text) returns text language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare l iv.ops_log := iv.ops_use(p_run, array['refund'], p_trade_no); o iv.pay_orders;
begin
  select * into o from iv.pay_orders where trade_no = p_trade_no;
  if not found then raise exception 'not_found'; end if;
  o := iv.pay_refund_go(o.id, o.tenant_id, now(), true);
  perform iv.pay_note(o.id, 'refund', l.reason, now());
  perform iv.ops_end(p_run, 'done');
  return o.status;
end $$;
-- 人先到綠界後台看過這一筆，照結果記。只改資料庫，不會排進佇列，所以不會送退款。回傳場次動了多少
--   refunded       錢退了。沒加過場次的（待付款、失敗、逾時）直接記成退完，要給綠界的交易編號與付款時間，之後補查就不會再加場次；已付款的收回這一包，不夠收回就 refund_used
--   refunded-kept  錢退了，但場次已經用掉、收不回來：只記退款，場次不動。夠收回的不能用
--   not-refunded   錢沒退：維持現在的樣子，只留紀錄
create function iv.ops_settle_refund(p_run uuid, p_trade_no text, p_how text, p_ecpay_no text, p_paid_at timestamptz) returns integer language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare l iv.ops_log := iv.ops_use(p_run, array['settle-refund'], p_trade_no); o iv.pay_orders; v_paid boolean; v_own boolean; v_moved integer := 0;
begin
  -- 和退款、扣場、收款同一個順序鎖
  perform 1 from iv.tenants where id = (select tenant_id from iv.pay_orders where trade_no = p_trade_no) for no key update;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  v_paid := o.status = 'paid';
  -- 這一包真的加過場次才收得回來，不能拿別包的來扣
  v_own := exists (select 1 from iv.quota_ledger x where x.order_id = o.id and x.kind = 'purchase');
  -- 還在退的用 close-refund；退完的不用再記
  if o.status in ('refunding', 'refunded') or p_how is null or p_how not in ('refunded', 'refunded-kept', 'not-refunded') or (p_how = 'refunded-kept' and not v_paid) then raise exception 'refund_state'; end if;
  -- 公司刪了才收到的，用 close-deleted（iv.pay_close_deleted）；之前收下過、後來才退的也是，這裡不會作廢發票
  if v_paid and ((to_jsonb(o) ->> 'gone_open')::boolean is true or o.closings @> '[{"result": "deleted_kept"}]' or (p_how = 'refunded' and not v_own)) then raise exception 'refund_state'; end if;
  if p_how = 'refunded' and not v_paid then
    if (p_ecpay_no ~ '^[A-Za-z0-9]{1,20}$' and p_paid_at between o.created_at - interval '1 day' and now()) is not true or (o.ecpay_no is not null and o.ecpay_no <> p_ecpay_no)
      or exists (select 1 from iv.pay_orders x where x.ecpay_no = p_ecpay_no and x.id <> o.id) then raise exception 'pay_mismatch'; end if;
  elsif p_ecpay_no is not null or p_paid_at is not null then raise exception 'pay_mismatch';
  end if;
  perform iv.pay_note(o.id, 'settled_' || replace(p_how, '-', '_'), l.reason, now());
  if p_how = 'refunded' and not v_paid then
    update iv.pay_orders set status = 'refunded', ecpay_no = p_ecpay_no, paid_at = p_paid_at, refund_at = now(), refunded_at = now(), tried_at = null where id = o.id;
  elsif v_paid and p_how <> 'not-refunded' then
    if v_own and iv.balance(o.tenant_id) - iv.pending(o.tenant_id) >= o.credits then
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
-- 停用與恢復公司。資料不動；停用一提交，每一個成員的下一次查詢就被擋
create function iv.ops_set_company(p_run uuid, p_key text, p_active boolean) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_id uuid; v_status text; v_want text := case when p_active then 'active' else 'suspended' end;
begin
  perform iv.ops_use(p_run, array[case when p_active then 'company.start' else 'company.stop' end], p_key);
  select id, status into v_id, v_status from iv.tenants where id = iv.ops_company_of(p_key) for no key update;
  if not found then raise exception 'not_found'; end if;
  if v_status = v_want then raise exception 'ops_same'; end if;
  update iv.tenants set status = v_want where id = v_id;
  insert into iv.audit (tenant_id, actor, action, target, detail) values (v_id, null, 'tenants.ops', v_id::text, '{"changed": ["status"]}');
  perform iv.ops_end(p_run, 'done');
end $$;
-- 停用與恢復一位成員（公司/帳號代號），只算這一家公司。恢復是回到停用前的樣子：原本就被公司停用的，不會因此打開。唯一的管理員不能停（last_admin），要停就停公司
create function iv.ops_set_member(p_run uuid, p_key text, p_active boolean) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare m iv.memberships; v_tenant uuid := iv.ops_company_of(split_part(p_key, '/', 1));
begin
  perform iv.ops_use(p_run, array[case when p_active then 'member.start' else 'member.stop' end], p_key);
  perform 1 from iv.tenants where id = v_tenant for no key update;
  select * into m from iv.memberships where tenant_id = v_tenant and account_id::text = lower(split_part(p_key, '/', 2)) for no key update;
  if not found then raise exception 'not_found'; end if;
  if (m.ops_was_active is null) = p_active then raise exception 'ops_same'; end if;
  update iv.memberships set active = p_active and m.ops_was_active, ops_was_active = case when not p_active then m.active end where tenant_id = m.tenant_id and account_id = m.account_id;
  perform iv.ops_end(p_run, 'done');
end $$;
-- 停止或恢復。已經是那樣也算成功（回 false）：緊急時重按不該看到錯誤
create function iv.ops_switch(p_run uuid, p_name text, p_stop boolean) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_changed boolean;
begin
  perform iv.ops_use(p_run, array[p_name || case when p_stop then '.stop' else '.start' end], p_name);
  insert into iv.ops_switches as s (name, stopped, changed_at, changed_by) values (p_name, p_stop, clock_timestamp(), session_user)
    on conflict (name) do update set stopped = excluded.stopped, changed_at = excluded.changed_at, changed_by = excluded.changed_by where s.stopped <> excluded.stopped;
  v_changed := found;
  perform iv.ops_end(p_run, 'done');
  return v_changed;
end $$;

-- 錯誤通知，給網站。只收固定代碼與真的存在的訂單編號，其他內容一律不留。
-- 現在該不該寄：同一種一小時最多寄一次；寄到一半失敗的，5 分鐘後可以再試
create function iv.alert_due(a iv.alerts, p_now timestamptz) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select a.count > 0 and coalesce(a.sent_at <= p_now - interval '1 hour', true) and coalesce(a.trying_at <= p_now - interval '5 minutes', true) $$;
-- 一批一次加上去；同一批（p_batch）再送一次不會重複加。p_items 是 JSON：code, count, first_at, last_at, orders，
-- 以及網站自己在資料庫連不上時寄過（sent_at）、試過（trying_at）的時間：count 可以是 0，只帶時間；比 p_now 晚的當作 p_now。一個代碼只能出現一次。
-- mailed 有值：這一項網站已經自己寄過了。這一批還沒加過就不加，加過就扣掉；它也是編號，同樣只扣一次
-- 一律照代碼的順序鎖，兩台同時寫才不會互相等。回傳有沒有現在該寄的
create function iv.alert_add(p_batch text, p_items text, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i record; a iv.alerts; v_batch uuid := p_batch; v_due boolean := false;
begin
  for i in
    select case when x.code in ('db_down', 'db_error', 'page_error', 'ai_failed', 'ai_usage_lost', 'mail_failed', 'pay_config', 'pay_error', 'pay_stuck', 'pay_deleted', 'sweep_stopped') then x.code else 'other' end as code,
        x.count, x.first_at, x.last_at, x.mailed,
        case when x.sent_at is not null then least(x.sent_at, p_now) end as sent_at, case when x.trying_at is not null then least(x.trying_at, p_now) end as trying_at, array(select o.trade_no from iv.pay_orders o where o.trade_no = any (x.orders) order by o.trade_no limit 20) as orders
      from jsonb_to_recordset(p_items::jsonb) as x(code text, count integer, first_at timestamptz, last_at timestamptz, orders text[], sent_at timestamptz, trying_at timestamptz, mailed uuid)
      order by x.code collate "C"
  loop
    insert into iv.alerts as x (code, count, first_at, last_at, orders, sent_at, trying_at, batches)
      values (i.code, case when i.mailed is null then i.count else 0 end, i.first_at, i.last_at, case when i.mailed is null then i.orders else '{}' end, i.sent_at, i.trying_at, array_remove(array[v_batch, i.mailed], null))
      on conflict (code) do update set
        count = case when v_batch <> all (x.batches) then x.count + excluded.count when i.mailed <> all (x.batches) then greatest(x.count - i.count, 0) else x.count end,
        first_at = case when v_batch = any (x.batches) then x.first_at when x.count = 0 then excluded.first_at when excluded.count = 0 then x.first_at else least(x.first_at, excluded.first_at) end,
        last_at = case when v_batch = any (x.batches) or excluded.count = 0 then x.last_at else greatest(x.last_at, excluded.last_at) end,
        orders = case when v_batch <> all (x.batches) then (x.orders || array(select o from unnest(excluded.orders) o where o <> all (x.orders)))[1:20]
          when i.mailed <> all (x.batches) then array(select o from unnest(x.orders) o where o <> all (i.orders)) else x.orders end,
        sent_at = greatest(x.sent_at, excluded.sent_at), trying_at = greatest(x.trying_at, excluded.trying_at),
        batches = (array(select b from unnest(excluded.batches) b where b <> all (x.batches)) || x.batches)[1:100]
      returning * into a;
    v_due := v_due or iv.alert_due(a, p_now);
  end loop;
  return v_due;
end $$;
-- 領出現在該寄的。寄成功要叫 alert_sent；沒叫就是沒寄成，次數留著，5 分鐘後再領得到
create function iv.alert_take(p_now timestamptz) returns table (code text, count integer, first_at timestamptz, last_at timestamptz, orders text[]) language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.alerts a set trying_at = p_now where a.code in (select x.code from iv.alerts x where iv.alert_due(x, p_now) order by x.code for update skip locked)
    returning a.code, a.count, a.first_at, a.last_at, a.orders $$;
-- 寄出的從次數扣掉；寄的時候又發生的留到下一次
create function iv.alert_sent(p_code text, p_count integer, p_orders text[], p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.alerts a set count = greatest(a.count - greatest(p_count, 0), 0), first_at = a.last_at, orders = array(select x from unnest(a.orders) x where x <> all (coalesce(p_orders, '{}'))), sent_at = p_now, trying_at = null
    where a.code = p_code and a.trying_at is not null $$;

revoke all on function iv.switch_on(text), iv.ai_state(), iv.check_signup_switch(), iv.keep_stopped(), iv.pay_refund_why(uuid, timestamptz), iv.pay_refund_go(uuid, uuid, timestamptz, boolean), iv.ops_mask(text), iv.ops_company_of(text),
  iv.ops_reasons(text), iv.ops_reason_text(text), iv.ops_ticket(text), iv.ops_target(text), iv.ops_begin(text, text, text, text), iv.ops_use(uuid, text[], text), iv.ops_end(uuid, text), iv.ops_orders(uuid, text), iv.ops_company(uuid, text), iv.ops_people(uuid, text), iv.ops_gone(uuid), iv.ops_ai_cost(uuid, date, date),
  iv.ops_status(uuid), iv.ops_history(uuid, integer), iv.ops_refund(uuid, text), iv.ops_settle_refund(uuid, text, text, text, timestamptz), iv.ops_set_company(uuid, text, boolean), iv.ops_set_member(uuid, text, boolean), iv.ops_switch(uuid, text, boolean),
  iv.alert_due(iv.alerts, timestamptz), iv.alert_add(text, text, timestamptz), iv.alert_take(timestamptz), iv.alert_sent(text, integer, text[], timestamptz) from public;
grant execute on function iv.switch_on(text), iv.ai_state(), iv.alert_add(text, text, timestamptz), iv.alert_take(timestamptz), iv.alert_sent(text, integer, text[], timestamptz) to iv_app;
grant execute on function iv.ops_begin(text, text, text, text), iv.ops_end(uuid, text), iv.ops_orders(uuid, text), iv.ops_company(uuid, text), iv.ops_people(uuid, text), iv.ops_gone(uuid), iv.ops_ai_cost(uuid, date, date),
  iv.ops_status(uuid), iv.ops_history(uuid, integer), iv.ops_refund(uuid, text), iv.ops_settle_refund(uuid, text, text, text, timestamptz), iv.ops_set_company(uuid, text, boolean), iv.ops_set_member(uuid, text, boolean), iv.ops_switch(uuid, text, boolean) to iv_ops;
reset role;
