-- 公司停止使用：匯出整家公司、要求刪除、7 天後由排程真的刪。回復在 db/rollback/0015_leave.sql。約定見 CONTRACT.md「公司停止使用」。
--  * 公司狀態多了 deleting（開始刪了，不能回頭）與 deleted（只剩空殼與依法要留的付款紀錄）。只有 iv.leave_run 會改成這兩個。
--  * 原本不能刪的東西，只有在公司是 deleting 時刪得掉。看的是資料表裡的狀態，不是連線自己說的設定，所以網站身分打不開。
--  * 上鎖順序：公司 → 應徵者 → 其他；開場、下單、退款、取消、到期都先鎖公司，鎖住後重查。
set local role iv_owner;
set local lock_timeout = '5s';
lock table iv.tenants, iv.pay_orders, iv.pay_invoices, iv.quota_ledger, iv.audit in access exclusive mode;

alter table iv.tenants drop constraint tenants_status_check, add constraint tenants_status_check check (status in ('active', 'suspended', 'deleting', 'deleted'));
create function iv.keep_deleted() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' or old.status = 'deleted' or (old.status = 'deleting' and new.status not in ('deleting', 'deleted')) then raise exception 'company_deleted'; end if;
  return new;
end $$;
create trigger keep_deleted before update or delete on iv.tenants for each row when (old.status in ('deleting', 'deleted')) execute function iv.keep_deleted();

-- 一次要求一列。網站完全碰不到，只能走下面的函式。刪完留一列：哪家公司、什麼時候要求與刪完、統編的比對值；沒有人、沒有公司名稱
create table iv.leavings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  asked_by uuid,
  asked_at timestamptz not null default clock_timestamp(),
  due_at timestamptz not null,
  canceled_by uuid,
  canceled_at timestamptz,
  done_at timestamptz,
  -- 統編加上主機的密鑰一起雜湊（iv.tax_mark）。統編只有 8 碼，單獨雜湊一下子就能全部試完；沒有密鑰就猜不回來
  mark text,
  -- 開始刪的那一刻還剩幾場。場次帳會跟著刪，留這個數字，之後客服才能照約定處理；怎麼退不在這裡決定
  credits_left bigint,
  -- 上一次刪不動的時間與代碼（SQLSTATE）。只有代碼：錯誤內容可能帶到個資。刪完或取消就清掉
  failed_at timestamptz,
  failed_code text check (failed_code ~ '^[0-9A-Z]{5}$'),
  -- 上一次是小批（最多 20 位）也太慢：這次排程不再試它。整批太慢的還是 false，同一次接著用小批試
  failed_small boolean not null default false,
  check (canceled_at is null or (done_at is null and mark is null)),
  check (done_at is null or (asked_by is null and canceled_by is null)),
  foreign key (tenant_id, asked_by) references iv.memberships (tenant_id, account_id),
  foreign key (tenant_id, canceled_by) references iv.memberships (tenant_id, account_id)
);
create unique index leavings_one_open on iv.leavings (tenant_id) where canceled_at is null and done_at is null;
create index on iv.leavings (mark) where done_at is not null;
-- 一次匯出：公司佔前面 company 份，後面有哪些人、各在公司之後的第幾份；一個人太大時佔好幾份，連著放。只有編號與檢查碼，24 小時就失效，排程清掉。
-- sums：分成好幾份的那幾個（公司是 company，其他是應徵者編號）產生時的檢查碼；內容變了，前後幾份就接不起來
create table iv.leave_exports (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  account_id uuid not null,
  made_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  people uuid[] not null,
  parts integer[] not null,
  company integer not null default 1 check (company > 0),
  sums jsonb not null default '{}',
  check (cardinality(people) = cardinality(parts)),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id)
);
create index on iv.leave_exports (tenant_id, account_id, made_at desc);
-- 刪能力、告知、成員時，資料庫要確認沒有別的列還指著它。沒有這些索引，每刪一列就要把全部公司的逐字稿、評分翻一遍
create index lines_edited on iv.lines (tenant_id, edited_by) where edited_by is not null;
create index scores_tenant on iv.scores (tenant_id);
create index ai_scores_tenant on iv.ai_scores (tenant_id);
create index requests_tenant on iv.requests (tenant_id);
create index consents_tenant on iv.consents (tenant_id);
create index invites_tenant on iv.invites (tenant_id);
alter table iv.leavings enable row level security;
alter table iv.leave_exports enable row level security;
-- 刪不動的代碼不是人做的事，不寫稽核
create trigger log_change after insert or delete or update of asked_by, asked_at, due_at, canceled_by, canceled_at, done_at, mark, credits_left on iv.leavings for each row execute function iv.log_change();
-- 清掉過期的不記
create trigger log_change after insert on iv.leave_exports for each row execute function iv.log_change();

