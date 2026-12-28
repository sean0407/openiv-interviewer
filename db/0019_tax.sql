-- 統編被別人先註冊（CONTRACT.md「統編被別人先註冊」）：營運核對過文件之後，把統編從那家公司拿掉，保留給真正公司的 Email 開通。指令是 tax-release 與 tax-set。
-- 在 0015 與 0017 之後套用。這裡換掉 0006 的 iv.pay_draft 與 iv.pay_invoice_next、0015 的 iv.signup_open、0017 的 iv.ops_reasons：中間的檔案若也改過，要先合在一起。
-- 只加東西，不改任何一家公司的資料。
-- 裝過還原紀錄的資料庫，套用之後要用新版程式再執行一次 node scripts/restore.ts install：沒做的話 journal 會停在 old_install，取消統編不會記進紀錄檔。
-- 先套這個檔，再重新 install，再上新版網站，之後才能用指令。回復檔是 db/rollback/0019_tax.sql，要比 0017 先回復。
set local role iv_owner;
-- 等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';
lock table iv.tenants, iv.ops_log in access exclusive mode;

-- 一家公司失去一個統編就一列。closed_at 空的是還保留著，只有 email_hash 那個 Email 開得了；email_hash 也是空的就誰都不行（還原後補做的，等營運重新指定）
create table iv.tax_claims (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  tax_id text not null check (iv.tax_id_ok(tax_id)),
  -- 失去的時候有沒有保留給別人；之後不會變
  reserved boolean not null,
  email_hash text,
  at timestamptz not null default clock_timestamp(),
  closed_at timestamptz,
  check (reserved or closed_at is not null),
  check (email_hash is null or closed_at is null)
);
create unique index tax_claims_one_open on iv.tax_claims (tax_id) where closed_at is null;
create index on iv.tax_claims (tenant_id, tax_id);
-- 沒有任何規則，也不給 iv_app 權限：網站只問得到 iv.tax_lost
alter table iv.tax_claims enable row level security;
-- 只記新增：關掉保留或換 Email 也記的話，原本那家的管理員看得出對方什麼時候來開通
create trigger log_change after insert on iv.tax_claims for each row execute function iv.log_change();

-- 關掉保留。原本那家已經刪完了就整列刪掉
create function iv.tax_close(p_id uuid) returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  -- 先關再看公司：和正在刪完的那一批（iv.tax_forget）都鎖這一列，後到的看得到先到的結果
  update iv.tax_claims set closed_at = clock_timestamp(), email_hash = null where id = p_id;
  delete from iv.tax_claims c using iv.tenants t where c.id = p_id and t.id = c.tenant_id and t.status = 'deleted';
end $$;
-- 公司刪完時，關掉的一起刪；還保留著的留到真正的公司開通
create function iv.tax_forget() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.tax_claims where tenant_id = new.id order by id for update;
  delete from iv.tax_claims where tenant_id = new.id and closed_at is not null;
  return null;
end $$;
create trigger tax_forget after update on iv.tenants for each row when (old.status <> 'deleted' and new.status = 'deleted') execute function iv.tax_forget();

-- 給網站：我管理的這家公司，統編是不是被取消了、還沒有新的。本來就沒有統編的舊公司不算
create function iv.tax_lost() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(iv.is_admin(), false) and exists (select 1 from iv.tenants t join iv.tax_claims c on c.tenant_id = t.id where t.id = iv.tenant() and t.tax_id is null) $$;
-- 這個統編是這家公司失去的，而且沒有還回去
create function iv.tax_held(p_tenant uuid, p_tax_id text) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.tax_claims c join iv.tenants t on t.id = c.tenant_id where c.tenant_id = p_tenant and c.tax_id = p_tax_id and t.tax_id is distinct from p_tax_id) $$;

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
  -- 統編被取消過、還沒有新的：自己填買受統編也不行
  if iv.tax_lost() then raise exception 'tax_id_lost'; end if;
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
      -- 買受統編是這家公司已經失去的：不自動開。退款後的作廢照常
      and not (p.status = 'paid' and iv.tax_held(p.tenant_id, p.tax_id))
    order by v.tried_at nulls first, p.paid_at limit 1 for no key update of p, v skip locked;
  if not found then return; end if;
  update iv.pay_invoices v set tried_at = p_now, tries = v.tries + 1 where v.order_id = i.order_id returning v.* into i;
  select * into o from iv.pay_orders p where p.id = i.order_id;
  return query select o.id, case o.status when 'paid' then 'issue' else 'cancel' end, i.relate_no, i.tries, i.number, i.issued_at, o.plan, o.credits, o.amount, o.tax_id, o.buyer_name,
    case when i.ecpay_at is null then o.carrier else 'ecpay' end, case when i.ecpay_at is null then o.barcode end,
    (select m.email from iv.memberships m where m.tenant_id = o.tenant_id and m.account_id = o.created_by);
