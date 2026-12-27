-- 企業付款：訂單、發票、帳本連到訂單，只能執行收款函式的身分 iv_pay，以及人工結案用的營運身分 iv_ops。約定見 CONTRACT.md「付款」。
-- 一定在 0005 之後套用（用到 tenants.tax_id 與 iv.tax_id_ok）；回復檔是 db/rollback/0006_pay.sql，要比 0005 先回復。
-- 加場次只有 iv_pay 做得到：網站身分（iv_app）就算有漏洞，也不能替自己加。iv_pay 沒有任何一張表的權限，看不到應徵者。
-- 上鎖順序：公司 → 訂單 → 發票。時間由程式傳入，和送給綠界的一致。
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'iv_pay') then create role iv_pay nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'iv_ops') then create role iv_ops nologin; end if;
end $$;
set local role iv_owner;

create table iv.pay_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  -- 綠界的 MerchantTradeNo：英數字、最多 20 碼、永遠不重複
  trade_no text not null unique check (trade_no ~ '^[A-Za-z0-9]{1,20}$'),
  plan text not null check (plan in ('pack20', 'pack60')),
  -- 下單當時的場數與金額，之後改價不影響舊訂單
  credits integer not null check (credits > 0),
  amount integer not null check (amount > 0),
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'expired', 'refunding', 'refunded')),
  tax_id text not null check (iv.tax_id_ok(tax_id)),
  -- 發票的買受人名稱；綠界最多 60 字
  buyer_name text not null check (buyer_name <> '' and length(buyer_name) <= 60),
  carrier text not null check (carrier in ('ecpay', 'mobile')),
  barcode text check (barcode ~ '^/[0-9A-Z+.-]{7}$'),
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  -- 綠界的 TradeNo 與 gwsr（查信用卡明細要用）。長度限制讓卡號放不進 auth_no；銀行授權碼 auth_code 不要存
  ecpay_no text unique check (ecpay_no ~ '^[A-Za-z0-9]{1,20}$'),
  auth_no text check (auth_no ~ '^[0-9]{1,12}$'),
  -- 退款時發現明細的授權時間和付款時間差超過一天，或人工補的單號顯示已經退了：這個單號可能是別筆的，等人更正或結案
  auth_bad_at timestamptz,
  -- 綠界說的付款時間，不是收到通知的時間；7 天從這裡算
  paid_at timestamptz,
  refund_at timestamptz,
  refunded_at timestamptz,
  -- 上一次向綠界查詢或送退款的時間與第幾次：同一筆不會同時送兩次，舊的一次晚回來也認得出來
  tried_at timestamptz,
  tries integer not null default 0,
  -- 營運動手的紀錄（結案、補授權單號、處理發票），只加不改：[{at, db_at, by, result, reason}]，授權單號另有 auth_no 與原本的 was。網站讀不到這一欄
  closings jsonb not null default '[]',
  -- 用不到的手機條碼會清掉（pay_swept），所以可以是空的
  check (barcode is null or carrier = 'mobile'),
  check (status not in ('paid', 'refunding', 'refunded') or (ecpay_no is not null and paid_at is not null)),
  check (status <> 'refunded' or refunded_at is not null),
  unique (tenant_id, id),
  foreign key (tenant_id, created_by) references iv.memberships (tenant_id, account_id)
);
create index on iv.pay_orders (tenant_id, created_at desc);
create index on iv.pay_orders (status, tried_at);