create function iv.purging(p_tenant uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.tenants where id = p_tenant and status = 'deleting') $$;
create function iv.leaving(p_tenant uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.leavings where tenant_id = p_tenant and canceled_at is null and done_at is null) $$;
create function iv.tax_mark(p_tax_id text, p_key text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when length(p_key) >= 32 then encode(sha256(convert_to(p_key || ':' || p_tax_id, 'UTF8')), 'hex') end $$;

-- ---- 原本不能刪的，刪除公司時放行 ----
create or replace function iv.check_standard() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if iv.purging(old.tenant_id) then return old; end if;
  end if;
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
  if tg_op = 'DELETE' then
    if iv.purging(old.tenant_id) then return old; end if;
  end if;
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
  if tg_op = 'DELETE' then
    if iv.purging(old.tenant_id) then return old; end if;
  end if;
  if old.published_at is not null then raise exception 'notice_published'; end if;
  if tg_op = 'DELETE' then return old; end if;
  if new.published_at is not null and iv.from_site() then new.published_at := now(); end if;
  return new;
end $$;
create or replace function iv.keep_lead() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if iv.purging(old.tenant_id) then return null; end if;
  end if;
  perform 1 from iv.jobs where id = old.job_id for no key update;
  if old.lead and not iv.has_lead(old.job_id) then raise exception 'last_lead'; end if;
  return null;
end $$;
create or replace function iv.keep_payment() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
declare o jsonb; n jsonb; k text;
begin
  -- 公司刪完之後，保留年限到了才刪得掉（iv.leave_run）；刪了才收到的錢，還沒有人處理就不行
  if tg_op = 'DELETE' then
    if exists (select 1 from iv.tenants where id = old.tenant_id and status = 'deleted') and (to_jsonb(old) ->> 'gone_open')::boolean is not true then return old; end if;
  end if;
  if tg_op <> 'UPDATE' then raise exception 'append_only'; end if;
  o := to_jsonb(old); n := to_jsonb(new);
  -- 刪除公司時只去掉和人有關的欄位，其他一個字都不能動
  if tg_table_name = 'pay_orders' and iv.purging(old.tenant_id) and o - 'created_by' - 'barcode' - 'closings' = n - 'created_by' - 'barcode' - 'closings'
    and n ->> 'created_by' is null and n ->> 'barcode' is null then return new; end if;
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
-- 稽核與帳本：整句擋改成一列一列擋，才分得出是哪家公司的
create function iv.keep_log() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if iv.purging(old.tenant_id) then return old; end if;
  raise exception 'audit_is_append_only';
end $$;
drop trigger no_change on iv.audit;
create trigger no_change before update on iv.audit for each statement execute function iv.no_change();
create trigger keep_log before delete on iv.audit for each row execute function iv.keep_log();
drop trigger no_change on iv.quota_ledger;
create trigger no_change before update or truncate on iv.quota_ledger for each statement execute function iv.no_change();
create trigger keep_log before delete on iv.quota_ledger for each row execute function iv.keep_log();
drop trigger keep_rows on iv.pay_orders;
drop trigger keep_rows on iv.pay_invoices;
create trigger keep_rows before truncate on iv.pay_orders for each statement execute function iv.keep_payment();
create trigger keep_rows before truncate on iv.pay_invoices for each statement execute function iv.keep_payment();
create trigger keep_row before delete on iv.pay_orders for each row execute function iv.keep_payment();
create trigger keep_row before delete on iv.pay_invoices for each row execute function iv.keep_payment();
-- 下單的人可以拿掉，但只有刪除公司時
alter table iv.pay_orders alter column created_by drop not null;

-- ---- 公司開始刪之後才收到的錢 ----
-- 訂單逾期、公司刪了，綠界才通知付款成功。true 是還沒有人處理；處理完改回 false，怎麼處理的在 closings
alter table iv.pay_orders add column gone_open boolean not null default false;
create or replace function iv.pay_paid(p_trade_no text, p_amount integer, p_ecpay_no text, p_auth_no text, p_paid_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_gone boolean;
begin
  -- 先鎖公司再看狀態：和正在刪的那一批分出先後
  select status in ('deleting', 'deleted') into v_gone from iv.tenants where id = (select tenant_id from iv.pay_orders where trade_no = p_trade_no) for no key update;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found or p_amount is distinct from o.amount or p_ecpay_no is null or p_paid_at is null
    or (o.ecpay_no is not null and o.ecpay_no <> p_ecpay_no) then raise exception 'pay_mismatch'; end if;
  if o.status in ('paid', 'refunding', 'refunded') then
    if o.auth_no is null and p_auth_no is not null then update iv.pay_orders set auth_no = p_auth_no where id = o.id; end if;
    return false;
  end if;
  update iv.pay_orders set status = 'paid', ecpay_no = p_ecpay_no, auth_no = p_auth_no, paid_at = p_paid_at, tried_at = null, gone_open = v_gone where id = o.id;
  -- 公司已經刪了（或正在刪）：錢照實記，場次與發票都不給，pay_stuck 馬上列出，由人決定
  if v_gone then return true; end if;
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
    union all
    select 'deleted', o.trade_no, o.paid_at, interval '0' from iv.pay_orders o where o.gone_open
  ) x (kind, trade_no, since, wait) where x.since < p_now - x.wait or x.kind = 'deleted' order by x.since $$;
-- 只給營運：到綠界後台處理完才叫。退了（true，不帶發票），或決定收下並自己開好發票（false，要帶號碼與開立時間）。場次兩種都不給。
-- 收下之後才退的：在後台退款並作廢那張發票，再用 true 結一次，兩筆紀錄都留著。退過的、一般訂單都不行
create function iv.pay_close_deleted(p_trade_no text, p_refunded boolean, p_number text, p_issued_at timestamptz, p_reason text, p_now timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders;
begin
  if p_refunded is null or p_now is null or p_refunded <> (p_number is null) or p_refunded <> (p_issued_at is null) then raise exception 'pay_mismatch'; end if;
  perform 1 from iv.tenants where id = (select tenant_id from iv.pay_orders where trade_no = p_trade_no) for no key update;
  select * into o from iv.pay_orders where trade_no = p_trade_no for no key update;
  if not found then raise exception 'not_found'; end if;
  -- deleted_kept 只有這裡會寫，所以看得出是收下過的
  if not o.gone_open and not (p_refunded and o.status = 'paid' and o.closings @> '[{"result": "deleted_kept"}]') then raise exception 'refund_state'; end if;
  perform iv.pay_note(o.id, case when p_refunded then 'deleted_refunded' else 'deleted_kept' end, p_reason, p_now);
  if p_refunded then
    update iv.pay_orders set status = 'refunded', refunded_at = p_now, tried_at = null, gone_open = false where id = o.id;
    update iv.pay_invoices set status = 'void' where order_id = o.id;
  else
    update iv.pay_orders set gone_open = false where id = o.id;
    insert into iv.pay_invoices (order_id, tenant_id, relate_no, status, number, issued_at) values (o.id, o.tenant_id, o.trade_no, 'issued', p_number, p_issued_at);
  end if;
end $$;

-- ---- 等待刪除時不能開新面試、不能買場次。已經開始的照常，退款照常，已經付的錢照樣入帳 ----
create or replace function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if p_mode is null or p_mode not in ('room', 'call', 'manual') then raise exception 'bad_mode'; end if;
  if not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  select * into i from iv.interviews where id = p_id;
  -- 手動的也要先鎖公司（只是共用）：和要求刪除公司的人分出先後
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; else perform 1 from iv.tenants where id = i.tenant_id for share; end if;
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
  if iv.leaving(i.tenant_id) then raise exception 'company_leaving'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;
-- pay_start 已經先鎖公司，這裡看得到剛提出的要求
create function iv.check_leaving() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.created_by is null then raise exception 'forbidden'; end if;
  if iv.leaving(new.tenant_id) then raise exception 'company_leaving'; end if;
  return new;
end $$;
create trigger check_leaving before insert on iv.pay_orders for each row execute function iv.check_leaving();

-- ---- 誰能用：啟用中的公司管理員；公司停權也可以。只有這裡的函式用它，其他頁面照舊進不來 ----
create function iv.leave_admin() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.tenant_id = iv.tenant() and m.account_id = iv.me() and m.active and m.is_admin and t.status in ('active', 'suspended')) $$;
-- 停權公司的管理員登入。只有從「停止使用」那一頁開始的登入才叫它；一般登入照舊不行
create function iv.leave_sign_in(p_email text, p_sub text) returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare a iv.accounts;
begin
  select * into a from iv.accounts where email = lower(btrim(p_email)) for update;
  if a.id is null or not exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id
      where m.account_id = a.id and m.active and m.is_admin and t.status = 'suspended') then return null; end if;
  if a.google_sub is null then
    if exists (select 1 from iv.accounts where google_sub = p_sub) then raise exception 'rebind'; end if;
    update iv.accounts set google_sub = p_sub where id = a.id;
  elsif a.google_sub <> p_sub then raise exception 'rebind'; end if;
  return a.id;