end $$;
create or replace function iv.signup_open(p_token text, p_key text default null) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s iv.signups; c iv.tax_claims; v_tenant uuid; v_account uuid; v_trial boolean;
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
  -- 保留給別人的：說的和已經註冊一樣。要在寫入公司之後才查，剛才等的可能就是正在取消的那一個
  select * into c from iv.tax_claims where tax_id = s.tax_id and closed_at is null for update;
  if found then
    if c.email_hash is distinct from iv.hash(s.email) then raise exception 'tax_id_taken'; end if;
    perform iv.tax_close(c.id);
  end if;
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

create or replace function iv.ops_reasons(p_action text) returns text[] language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log') then array['customer_request', 'investigate', 'security', 'legal', 'other']
    when p_action = 'refund' then array['customer_request', 'duplicate', 'our_error', 'legal', 'other']
    when p_action in ('company.stop', 'member.stop') then array['customer_request', 'abuse', 'security', 'legal', 'other']
    when p_action in ('company.start', 'member.start') then array['customer_request', 'our_error', 'resolved', 'legal', 'other']
    when p_action = 'member.unbind' then array['customer_request', 'our_error', 'security', 'restored', 'legal', 'other']
    when p_action = 'tax.release' then array['customer_request', 'abuse', 'our_error', 'restored', 'legal', 'other']
    when p_action = 'tax.set' then array['customer_request', 'our_error', 'restored', 'legal', 'other']
    when p_action = 'ai.stop' then array['maintenance', 'cost', 'abuse', 'security', 'legal', 'other']
    when p_action = 'signup.stop' then array['maintenance', 'abuse', 'security', 'legal', 'other']
    when p_action in ('ai.start', 'signup.start') then array['resolved', 'maintenance', 'our_error', 'restored', 'other']
    when p_action = 'invoice-ecpay' then array['barcode_invalid', 'ecpay_checked', 'customer_request', 'our_error', 'other']
    when p_action in ('close-refund', 'set-auth', 'invoice-hand', 'settle-refund', 'close-deleted') then array['ecpay_checked', 'customer_request', 'duplicate', 'our_error', 'restored', 'legal', 'other']
    else array[]::text[] end $$;
alter table iv.ops_log drop constraint ops_log_action_check;
alter table iv.ops_log add constraint ops_log_action_check check (action in ('orders', 'orders.reveal', 'company', 'company.reveal', 'ai-cost', 'status', 'stuck', 'log',
    'refund', 'company.stop', 'company.start', 'member.stop', 'member.start', 'member.unbind', 'tax.release', 'tax.set', 'ai.stop', 'ai.start', 'signup.stop', 'signup.start',
    'close-refund', 'set-auth', 'invoice-ecpay', 'invoice-hand', 'settle-refund', 'close-deleted'));