-- 一張訂單最多一張發票，付款成立時同一個交易建立；開票是之後的事，失敗不影響付款
create table iv.pay_invoices (
  order_id uuid primary key,
  -- 稽核用 id 記是哪一筆
  id uuid not null generated always as (order_id) stored,
  tenant_id uuid not null,
  -- 綠界的 RelateNumber：不分大小寫、不重複。重試一定用同一個，才不會重開
  relate_no text not null check (relate_no ~ '^[A-Za-z0-9]{1,30}$'),
  -- todo：還沒確定開好；none：退款了，確定沒開過，不用開
  status text not null default 'todo' check (status in ('todo', 'issued', 'void', 'allowance', 'none')),
  number text check (number ~ '^[A-Z]{2}[0-9]{8}$'),
  issued_at timestamptz,
  tries integer not null default 0,
  tried_at timestamptz,
  -- 手機條碼一直開不成，改存綠界載具的時間；下單時選的 carrier 不改
  ecpay_at timestamptz,
  check ((status in ('issued', 'void', 'allowance')) = (number is not null and issued_at is not null)),
  foreign key (tenant_id, order_id) references iv.pay_orders (tenant_id, id)
);
create unique index on iv.pay_invoices (lower(relate_no));
create index on iv.pay_invoices (tenant_id);

-- 只有一列：排程上次跑完的時間、綠界要求暫停到何時、下單前的驗證暫停到何時。不屬於任何公司，沒有人能直接讀寫，也不寫稽核
create table iv.pay_state (
  id boolean primary key default true check (id),
  swept_at timestamptz,
  paused_until timestamptz,
  checks_paused_until timestamptz
);
insert into iv.pay_state default values;
alter table iv.pay_state enable row level security;

-- 這家公司最近一小時內，下單前向綠界驗證統編與手機條碼的時間；最多 10 次
alter table iv.tenants add column pay_checks timestamptz[] not null default '{}';

-- 帳本連到訂單；舊的帳沒有訂單，所以可以是空的
alter table iv.quota_ledger add column order_id uuid;
alter table iv.quota_ledger add foreign key (tenant_id, order_id) references iv.pay_orders (tenant_id, id);
alter table iv.quota_ledger add check (order_id is null or kind in ('purchase', 'refund'));
create unique index quota_ledger_one_purchase on iv.quota_ledger (order_id) where kind = 'purchase';
create index on iv.quota_ledger (order_id);

-- 不管哪個函式寫錯都成立：訂單狀態先改好才能記帳；加的場數和訂單一樣；退款只能「收回整筆」或「把剛收回的加回來」；收回後一定夠付進行中的
create function iv.check_order_entry() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_credits integer; v_status text; v_back bigint;
begin
  perform 1 from iv.tenants where id = new.tenant_id for no key update;
  select credits, status into v_credits, v_status from iv.pay_orders where id = new.order_id and tenant_id = new.tenant_id;
  if not found or v_status <> (case when new.amount < 0 then 'refunding' else 'paid' end) then raise exception 'pay_mismatch'; end if;
  if new.kind = 'purchase' then
    if new.amount <> v_credits then raise exception 'pay_mismatch'; end if;
    return new;
  end if;
  select coalesce(sum(amount), 0) into v_back from iv.quota_ledger where order_id = new.order_id and kind = 'refund';
  if abs(new.amount) <> v_credits or v_back + new.amount not in (0, -v_credits)
    or not exists (select 1 from iv.quota_ledger where order_id = new.order_id and kind = 'purchase') then raise exception 'pay_mismatch'; end if;
  if new.amount < 0 and iv.balance(new.tenant_id) - iv.pending(new.tenant_id) + new.amount < 0 then raise exception 'refund_used'; end if;
  return new;
end $$;
create trigger check_order_entry before insert on iv.quota_ledger for each row when (new.order_id is not null) execute function iv.check_order_entry();

-- 付款紀錄不能刪；下單的內容、綠界給的編號與發票號碼存了就不能改，連資料庫擁有者也一樣。只有兩個例外：手機條碼可以清成空的；人工補的授權單號可以由營運更正，但要在同一次加上紀錄（pay_note）
create function iv.keep_payment() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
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
do $$ declare t text; begin
  foreach t in array array['pay_orders', 'pay_invoices'] loop
    execute format('create trigger keep_payment before update on iv.%I for each row execute function iv.keep_payment()', t);
    execute format('create trigger keep_rows before delete or truncate on iv.%I for each statement execute function iv.keep_payment()', t);
    execute format('create trigger log_change after insert or delete on iv.%I for each row execute function iv.log_change()', t);
    -- 只是又問了一次綠界的不記：一張沒付的訂單一天會問一百多次
    execute format('create trigger log_update after update on iv.%I for each row when (to_jsonb(old) - ''tries'' - ''tried_at'' is distinct from to_jsonb(new) - ''tries'' - ''tried_at'') execute function iv.log_change()', t);
    execute format('alter table iv.%I enable row level security', t);
    execute format('create policy see on iv.%I for select to iv_app using (tenant_id = iv.tenant() and iv.is_admin())', t);
  end loop;