end $$;
create function iv.leave_companies() returns table (tenant_id uuid, tenant_name text, status text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.id, t.name, t.status from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.account_id = iv.me() and m.active and m.is_admin and t.status in ('active', 'suspended', 'deleting') order by t.name, t.id $$;

-- 還不能刪的原因：pending 付款還沒確定、refund 退款處理中、invoice 發票還沒開好或還沒作廢
create function iv.leave_stuck(p_tenant uuid) returns text[] language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select array_remove(array[
    case when exists (select 1 from iv.pay_orders where tenant_id = p_tenant and status = 'pending') then 'pending' end,
    case when exists (select 1 from iv.pay_orders where tenant_id = p_tenant and status = 'refunding') then 'refund' end,
    case when exists (select 1 from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id where v.tenant_id = p_tenant
      and (v.status = 'todo' or (v.status = 'issued' and o.status = 'refunded'))) then 'invoice' end], null) $$;

-- 給畫面。不是管理員就 0 列
create function iv.leave_view() returns table (status text, asked_name text, asked_at timestamptz, due_at timestamptz, stuck text[], credits bigint, people bigint, backup_days integer,
  export_id uuid, export_at timestamptz, export_until timestamptz, export_parts integer, export_company integer)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.status, m.name, l.asked_at, l.due_at, iv.leave_stuck(t.id), iv.balance(t.id), (select count(*) from iv.candidates c where c.tenant_id = t.id),
    (select n.backup_days from iv.notices n where n.tenant_id = t.id and n.published_at is not null order by n.version desc limit 1),
    e.id, e.made_at, e.expires_at, case when e.id is not null then (select coalesce(max(x), 0) + e.company from unnest(e.parts) x) end, e.company
    from iv.tenants t left join iv.leavings l on l.tenant_id = t.id and l.canceled_at is null and l.done_at is null
    left join iv.memberships m on m.tenant_id = t.id and m.account_id = l.asked_by
    left join lateral (select * from iv.leave_exports x where x.tenant_id = t.id and x.account_id = iv.me() and x.expires_at > clock_timestamp() order by x.made_at desc limit 1) e on true
    where t.id = iv.tenant() and iv.leave_admin() $$;

-- 要求刪除：公司名稱要一字不差。鎖住公司後重查身分；同時有人先提出就是 leave_asked。回傳哪一刻起可以刪
create function iv.leave_ask(p_name text, p_key text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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
-- 取消：任何一位管理員都可以，只要還沒真的開始刪（卡在付款時，過了 7 天也還能取消）
create function iv.leave_cancel() returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from iv.leave_companies() c where c.tenant_id = iv.tenant()) then raise exception 'forbidden'; end if;
  perform 1 from iv.tenants where id = iv.tenant() for no key update;
  -- 等鎖的時候可能已經開始刪，或整家刪完了
  if exists (select 1 from iv.tenants where id = iv.tenant() and status in ('deleting', 'deleted')) then raise exception 'leave_started'; end if;
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  update iv.leavings set canceled_at = clock_timestamp(), canceled_by = iv.me(), mark = null, failed_at = null, failed_code = null where tenant_id = iv.tenant() and canceled_at is null and done_at is null;
  if not found then raise exception 'leave_none'; end if;
end $$;

-- ---- 匯出整家公司 ----
-- 一份最多約 3 MB（平台一次最多回 4.5 MB）。大小一律往大的估：雙引號會變兩個，每一列前面都有職缺、編號、姓名與那一場的時間。
-- 一位應徵者全部寫出來最多幾個位元組，只用來分份；欠分的人實際會更小。已停用的只有一列說明
create function iv.leave_size(p_candidate uuid) returns bigint language sql stable set search_path = pg_catalog, pg_temp as $$
  select case when iv.stopped_at(c.id, now()) then w.p else (12 * w.p
    + coalesce((select 2 * w.p + octet_length(replace(r.body, '"', '""')) from iv.resumes r where r.candidate_id = c.id), 0)
    + (select count(*) * w.p from iv.consents x where x.candidate_id = c.id)
    + coalesce((select sum(2 * w.p + 400 + octet_length(replace(x.body, '"', '""')) + octet_length(replace(coalesce(x.result, ''), '"', '""'))) from iv.requests x where x.candidate_id = c.id), 0)
    + coalesce((select sum(w.p + octet_length(replace(x.text, '"', '""'))) from iv.lines x join iv.interviews i on i.id = x.interview_id where i.candidate_id = c.id), 0)
    + coalesce((select sum(w.p + 1100 + octet_length(replace(x.reason, '"', '""'))) from iv.scores x join iv.interviews i on i.id = x.interview_id where i.candidate_id = c.id and x.submitted_at is not null), 0)
    + coalesce((select sum(w.p * (1 + length(x.quotes::text) / 25000) + 800 + octet_length(replace(x.reason, '"', '""')) + 2 * octet_length(x.quotes::text) + 20 * cardinality(x.line_ids)) from iv.ai_scores x join iv.interviews i on i.id = x.interview_id where i.candidate_id = c.id), 0)
    + coalesce((select sum(w.p + 400 + octet_length(replace(x.reason, '"', '""'))) from iv.decisions x where x.candidate_id = c.id), 0))::bigint end
    from iv.candidates c join iv.jobs j on j.id = c.job_id cross join lateral (select 400 + octet_length(replace(j.title, '"', '""')) + octet_length(replace(c.name, '"', '""')) as p) w where c.id = p_candidate $$;
-- 太大的公司或一位應徵者切成好幾份，照原本的順序，一列都不切開、不重複；每一份都帶基本資料，看得出是誰的。切好的每一份形狀都和原本一樣
create function iv.leave_slices(p jsonb) returns table (piece integer, x jsonb) language sql immutable set search_path = pg_catalog, pg_temp as $$
  with whole as (
    -- 一個職缺的評分標準可能很多：每 5 項能力切一段，職缺的說明與成員只放在第一段。後面的段標 more，寫檔案時不再出一列職缺
    select case when p ? 'jobs' then p || jsonb_build_object('jobs', coalesce((select jsonb_agg(j.v || case when c = 0 then '{}'::jsonb else '{"body": "", "team": [], "more": true}' end
        || jsonb_build_object('skills', coalesce((select jsonb_agg(s.v order by s.i) from jsonb_array_elements(j.v -> 'skills') with ordinality s (v, i) where (s.i - 1) / 5 = c), '[]')) order by j.i, c)
      from jsonb_array_elements(p -> 'jobs') with ordinality j (v, i) cross join lateral generate_series(0, greatest(jsonb_array_length(j.v -> 'skills') - 1, 0) / 5) c), '[]')) else p end as v,
      1200 + 2 * octet_length(coalesce(p ->> 'job', '')) + 2 * octet_length(coalesce(p ->> 'name', '')) as w
  ), keys as (
    select k.key, k.ord from unnest(array['resume', 'consents', 'requests', 'members', 'jobs', 'notices', 'ledger', 'orders', 'lines', 'scores', 'ai', 'decisions']) with ordinality k (key, ord) where p ? k.key
  ), items as (
    select k.key, k.ord, e.i, e.v, octet_length(e.v::text) + (whole.w + 2 * octet_length(coalesce(case when k.key = 'jobs' then e.v ->> 'title' end, '')))
        * (1 + length(e.v::text) / 25000 + case when k.key = 'jobs' then jsonb_array_length(e.v -> 'team') + jsonb_array_length(e.v -> 'skills') else 0 end) as size
      from whole cross join keys k cross join lateral jsonb_array_elements(case when k.key <> 'resume' then whole.v -> k.key when jsonb_typeof(whole.v -> 'resume') = 'string' then jsonb_build_array(whole.v -> 'resume') else '[]' end) with ordinality e (v, i)
  ), placed as (
    select key, i, v, dense_rank() over (order by at) as piece from (select key, i, v, floor(coalesce(sum(size) over (order by ord, i rows between unbounded preceding and 1 preceding), 0) / 2500000) as at from items) s
  ), grouped as (
    select g.piece, jsonb_object_agg(g.key, case when g.key = 'resume' then g.list -> 0 else g.list end) as part from (select piece, key, jsonb_agg(v order by i) as list from placed group by piece, key) g group by g.piece
  )
  select g.piece::integer, (whole.v - (select array_agg(key) from keys)) || (select jsonb_object_agg(key, case when key = 'resume' then 'null'::jsonb else '[]' end) from keys) || g.part from grouped g cross join whole order by 1 $$;
-- 分份：一份最多 50 位、約 3 MB；一位就超過的自己佔好幾份，公司也一樣。順序與份數在這裡定下來，之後新增或刪掉的人不會讓後面幾份錯開。
-- 先鎖公司再看一次身分：刪除排在後面，不會刪完了又寫進帶帳號的稽核
create function iv.leave_export(p_name text) returns table (id uuid, parts integer, expires_at timestamptz) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare c record; x jsonb; v_people uuid[] := '{}'; v_parts integer[] := '{}'; v_sums jsonb := '{}'; v_company integer; v_pieces integer; v_part integer := 0; v_count integer := 50; v_size bigint := 0;
begin
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  perform 1 from iv.tenants t where t.id = iv.tenant() for share;
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  if btrim(p_name) is distinct from (select btrim(t.name) from iv.tenants t where t.id = iv.tenant()) then raise exception 'bad_company_name'; end if;
  x := iv.leave_company(iv.tenant());
  select greatest(count(*), 1)::integer into v_company from iv.leave_slices(x);
  if v_company > 1 then v_sums := jsonb_build_object('company', md5(x::text)); end if;
  for c in select d.id, iv.leave_size(d.id) as size from iv.candidates d join iv.jobs j on j.id = d.job_id where d.tenant_id = iv.tenant() order by j.created_at, j.id, d.created_at, d.id loop
    v_pieces := 1;
    if c.size > 3000000 then
      x := iv.leave_person(iv.tenant(), c.id, iv.me());
      select greatest(count(*), 1)::integer into v_pieces from iv.leave_slices(x);
      if v_pieces > 1 then v_sums := v_sums || jsonb_build_object(c.id::text, md5(x::text)); end if;
    end if;
    if v_count >= 50 or v_size + c.size > 3000000 then v_part := v_part + 1; v_count := 0; v_size := 0; end if;
    for i in 1 .. v_pieces loop v_people := v_people || c.id; v_parts := v_parts || (v_part + i - 1); end loop;
    v_part := v_part + v_pieces - 1; v_count := v_count + 1; v_size := v_size + c.size;
  end loop;
  return query insert into iv.leave_exports (tenant_id, account_id, expires_at, people, parts, company, sums)
    values (iv.tenant(), iv.me(), clock_timestamp() + interval '24 hours', v_people, v_parts, v_company, v_sums) returning leave_exports.id, v_part + v_company, leave_exports.expires_at;
end $$;
create function iv.leave_time(p timestamptz) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select to_char(p at time zone 'Asia/Taipei', 'YYYY-MM-DD HH24:MI:SS') $$;
-- 第 1 份：公司、成員、職缺、評分標準、告知、場次、付款。沒有登入的電腦、連結、AI 用量、綠界給的編號與內部編號
create function iv.leave_company(p_tenant uuid) returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('name', t.name, 'tax_id', t.tax_id, 'at', iv.leave_time(t.created_at),
    'members', coalesce((select jsonb_agg(jsonb_build_object('name', m.name, 'email', m.email, 'admin', m.is_admin, 'hire', m.can_hire, 'active', m.active, 'at', iv.leave_time(m.created_at)) order by m.created_at, m.account_id) from iv.memberships m where m.tenant_id = t.id), '[]'),
    'jobs', coalesce((select jsonb_agg(jsonb_build_object('title', j.title, 'body', j.description, 'status', j.status, 'at', iv.leave_time(j.created_at),
        'team', coalesce((select jsonb_agg(jsonb_build_object('name', m.name, 'lead', x.lead) order by x.lead desc, m.name, m.account_id) from iv.job_members x join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.account_id where x.job_id = j.id), '[]'),
        'skills', coalesce((select jsonb_agg(jsonb_build_object('version', s.version, 'final', s.status = 'final', 'name', k.name, 'body', k.description, 'questions', k.questions, 'levels', k.levels) order by s.version, k.position, k.id)
          from iv.standards s join iv.skills k on k.standard_id = s.id where s.job_id = j.id), '[]')) order by j.created_at, j.id) from iv.jobs j where j.tenant_id = t.id), '[]'),
    'notices', coalesce((select jsonb_agg(jsonb_build_object('version', n.version, 'body', n.body, 'days', n.backup_days, 'contact', n.contact_email, 'at', iv.leave_time(n.published_at)) order by n.version) from iv.notices n where n.tenant_id = t.id), '[]'),
    'ledger', coalesce((select jsonb_agg(jsonb_build_object('kind', q.kind, 'amount', q.amount, 'at', iv.leave_time(q.at)) order by q.at, q.id) from iv.quota_ledger q where q.tenant_id = t.id), '[]'),
    'orders', coalesce((select jsonb_agg(jsonb_build_object('no', o.trade_no, 'credits', o.credits, 'amount', o.amount, 'status', o.status, 'buyer', o.buyer_name, 'tax_id', o.tax_id, 'by', m.name, 'at', iv.leave_time(o.created_at),
        'paid', iv.leave_time(o.paid_at), 'refunded', iv.leave_time(o.refunded_at), 'invoice', v.number, 'invoice_status', v.status) order by o.created_at, o.id)
        from iv.pay_orders o left join iv.pay_invoices v on v.order_id = o.id left join iv.memberships m on m.tenant_id = o.tenant_id and m.account_id = o.created_by where o.tenant_id = t.id), '[]'))
    from iv.tenants t where t.id = p_tenant $$;
-- 一位應徵者。欄位和 core/closing.ts 的公司留存檔一樣。已停用的只說停用；叫的人自己還欠分的，分數與決定整個不放（locked）：和 iv.owes_scores、iv.blind 同一個條件，每一項能力都交了才算
create function iv.leave_person(p_tenant uuid, p_candidate uuid, p_me uuid) returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  select case when iv.stopped_at(c.id, now()) then jsonb_build_object('stopped', true, 'job', j.title) else jsonb_build_object('stopped', false, 'locked', w.locked, 'company', t.name, 'job', j.title, 'name', c.name, 'email', c.email,
    'resume', (select r.body from iv.resumes r where r.candidate_id = c.id),
    'consents', coalesce((select jsonb_agg(jsonb_build_object('item', x.item, 'granted', x.granted, 'at', iv.leave_time(x.at), 'version', n.version, 'wording', to_jsonb(x) -> 'wording') order by x.seq) from iv.consents x join iv.notices n on n.id = x.notice_id where x.candidate_id = c.id), '[]'),
    'requests', coalesce((select jsonb_agg(jsonb_build_object('kind', x.kind, 'body', x.body, 'at', iv.leave_time(x.created_at), 'result', x.result, 'by', m.name) order by x.created_at, x.id) from iv.requests x left join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.handled_by where x.candidate_id = c.id), '[]'),
    'interviews', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'mode', i.mode, 'version', s.version, 'start', iv.leave_time(i.started_at), 'end', iv.leave_time(i.ended_at)) order by i.started_at, i.id) from iv.interviews i join iv.standards s on s.id = i.standard_id where i.candidate_id = c.id and i.started_at is not null), '[]'),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('of', x.interview_id, 'speaker', x.speaker, 'text', x.text, 'ms', x.start_ms) order by x.start_ms, x.end_ms, x.created_at, x.id) from iv.lines x join iv.interviews i on i.id = x.interview_id where i.candidate_id = c.id), '[]'),
    'scores', case when w.locked then '[]' else coalesce((select jsonb_agg(jsonb_build_object('of', x.interview_id, 'skill', k.name, 'score', x.score, 'reason', x.reason, 'by', m.name, 'at', iv.leave_time(x.submitted_at)) order by m.name, x.account_id, k.position, k.id, x.interview_id)
      from iv.scores x join iv.interviews i on i.id = x.interview_id join iv.skills k on k.id = x.skill_id left join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.account_id where i.candidate_id = c.id and x.submitted_at is not null), '[]') end,
    'ai', case when w.locked then '[]' else coalesce((select jsonb_agg(jsonb_build_object('of', x.interview_id, 'skill', k.name, 'score', x.score, 'reason', x.reason, 'quotes', x.quotes, 'at', iv.leave_time(x.created_at),
        'moved', exists (select 1 from unnest(x.line_ids) u(id) where not exists (select 1 from iv.lines l where l.id = u.id and l.interview_id = x.interview_id and l.speaker = 'candidate'))) order by k.position, k.id, x.interview_id)
      from iv.ai_scores x join iv.interviews i on i.id = x.interview_id join iv.skills k on k.id = x.skill_id where i.candidate_id = c.id), '[]') end,
    'decisions', case when w.locked then '[]' else coalesce((select jsonb_agg(jsonb_build_object('decision', x.decision, 'reason', x.reason, 'at', iv.leave_time(x.at), 'by', m.name) order by x.at, x.id) from iv.decisions x left join iv.memberships m on m.tenant_id = x.tenant_id and m.account_id = x.decided_by where x.candidate_id = c.id), '[]') end) end
    from iv.candidates c join iv.jobs j on j.id = c.job_id join iv.tenants t on t.id = c.tenant_id
    cross join lateral (select exists (select 1 from iv.assignments a join iv.interviews i on i.candidate_id = a.candidate_id join iv.skills k on k.standard_id = i.standard_id where a.candidate_id = c.id and a.account_id = p_me and i.started_at is not null
      and not exists (select 1 from iv.scores x where x.interview_id = i.id and x.skill_id = k.id and x.account_id = p_me and x.submitted_at is not null)) as locked) w
    where c.tenant_id = p_tenant and c.id = p_candidate $$;