-- 預覽。只收公司代號；名稱與統編遮住，刪除中、刪完的不帶出來
create function iv.ops_tax(p_run uuid, p_company text) returns table (company uuid, name text, tax_id text, status text, interviews_left bigint, orders_paid bigint, orders_pending bigint, invoices_todo bigint, leaving boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  perform iv.ops_use(p_run, array['tax.release', 'tax.set'], p_company);
  return query select t.id, case when t.status in ('active', 'suspended') then iv.ops_mask(t.name) else '已刪除的公司' end, case when t.status in ('active', 'suspended') then iv.ops_mask(t.tax_id) end, t.status, iv.balance(t.id),
    (select count(*) from iv.pay_orders o where o.tenant_id = t.id and o.status = 'paid'), (select count(*) from iv.pay_orders o where o.tenant_id = t.id and o.status = 'pending'),
    (select count(*) from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id where v.tenant_id = t.id and v.status = 'todo' and o.status = 'paid'), iv.leaving(t.id)
    from iv.tenants t where t.id::text = lower(p_company);
end $$;
-- 改統編、清掉等待刪除時留的比對值（不然刪完之後，真正的公司就沒有試用）、記稽核。叫的人要先鎖住公司
create function iv.tax_change(p_tenant uuid, p_tax_id text) returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update iv.tenants set tax_id = p_tax_id where id = p_tenant;
  update iv.leavings set mark = null where tenant_id = p_tenant and canceled_at is null and done_at is null and mark is not null;
  insert into iv.audit (tenant_id, actor, action, target, detail) values (p_tenant, null, 'tenants.tax', p_tenant::text, '{"changed": ["tax_id"]}');
end $$;
-- 拿掉統編，保留給 p_email 開通。已經保留的再做一次是換 Email，公司刪完了也可以。
-- 公司代號和統編都要對：真正的公司開通之後，同一個統編已經是它的，重做不能拿掉它的
create function iv.ops_tax_release(p_run uuid, p_company text, p_tax_id text, p_email text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t iv.tenants; c iv.tax_claims; v_email text := iv.signup_email(p_email);
begin
  perform iv.ops_use(p_run, array['tax.release'], p_company);
  if v_email is null then raise exception 'bad_signup_email'; end if;
  if iv.free_email(v_email) then raise exception 'free_email'; end if;
  select * into t from iv.tenants where id::text = lower(p_company) for no key update;
  if not found or t.status = 'deleting' then raise exception 'not_found'; end if;
  select * into c from iv.tax_claims where tenant_id = t.id and tax_id = p_tax_id and closed_at is null for update;
  if found then
    if c.email_hash = iv.hash(v_email) then raise exception 'ops_same'; end if;
    update iv.tax_claims set email_hash = iv.hash(v_email) where id = c.id;
  elsif t.status = 'deleted' then raise exception 'not_found';
  elsif t.tax_id is distinct from p_tax_id or p_tax_id is null then raise exception 'tax_id_other';
  else
    perform iv.tax_change(t.id, null);
    insert into iv.tax_claims (tenant_id, tax_id, reserved, email_hash) values (t.id, p_tax_id, true, iv.hash(v_email));
  end if;
  perform iv.ops_end(p_run, 'done');
end $$;
-- 改正填錯的，或把拿掉的還給它。保留給別人的，只有以前用過這個統編的公司拿得回來
create function iv.ops_tax_set(p_run uuid, p_company text, p_tax_id text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t iv.tenants; c iv.tax_claims;
begin
  perform iv.ops_use(p_run, array['tax.set'], p_company);
  if not iv.tax_id_ok(p_tax_id) then raise exception 'bad_tax_id'; end if;
  select * into t from iv.tenants where id::text = lower(p_company) for no key update;
  if not found or t.status not in ('active', 'suspended') then raise exception 'not_found'; end if;
  if t.tax_id = p_tax_id then raise exception 'ops_same'; end if;
  -- 先寫統編再鎖保留，和 iv.signup_open 同一個順序：反過來，同時有人用這個統編開通就會互相等。寫的時候會等正在取消或開通的那一個，所以之後才查得準
  begin
    perform iv.tax_change(t.id, p_tax_id);
  exception when unique_violation then raise exception 'tax_id_held';
  end;
  select * into c from iv.tax_claims where tax_id = p_tax_id and closed_at is null for update;
  if found then
    if not exists (select 1 from iv.tax_claims x where x.tenant_id = t.id and x.tax_id = p_tax_id) then raise exception 'tax_id_reserved'; end if;
    perform iv.tax_close(c.id);
  end if;
  if t.tax_id is not null then insert into iv.tax_claims (tenant_id, tax_id, reserved, closed_at) values (t.id, t.tax_id, false, clock_timestamp()); end if;
  perform iv.ops_end(p_run, 'done');
end $$;

revoke all on function iv.tax_close(uuid), iv.tax_forget(), iv.tax_lost(), iv.tax_held(uuid, text), iv.tax_change(uuid, text), iv.ops_tax(uuid, text), iv.ops_tax_release(uuid, text, text, text), iv.ops_tax_set(uuid, text, text) from public;
grant execute on function iv.tax_lost() to iv_app;
grant execute on function iv.ops_tax(uuid, text), iv.ops_tax_release(uuid, text, text, text), iv.ops_tax_set(uuid, text, text) to iv_ops;
reset role;