end $$;

-- 價格只在這裡：網站送什麼金額、場數都沒有用
create function iv.pay_plan(p_plan text) returns table (credits integer, amount integer) language sql immutable set search_path = pg_catalog, pg_temp as $$
  select x.credits, x.amount from (values ('pack20', 20, 2490), ('pack60', 60, 5990)) x (plan, credits, amount) where x.plan = p_plan $$;

-- 發票抬頭能不能用：看得到字、沒有控制字元、最多 60 字。不能用就回 null，不截短
create function iv.pay_buyer(p text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when length(n) <= 60 and n ~ '[^\s\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]' and n !~ '[[:cntrl:]]' then n end from (select iv.plain(p) as n) x $$;

-- 下單的內容對不對、現在能不能下單；不能就丟原因。pay_check 與 pay_start 共用，會鎖住公司。
-- 統編用公司登記的，抬頭就是公司名稱；沒有登記，兩個都要填。登記的公司名稱不能當抬頭（例如超過 60 字）時，也要填抬頭
create function iv.pay_draft(p_plan text, p_carrier text, p_barcode text, p_tax_id text, p_buyer_name text, p_now timestamptz, out v_credits integer, out v_amount integer, out v_tax text, out v_buyer text)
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
-- 給網站：下單前先叫這個，提交之後再去問綠界。內容不對就丟原因，不算次數。
-- 回傳要向綠界檢核的統編，算一次；空的是綠界要求暫停中，這次不要問、照格式收。一家公司一小時最多 10 次，超過丟 check_limit
create function iv.pay_check(p_plan text, p_carrier text, p_barcode text, p_tax_id text, p_buyer_name text, p_now timestamptz) returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v timestamptz[]; v_tax text;
begin
  v_tax := (iv.pay_draft(p_plan, p_carrier, p_barcode, p_tax_id, p_buyer_name, p_now)).v_tax;
  if exists (select 1 from iv.pay_state where greatest(paused_until, checks_paused_until) > p_now) then return null; end if;
  select array(select x from unnest(pay_checks) x where x > p_now - interval '1 hour') into v from iv.tenants where id = iv.tenant();
  if cardinality(v) >= 10 then raise exception 'check_limit'; end if;
  update iv.tenants set pay_checks = v || p_now where id = iv.tenant();
  return v_tax;
end $$;
-- 給網站：下單
create function iv.pay_start(p_plan text, p_carrier text, p_barcode text, p_tax_id text, p_buyer_name text, p_now timestamptz) returns iv.pay_orders
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; d record;
begin
  d := iv.pay_draft(p_plan, p_carrier, p_barcode, p_tax_id, p_buyer_name, p_now);
  insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, barcode, created_by, created_at)
    values (iv.tenant(), 'IV' || upper(left(encode(sha256(uuid_send(gen_random_uuid())), 'hex'), 18)), p_plan, d.v_credits, d.v_amount, d.v_tax, d.v_buyer, p_carrier,
      case when p_carrier = 'mobile' then p_barcode end, iv.me(), p_now) returning * into o;
  return o;
end $$;

-- 給網站：這一筆現在為什麼不能退；可以退就是 null。畫面與退款用同一個。
-- 用掉的（含進行中還沒扣的）先算贈送的，再照付款先後算買的；輪到這一筆才算用過
create function iv.pay_refund_block(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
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

-- 還有沒做完的訂單或發票。付款設定被拿掉時，排程用它決定能不能說做完了；只回有或沒有，分不出是哪家公司，所以給網站
create function iv.pay_unfinished() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.pay_orders where status in ('pending', 'refunding'))
    or exists (select 1 from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id where v.status = 'todo' or (v.status = 'issued' and o.status = 'refunded')) $$;