-- 下載一份。只有自己申請的、24 小時內的；每次下載都記稽核（第幾份，沒有內容）。n 是這次匯出裡的編號，同名的人才分得開；已經刪掉的人沒有列
create function iv.leave_part(p_export uuid, p_part integer) returns table (n integer, x jsonb) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare e iv.leave_exports; r record; v jsonb; v_size bigint := 0;
begin
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  perform 1 from iv.tenants where id = iv.tenant() for share;
  if not iv.leave_admin() then raise exception 'forbidden'; end if;
  select * into e from iv.leave_exports where id = p_export and tenant_id = iv.tenant() and account_id = iv.me();
  if not found then raise exception 'not_found'; end if;
  if e.expires_at <= clock_timestamp() then raise exception 'export_expired'; end if;
  if (p_part between 1 and (select coalesce(max(u), 0) + e.company from unnest(e.parts) u)) is not true then raise exception 'not_found'; end if;
  insert into iv.audit (tenant_id, actor, action, target, detail) values (e.tenant_id, iv.me(), 'leave_exports.download', e.id::text, jsonb_build_object('part', p_part));
  if p_part <= e.company then
    v := iv.leave_company(e.tenant_id);
    if e.company > 1 then
      if md5(v::text) is distinct from e.sums ->> 'company' then raise exception 'export_changed'; end if;
      return query select 0, s.x from iv.leave_slices(v) s where s.piece = p_part;
    else
      if octet_length(v::text) > 4000000 then raise exception 'export_changed'; end if;
      return query select 0, v;
    end if;
    return;
  end if;
  for r in select * from (select u.id, u.part, dense_rank() over (order by u.first)::integer as n, row_number() over (partition by u.id order by u.i)::integer as piece
      from (select w.id, w.part, w.i, min(w.i) over (partition by w.id) as first from unnest(e.people, e.parts) with ordinality w (id, part, i)) u) z where z.part = p_part - e.company order by z.n loop
    v := iv.leave_person(e.tenant_id, r.id, e.account_id);
    -- 產生之後刪掉的人
    if v is null then continue; end if;
    if e.sums ? r.id::text then
      if md5(v::text) is distinct from e.sums ->> r.id::text then raise exception 'export_changed'; end if;
      select s.x into v from iv.leave_slices(v) s where s.piece = r.piece;
    else
      -- 產生之後多了非常多，不要整包讀出來。能不能送，由網站看真的寫出來多大（core/leave.ts 的 exportPart）：這裡的長度和檔案不一樣，不能拿來判斷
      v_size := v_size + octet_length(v::text);
      if v_size > 20000000 then raise exception 'export_changed'; end if;
    end if;
    n := r.n; x := v;
    return next;
  end loop;
end $$;

-- ---- 真的刪 ----
-- 刪一家的一批，刪完回 true；還有剩回 false，再叫會接著做。只給 iv.leave_run 用，公司要已經是 deleting。
-- 一批最多 p_limit 位應徵者，而且總共約 p_limit × 100 列（至少 2000）：大公司的逐字稿、稽核有幾十萬列，一次刪會超過時間上限，整批退回，永遠刪不完。
-- 順序不能換：後面的被前面的指著；稽核最後，因為上面每刪一列都會寫一筆
-- 每次重新想怎麼查：同一條連線先刪過小公司，資料庫會記住「資料很少」時的查法，拿來刪大公司就每刪一列都翻一遍整張表
create function iv.leave_purge(p_tenant uuid, p_limit integer) returns boolean language plpgsql set search_path = pg_catalog, pg_temp set plan_cache_mode = force_custom_plan as $$
declare v_ids uuid[]; v_left integer := greatest(p_limit * 100, 2000); v_n integer; t text;
begin
  if not iv.purging(p_tenant) then raise exception 'refused'; end if;
  -- 先鎖應徵者，再刪逐字稿：和改說話的人同一個順序。履歷、同意、要求、連結、面試、評分、決定跟著應徵者一起刪
  select array_agg(x.id) into v_ids from (select id from iv.candidates where tenant_id = p_tenant order by id limit p_limit for update) x;
  if v_ids is not null then
    delete from iv.lines where id = any (array(select l.id from iv.interviews i join iv.lines l on l.interview_id = i.id where i.candidate_id = any (v_ids) limit v_left));
    get diagnostics v_n = row_count;
    v_left := v_left - v_n;
    if v_left <= 0 then return false; end if;
    delete from iv.candidates where id = any (v_ids);
    if exists (select 1 from iv.candidates where tenant_id = p_tenant) then return false; end if;
  end if;
  foreach t in array array['leave_exports', 'recorders', 'devices', 'ai_usage', 'closings', 'quota_ledger', 'skills', 'standards', 'notices', 'past_leads', 'job_members', 'jobs'] loop
    execute format('delete from iv.%1$I where ctid = any (array(select ctid from iv.%1$I where tenant_id = $1 limit $2))', t) using p_tenant, v_left;
    get diagnostics v_n = row_count;
    v_left := v_left - v_n;
    if v_left <= 0 then return false; end if;
  end loop;
  -- 付款與發票留著，拿掉下單的人、手機條碼，和營運紀錄裡的帳號與理由。做過的不再寫
  update iv.pay_orders o set created_by = null, barcode = null, closings = x.clean
    from (select p.id, coalesce((select jsonb_agg(case when u.c ->> 'result' like 'deleted\_%' then u.c else u.c - 'by' - 'reason' end order by u.i) from jsonb_array_elements(p.closings) with ordinality u (c, i)), '[]') as clean from iv.pay_orders p where p.tenant_id = p_tenant) x
    where o.id = x.id and (o.created_by is not null or o.barcode is not null or o.closings <> x.clean);
  delete from iv.leavings where tenant_id = p_tenant and canceled_at is not null;
  update iv.leavings set asked_by = null where tenant_id = p_tenant and asked_by is not null;
  -- 帳號可能也在別家公司：先鎖住再看，正在被別家加入的會先做完。還屬於任何一家的都留著
  select array_agg(x.account_id) into v_ids from (select account_id from iv.memberships where tenant_id = p_tenant order by account_id limit v_left) x;
  if v_ids is not null then
    delete from iv.memberships where tenant_id = p_tenant and account_id = any (v_ids);
    perform 1 from iv.accounts where id = any (v_ids) order by id for update;
    delete from iv.accounts a where a.id = any (v_ids) and not exists (select 1 from iv.memberships m where m.account_id = a.id);
    v_left := v_left - cardinality(v_ids);
    if v_left <= 0 then return false; end if;
  end if;
  -- 刪到一半才收到錢的那一筆稽核留著（只有訂單編號與欄位名，沒有人）
  delete from iv.audit where ctid = any (array(select ctid from iv.audit where tenant_id = p_tenant and not (action = 'pay_orders.update' and detail -> 'changed' ? 'gone_open') limit v_left));
  get diagnostics v_n = row_count;
  if v_n >= v_left then return false; end if;
  -- 全部刪完了才記刪完。這一步自己也會寫一筆稽核，一起刪掉，只留「這家公司刪完了」，沒有人
  update iv.leavings set done_at = clock_timestamp(), failed_at = null, failed_code = null where tenant_id = p_tenant;
  delete from iv.audit where tenant_id = p_tenant and not (action = 'pay_orders.update' and detail -> 'changed' ? 'gone_open');
  insert into iv.audit (tenant_id, action, target) values (p_tenant, 'tenants.purge', p_tenant::text);
  update iv.tenants set name = '已刪除的公司', tax_id = null, pay_checks = '{}', status = 'deleted' where id = p_tenant;
  return true;