-- 給網站：開始退款。先鎖公司（和開場、扣場同一把鎖）再檢查，先收回場次才去問綠界。回傳的 tries 是這一次的號碼；
-- tried_at 是空的代表綠界要求暫停中，這次不要送，留給排程
create function iv.pay_refund(p_order uuid, p_now timestamptz) returns iv.pay_orders language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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

-- 以下只給 iv_pay。
-- 付款成立（通知或查詢都用它）。重複送回 false，不多加，但授權單號原本是空的就補上（退款要用）；金額、編號對不上丟 pay_mismatch。停權的公司照加：錢已經收了
create function iv.pay_paid(p_trade_no text, p_amount integer, p_ecpay_no text, p_auth_no text, p_paid_at timestamptz) returns boolean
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
-- 沒付成：failed，或下單滿一天的 expired。只動待付款的；之後真的付了，pay_paid 照樣成立
create function iv.pay_unpaid(p_trade_no text, p_status text, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if (p_status in ('failed', 'expired')) is not true then raise exception 'pay_mismatch'; end if;
  update iv.pay_orders set status = p_status where trade_no = p_trade_no and status = 'pending' and (p_status = 'failed' or created_at <= p_now - interval '1 day');
  return found;
end $$;
-- 排程：領一筆該問綠界的，沒有就 0 列。分三類領，待付款再多也不會擋到別類：refund 退款處理中的，每 10 分鐘；
-- pending 待付款的，下單一小時內每 10 分鐘、之後每小時；late 下單 7 天內失敗或逾時的，每 12 小時（可能其實付了）。
-- 同一類裡最久沒問的先；late 先看公司，最久沒輪到的公司先，一家累積很多筆也不會讓別家等過 7 天。鎖著的跳過，不等。綠界要求暫停時一律不給。不回公司、抬頭、統編與手機條碼
create function iv.pay_next(p_now timestamptz, p_kind text) returns table (id uuid, trade_no text, amount integer, status text, ecpay_no text, auth_no text, tries integer, created_at timestamptz, paid_at timestamptz)
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.pay_orders u set tried_at = p_now, tries = u.tries + 1 where u.id = (
    select o.id from iv.pay_orders o where not exists (select 1 from iv.pay_state where paused_until > p_now)
        and case p_kind when 'refund' then o.status = 'refunding' when 'pending' then o.status = 'pending'
          when 'late' then o.status in ('failed', 'expired') and o.created_at > p_now - interval '7 days' else false end
        and coalesce(o.tried_at, o.created_at) <= p_now - case when p_kind = 'late' then interval '12 hours'
          when p_kind = 'pending' and o.created_at <= p_now - interval '1 hour' then interval '1 hour' else interval '10 minutes' end
      order by case when p_kind = 'late' then (select max(t.tried_at) from iv.pay_orders t where t.tenant_id = o.tenant_id and t.status in ('failed', 'expired') and t.created_at > p_now - interval '7 days') end nulls first,
        coalesce(o.tried_at, o.created_at) limit 1 for no key update skip locked)
    returning u.id, u.trade_no, u.amount, u.status, u.ecpay_no, u.auth_no, u.tries, u.created_at, u.paid_at $$;
-- 驗證暫停中。發票開不成、排程要再驗證一次手機條碼時，送出前先看
create function iv.pay_checks_paused(p_now timestamptz) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.pay_state where greatest(paused_until, checks_paused_until) > p_now) $$;
-- 退款時發現明細的授權時間和付款時間差超過一天：記下來，pay_stuck 馬上列出。只收最後一次的回報
create function iv.pay_auth_bad(p_order uuid, p_tries integer, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update iv.pay_orders set auth_bad_at = p_now where id = p_order and status = 'refunding' and tries = p_tries and auth_bad_at is null;
  return found;
end $$;
-- 退款完成。沒送過發票的就不用開；送過的（不管有沒有開成）留給 pay_invoice_next
create function iv.pay_refunded(p_order uuid, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_status text;
begin
  select status into v_status from iv.pay_orders where id = p_order for no key update;
  if v_status = 'refunded' then return false; end if;
  if v_status is distinct from 'refunding' then raise exception 'refund_state'; end if;
  update iv.pay_orders set status = 'refunded', refunded_at = p_now, tried_at = null where id = p_order;
  update iv.pay_invoices set status = 'none' where order_id = p_order and status = 'todo' and tries = 0;
  return true;
end $$;
-- 退款時明細顯示已取消或已退。綠界自己給的單號就是退完了，回 true；人工補的可能是別筆，不能當成退完：
-- 記下來、pay_stuck 馬上列出，回 false，等人到後台確認後結案。只收最後一次的回報
create function iv.pay_refund_seen(p_order uuid, p_tries integer, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders;
begin
  select * into o from iv.pay_orders where id = p_order for no key update;
  if o.status = 'refunding' and exists (select 1 from jsonb_array_elements(o.closings) c where c ->> 'auth_no' = o.auth_no) then
    perform iv.pay_auth_bad(p_order, p_tries, p_now);
    return false;
  end if;
  perform iv.pay_refunded(p_order, p_now);
  return true;
end $$;
-- 綠界明確拒絕而且確定一毛都沒退：場次加回來。p_tries 不是最後一次就不做（回 false）：舊的一次晚回來時，新的一次可能正在退
create function iv.pay_refund_failed(p_order uuid, p_tries integer) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders;
begin
  perform 1 from iv.tenants where id = (select tenant_id from iv.pay_orders where id = p_order) for no key update;
  select * into o from iv.pay_orders where id = p_order for no key update;
  if not found or o.status <> 'refunding' or o.tries is distinct from p_tries then return false; end if;
  update iv.pay_orders set status = 'paid', tried_at = null where id = o.id;
  insert into iv.quota_ledger (tenant_id, kind, amount, order_id) values (o.tenant_id, 'refund', o.credits, o.id);
  return true;
end $$;
-- 排程：領一張該處理的發票。work 是 issue（開）或 cancel（訂單已退款：作廢或折讓）。
-- tries 大於 1，或 cancel 而 number 是空的：上次可能其實開好了，先用 relate_no 查。
-- 退款還沒有結果的不領。連續失敗就隔久一點，最多約 3 小時
create function iv.pay_invoice_next(p_now timestamptz) returns table (order_id uuid, work text, relate_no text, tries integer, number text, issued_at timestamptz,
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
-- 手機條碼一直開不成：之後改存綠界載具，馬上可以再領。自訂編號與 tries 不變，所以下次還是會先查有沒有開過。只收最後一次的回報
create function iv.pay_invoice_to_ecpay(p_order uuid, p_tries integer, p_now timestamptz) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.pay_orders where id = p_order and carrier = 'mobile' for no key update;
  if not found or p_now is null then return false; end if;
  update iv.pay_invoices set ecpay_at = p_now, tried_at = null where order_id = p_order and status = 'todo' and ecpay_at is null and tries = p_tries;
  return found;
end $$;
-- 記發票結果：issued 要帶號碼與開立時間；void、allowance 只能是已開立而且已退款的；none（查過確定沒開）只收最後一次的回報
create function iv.pay_invoice_done(p_order uuid, p_tries integer, p_status text, p_number text, p_issued_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.pay_invoices; v_refunded boolean;
begin
  -- 先鎖訂單：和退款完成同時發生時，才看得到最新的狀態
  select status = 'refunded' into v_refunded from iv.pay_orders where id = p_order for no key update;
  select * into i from iv.pay_invoices where order_id = p_order for no key update;
  if not found or p_status is null then raise exception 'pay_mismatch'; end if;
  if p_status = 'issued' then
    if p_number is null or p_issued_at is null or (i.number is not null and i.number <> p_number) then raise exception 'pay_mismatch'; end if;
    if i.number is not null then return false; end if;
    -- 之後要作廢的話從頭算
    update iv.pay_invoices set status = 'issued', number = p_number, issued_at = p_issued_at, tries = 0, tried_at = null where order_id = p_order;
  elsif p_status in ('void', 'allowance') then
    if i.status = p_status then return false; end if;
    if i.status <> 'issued' or not v_refunded then raise exception 'pay_mismatch'; end if;
    update iv.pay_invoices set status = p_status where order_id = p_order;
  elsif p_status = 'none' then
    if i.status <> 'todo' or not v_refunded or i.tries is distinct from p_tries then return false; end if;
    update iv.pay_invoices set status = 'none' where order_id = p_order;
  else raise exception 'pay_mismatch'; end if;
  return true;
end $$;
-- 排程跑完了；超過 60 分鐘沒有記到，pay_start 就不收新訂單。
-- 順便清掉用不到的手機條碼：發票開好而且過了 7 天退款期，或退款與發票都處理完，或沒付成而且下單滿 30 天（排程只補查 7 天內的）
create function iv.pay_swept(p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.pay_orders set barcode = null where id in (
    select o.id from iv.pay_orders o left join iv.pay_invoices v on v.order_id = o.id where o.barcode is not null
      and ((o.status = 'paid' and v.status = 'issued' and o.paid_at <= p_now - interval '168 hours') or (o.status = 'refunded' and v.status in ('void', 'allowance', 'none')) or (o.status in ('failed', 'expired') and o.created_at <= p_now - interval '30 days'))
    for no key update of o skip locked);
  update iv.pay_state set swept_at = p_now $$;
-- 綠界回 403：30 分鐘內 pay_next 與 pay_invoice_next 都不給工作。每筆自己的重試時間不動
create function iv.pay_pause(p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.pay_state set paused_until = p_now + interval '30 minutes' $$;

-- 驗證統編與手機條碼時收到 403：只停驗證 30 分鐘，退款與發票照常
create function iv.pay_pause_checks(p_now timestamptz) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.pay_state set checks_paused_until = p_now + interval '30 minutes' $$;

-- 給排程與營運：卡超過 24 小時的退款（refund）與該開、該作廢的發票（invoice），以及退款要用的授權單號有問題的（auth）：找了 1 小時還沒有，或可能是別筆的、人工補的卻顯示已經退了（馬上列）。只有訂單編號，沒有公司與個資
create function iv.pay_stuck(p_now timestamptz) returns table (kind text, trade_no text, since timestamptz) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.kind, x.trade_no, x.since from (
    select case when o.auth_no is null or o.auth_bad_at is not null then 'auth' else 'refund' end, o.trade_no, coalesce(o.auth_bad_at, o.refund_at), case when o.auth_bad_at is not null then interval '0' when o.auth_no is null then interval '1 hour' else interval '24 hours' end from iv.pay_orders o where o.status = 'refunding'
    union all
    select 'invoice', o.trade_no, case o.status when 'paid' then o.paid_at else o.refunded_at end, interval '24 hours' from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id
      where (v.status = 'todo' and o.status in ('paid', 'refunded')) or (v.status = 'issued' and o.status = 'refunded')
  ) x (kind, trade_no, since, wait) where x.since < p_now - x.wait order by x.since $$;

-- 營運動手都要有理由，連同時間、帳號、做了什麼記進訂單。
-- p_now 是營運人員自己填的（填晚一點就能跳過 5 分鐘），所以另外記資料庫的時間 db_at，亂填看得出來。
-- 有給授權單號就一起改，紀錄裡留下新的與原本的
create function iv.pay_note(p_order uuid, p_result text, p_reason text, p_now timestamptz, p_auth_no text default null) returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_reason text := iv.plain(p_reason);
begin
  if p_now is null then raise exception 'pay_mismatch'; end if;
  if (v_reason ~ '[^\s\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]' and length(v_reason) <= 500) is not true then raise exception 'bad_reason'; end if;
  update iv.pay_orders set closings = closings || (jsonb_build_object('at', p_now, 'db_at', now(), 'by', session_user, 'result', p_result, 'reason', v_reason)
      || case when p_auth_no is null then '{}' else jsonb_build_object('auth_no', p_auth_no, 'was', auth_no) end),
    auth_no = coalesce(p_auth_no, auth_no), auth_bad_at = case when p_auth_no is null then auth_bad_at end where id = p_order;
end $$;
-- 只給營運：人到綠界後台看過，確定錢退了（true）或一毛都沒退（false，場次加回來）。
-- 剛被領走的不給結：那一次可能正在送，結成「沒退」之後又退成功，場次和錢就都給了
create function iv.pay_close_refund(p_trade_no text, p_refunded boolean, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders;
begin
  if p_refunded is null or p_now is null then raise exception 'pay_mismatch'; end if;
  perform 1 from iv.tenants where id = (select tenant_id from iv.pay_orders where trade_no = p_trade_no) for no key update;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  if o.status <> 'refunding' then raise exception 'refund_state'; end if;
  if o.tried_at > p_now - interval '5 minutes' then raise exception 'refund_busy'; end if;
  perform iv.pay_note(o.id, case when p_refunded then 'refunded' else 'not_refunded' end, p_reason, p_now);
  if p_refunded then perform iv.pay_refunded(o.id, p_now); else perform iv.pay_refund_failed(o.id, o.tries); end if;
end $$;
-- 只給營運：把後台看到的授權單號補上去，退款由排程接著做。人工補錯的，還沒退成之前可以更正；別張訂單已經有的不收
create function iv.pay_set_auth(p_trade_no text, p_auth_no text, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_no text := ltrim(p_auth_no, '0');
begin
  if (p_auth_no ~ '^[0-9]{1,12}$' and v_no <> '') is not true or p_now is null then raise exception 'pay_mismatch'; end if;
  -- 兩個人同時把同一個單號補到兩張訂單：後到的要看得到先到的
  perform pg_advisory_xact_lock(hashtextextended('pay_auth:' || v_no, 0));
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  if o.status not in ('paid', 'refunding') or ltrim(o.auth_no, '0') = v_no then raise exception 'auth_state'; end if;
  -- 只有人工補的才能更正；綠界自己給的不能改，到後台退好再結案
  if o.auth_no is not null and not exists (select 1 from jsonb_array_elements(o.closings) c where c ->> 'auth_no' = o.auth_no) then raise exception 'auth_state'; end if;
  -- 正在用原本的單號退款時不能換
  if o.auth_no is not null and o.tried_at > p_now - interval '5 minutes' then raise exception 'refund_busy'; end if;
  if exists (select 1 from iv.pay_orders x where x.id <> o.id and ltrim(x.auth_no, '0') = v_no) then raise exception 'auth_taken'; end if;
  perform iv.pay_note(o.id, 'auth_no', p_reason, p_now, v_no);
end $$;
-- 只給營運：這張發票改存綠界載具，由排程重開
create function iv.pay_invoice_ecpay(p_trade_no text, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; i iv.pay_invoices;
begin
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  select * into i from iv.pay_invoices where order_id = o.id for no key update;
  if i.tried_at > p_now - interval '5 minutes' then raise exception 'invoice_busy'; end if;
  perform iv.pay_note(o.id, 'invoice_ecpay', p_reason, p_now);
  if (o.status = 'paid' and iv.pay_invoice_to_ecpay(o.id, i.tries, p_now)) is not true then raise exception 'invoice_state'; end if;
end $$;
-- 只給營運：已經在綠界後台自己開好（issued，要帶號碼與開立時間）、作廢（void）或折讓（allowance），排程不要再做
create function iv.pay_invoice_by_hand(p_trade_no text, p_status text, p_number text, p_issued_at timestamptz, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; i iv.pay_invoices;
begin
  if (p_status in ('issued', 'void', 'allowance')) is not true then raise exception 'pay_mismatch'; end if;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  select * into i from iv.pay_invoices where order_id = o.id for no key update;
  if i.tried_at > p_now - interval '5 minutes' then raise exception 'invoice_busy'; end if;
  if (i.status = case when p_status = 'issued' then 'todo' else 'issued' end and (p_status = 'issued' or o.status = 'refunded')) is not true then raise exception 'invoice_state'; end if;
  perform iv.pay_note(o.id, 'invoice_' || p_status, p_reason, p_now);
  perform iv.pay_invoice_done(o.id, i.tries, p_status, p_number, p_issued_at);
end $$;

-- 權限：先全部收回，再逐項給。網站只讀畫面要的欄位，一欄都寫不進
revoke all on function iv.check_order_entry(), iv.keep_payment(), iv.pay_plan(text), iv.pay_buyer(text), iv.pay_draft(text, text, text, text, text, timestamptz), iv.pay_start(text, text, text, text, text, timestamptz), iv.pay_refund_block(uuid, timestamptz),
  iv.pay_refund(uuid, timestamptz), iv.pay_unfinished(), iv.pay_check(text, text, text, text, text, timestamptz), iv.pay_paid(text, integer, text, text, timestamptz), iv.pay_unpaid(text, text, timestamptz), iv.pay_next(timestamptz, text), iv.pay_checks_paused(timestamptz), iv.pay_auth_bad(uuid, integer, timestamptz), iv.pay_refund_seen(uuid, integer, timestamptz), iv.pay_refunded(uuid, timestamptz),
  iv.pay_refund_failed(uuid, integer), iv.pay_invoice_next(timestamptz), iv.pay_invoice_to_ecpay(uuid, integer, timestamptz), iv.pay_invoice_done(uuid, integer, text, text, timestamptz),
  iv.pay_swept(timestamptz), iv.pay_pause(timestamptz), iv.pay_pause_checks(timestamptz), iv.pay_stuck(timestamptz), iv.pay_note(uuid, text, text, timestamptz, text), iv.pay_close_refund(text, boolean, text, timestamptz),
  iv.pay_set_auth(text, text, text, timestamptz), iv.pay_invoice_ecpay(text, text, timestamptz), iv.pay_invoice_by_hand(text, text, text, timestamptz, text, timestamptz) from public;
grant select (id, tenant_id, trade_no, plan, credits, amount, status, tax_id, carrier, barcode, created_by, created_at, paid_at, refunded_at) on iv.pay_orders to iv_app;
grant select (order_id, tenant_id, status, number, issued_at, ecpay_at) on iv.pay_invoices to iv_app;
grant execute on function iv.pay_start(text, text, text, text, text, timestamptz), iv.pay_refund_block(uuid, timestamptz), iv.pay_refund(uuid, timestamptz), iv.pay_unfinished(), iv.pay_check(text, text, text, text, text, timestamptz) to iv_app;
grant usage on schema iv to iv_pay, iv_ops;
grant execute on function iv.pay_paid(text, integer, text, text, timestamptz), iv.pay_unpaid(text, text, timestamptz), iv.pay_next(timestamptz, text), iv.pay_checks_paused(timestamptz), iv.pay_auth_bad(uuid, integer, timestamptz), iv.pay_refund_seen(uuid, integer, timestamptz), iv.pay_refunded(uuid, timestamptz),
  iv.pay_refund_failed(uuid, integer), iv.pay_invoice_next(timestamptz), iv.pay_invoice_to_ecpay(uuid, integer, timestamptz), iv.pay_invoice_done(uuid, integer, text, text, timestamptz),
  iv.pay_swept(timestamptz), iv.pay_pause(timestamptz), iv.pay_pause_checks(timestamptz), iv.pay_stuck(timestamptz) to iv_pay;
grant execute on function iv.pay_stuck(timestamptz), iv.pay_close_refund(text, boolean, text, timestamptz), iv.pay_set_auth(text, text, text, timestamptz),
  iv.pay_invoice_ecpay(text, text, timestamptz), iv.pay_invoice_by_hand(text, text, text, timestamptz, text, timestamptz) to iv_ops;
reset role;