end $$;
-- 排程叫的。一次一家公司的一批（最多 p_limit 位應徵者），more 是 true 就再叫一次；中斷再叫會接著做。
-- waiting 是到期了但付款還沒處理完的，failed 是現在刪不動的有幾家（那一批整個退回，不擋別家），codes 是它們的 SQLSTATE；都看最後一次的數字。
-- 鎖最多等 5 秒。刪不動的下次排在最後面，好的先刪。時間到（57014）也記下來：這次呼叫的時間已經用完，馬上回，別家在下一次呼叫做；那一家之後一批最多 20 位，
-- 而且只剩它也會再叫（more 是 true），不用等隔天。小批也太慢才停。
-- p_keep_years：付款與發票留幾年，null 是不刪（年限待法務）
create function iv.leave_run(p_limit integer default 200, p_keep_years integer default null) returns table (deleted integer, waiting integer, failed integer, more boolean, codes text[])
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare c record; v_now timestamptz := clock_timestamp(); v_limit integer; v_code text; v_did boolean := false; v_orders uuid[]; v_stuck uuid[] := '{}';
begin
  if (p_limit between 1 and 1000) is not true or p_keep_years not between 1 and 50 then raise exception 'refused'; end if;
  deleted := 0; waiting := 0; failed := 0; more := false;
  delete from iv.leave_exports where id in (select id from iv.leave_exports where expires_at <= v_now for update skip locked);
  for c in select l.tenant_id as id, l.failed_code as code from iv.leavings l where l.canceled_at is null and l.done_at is null and (l.due_at <= v_now or iv.purging(l.tenant_id)) order by l.failed_at nulls first, l.tenant_id loop
    v_code := null;
    v_limit := case when c.code = '57014' then least(p_limit, 20) else p_limit end;
    -- 付款還沒處理完的先看再鎖：鎖會留到這一批結束，不能讓它擋住那家公司的取消與入帳
    if not iv.purging(c.id) and cardinality(iv.leave_stuck(c.id)) > 0 then v_stuck := v_stuck || c.id; waiting := waiting + 1; continue; end if;
    begin
      perform 1 from iv.tenants where id = c.id for no key update;
      -- 等鎖的時候可能剛取消、剛被另一次排程刪完，或剛有退款
      if not iv.purging(c.id) then
        if not exists (select 1 from iv.leavings l where l.tenant_id = c.id and l.canceled_at is null and l.done_at is null and l.due_at <= v_now) then continue; end if;
        if cardinality(iv.leave_stuck(c.id)) > 0 then v_stuck := v_stuck || c.id; waiting := waiting + 1; continue; end if;
        update iv.leavings set credits_left = iv.balance(c.id) where tenant_id = c.id and canceled_at is null and done_at is null;
        update iv.tenants set status = 'deleting' where id = c.id;
      end if;
      if iv.leave_purge(c.id, v_limit) then deleted := 1; end if;
      v_did := true;
    -- others 不含 query_canceled，要另外寫
    exception when query_canceled or others then v_code := sqlstate;
    end;
    if v_did then more := true; exit; end if;
    failed := failed + 1;
    begin
      update iv.leavings set failed_at = clock_timestamp(), failed_code = v_code, failed_small = v_code = '57014' and v_limit <= 20 where tenant_id = c.id and canceled_at is null and done_at is null;
    exception when others then null; -- 那一列也被鎖住：這次的數字還是會算到它
    end;
    if v_code = '57014' then
      -- 還有這一小時沒試過的、或還沒用小批試過的才再叫，不然會一直繞。剛試過小批的那家，就算上面沒記到也不再叫自己
      more := exists (select 1 from iv.leavings l where l.canceled_at is null and l.done_at is null and (l.due_at <= v_now or iv.purging(l.tenant_id)) and cardinality(iv.leave_stuck(l.tenant_id)) = 0
        and ((l.failed_code = '57014' and not l.failed_small and (l.tenant_id <> c.id or v_limit > 20)) or (l.tenant_id <> c.id and coalesce(l.failed_at, '-infinity') < v_now - interval '1 hour')));
      exit;
    end if;
  end loop;
  if not more and p_keep_years is not null and v_code is distinct from '57014' then
    select array_agg(x.id) into v_orders from (select o.id from iv.pay_orders o join iv.tenants t on t.id = o.tenant_id
      where t.status = 'deleted' and not o.gone_open and coalesce(o.paid_at, o.created_at) < v_now - make_interval(years => p_keep_years) for update of o skip locked) x;
    delete from iv.pay_invoices where order_id = any (v_orders);
    delete from iv.pay_orders where id = any (v_orders);
  end if;
  -- 等付款的不算刪不動。有人正在取消的就跳過，不等
  update iv.leavings set failed_at = null, failed_code = null where id in (select l.id from iv.leavings l where l.tenant_id = any (v_stuck) and l.canceled_at is null and l.done_at is null and l.failed_at is not null for update skip locked);
  select greatest(failed, count(*))::integer, coalesce(array_agg(distinct l.failed_code), '{}') into failed, codes from iv.leavings l where l.canceled_at is null and l.done_at is null and (l.due_at <= v_now or iv.purging(l.tenant_id)) and l.failed_at is not null;
  return next;
end $$;

-- ---- 同一個統編再註冊 ----
-- 多一個參數（主機的密鑰）；舊程式不給也能開通。回傳有沒有送 3 場
drop function iv.signup_open(text);
create function iv.signup_open(p_token text, p_key text default null) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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

revoke all on function iv.keep_deleted(), iv.purging(uuid), iv.leaving(uuid), iv.tax_mark(text, text), iv.keep_log(), iv.check_leaving(), iv.leave_admin(), iv.leave_sign_in(text, text), iv.leave_companies(), iv.leave_stuck(uuid), iv.leave_view(),
  iv.leave_ask(text, text), iv.leave_cancel(), iv.leave_size(uuid), iv.leave_slices(jsonb), iv.leave_export(text), iv.leave_time(timestamptz), iv.leave_company(uuid), iv.leave_person(uuid, uuid, uuid), iv.leave_part(uuid, integer), iv.leave_purge(uuid, integer), iv.leave_run(integer, integer), iv.signup_open(text, text), iv.pay_close_deleted(text, boolean, text, timestamptz, text, timestamptz) from public;
grant execute on function iv.leave_sign_in(text, text), iv.leave_companies(), iv.leave_view(), iv.leave_ask(text, text), iv.leave_cancel(), iv.leave_export(text), iv.leave_part(uuid, integer), iv.signup_open(text, text) to iv_app;
grant execute on function iv.leave_run(integer, integer) to iv_job;
grant execute on function iv.pay_close_deleted(text, boolean, text, timestamptz, text, timestamptz) to iv_ops;
reset role;
