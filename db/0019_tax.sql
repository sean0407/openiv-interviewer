-- 統編被別人先註冊（CONTRACT.md「統編被別人先註冊」）：營運核對過文件之後，把統編從那家公司拿掉，保留給真正公司的 Email 開通。指令是 tax-release 與 tax-set。
-- 在 0015 與 0017 之後套用。這裡換掉 0006 的 iv.pay_draft 與 iv.pay_invoice_next、0011 的 iv.ops_switch 與 iv.ops_end、0015 的 iv.pay_stuck、iv.leave_ask 與 iv.signup_open、0017 的 iv.ops_reasons：中間的檔案若也改過，要先合在一起。
-- 只加東西，不改任何一家公司的資料。
-- 裝過還原紀錄的資料庫，套用之後要用新版程式再執行一次 node scripts/restore.ts install：沒做的話 journal 會停在 old_install，統編的指令不會記進紀錄檔。
-- 先套這個檔，再重新 install，再上新版網站，之後才能用指令。回復檔是 db/rollback/0019_tax.sql，要比 0017 先回復。
set local role iv_owner;
-- 等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';
lock table iv.tenants, iv.ops_log in access exclusive mode;

-- 一家公司失去一個統編就一列。closed_at 空的是還保留著，只有 email_hash 那個 Email 開得了
create table iv.tax_claims (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  tax_id text not null check (iv.tax_id_ok(tax_id)),
  -- 失去的時候有沒有保留給別人；之後不會變
  reserved boolean not null,
  email_hash text,
  -- 這家公司、這個統編的比對值（iv.tax_mark），還回去時放回還在等的那次刪除要求。只給這家公司用，真正的公司開通時不看
  mark text,
  at timestamptz not null default clock_timestamp(),
  closed_at timestamptz,
  check (reserved or closed_at is not null),
  check ((email_hash is null) = (closed_at is not null))
);
create unique index tax_claims_one_open on iv.tax_claims (tax_id) where closed_at is null;
create index on iv.tax_claims (tenant_id, tax_id);
-- 沒有任何規則，也不給 iv_app 權限：網站只問得到 iv.tax_lost
alter table iv.tax_claims enable row level security;
-- 只記新增：關掉保留或換 Email 也記的話，原本那家的管理員看得出對方什麼時候來開通
create trigger log_change after insert on iv.tax_claims for each row execute function iv.log_change();

-- 還原之後要照工單重做的統編指令（scripts/restore.ts 寫的），一次一列，不記統編與 Email。done_at 空的是還沒重做。
-- 不屬於任何公司：那家可能是備份之後才註冊的，不在還原回來的資料庫
create table iv.tax_redo (
  run uuid primary key,
  company uuid not null,
  kind text not null check (kind in ('release', 'set')),
  at timestamptz not null,
  -- 抵過這一項的每一次：打錯的和改正的都算
  done_runs uuid[] not null default '{}',
  -- 最後那一次動到的那一列保留（tax-set 只有關掉保留才算）：改不改得回來看它。那一列之後可能刪掉，所以沒有外鍵
  claim uuid,
  done_at timestamptz,
  check ((done_runs = '{}') = (done_at is null))
);
alter table iv.tax_redo enable row level security;
-- 還沒重做完就刪掉的話，之後沒有東西可以重做
create function iv.tax_wait() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from iv.tax_redo where company = new.id and done_at is null) then raise exception 'tax_by_hand'; end if;
  return new;
end $$;
create trigger tax_wait before update on iv.tenants for each row when (old.status <> 'deleting' and new.status = 'deleting') execute function iv.tax_wait();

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
-- 用這個統編的發票要停著：這家公司失去了它、沒有還回去，或還原之後還有統編指令沒重做（那時看不出哪一個是對的）
create function iv.tax_held(p_tenant uuid, p_tax_id text) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.tax_claims c join iv.tenants t on t.id = c.tenant_id where c.tenant_id = p_tenant and c.tax_id = p_tax_id and t.tax_id is distinct from p_tax_id)
    or exists (select 1 from iv.tax_redo where company = p_tenant and done_at is null) $$;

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
      -- 停著的（iv.tax_held）一次都沒送過就不領；送過的可能早就開好了，領去查，不能再開。退款後的作廢照常
      and not (p.status = 'paid' and v.tries = 0 and iv.tax_held(p.tenant_id, p.tax_id))
    order by v.tried_at nulls first, p.paid_at limit 1 for no key update of p, v skip locked;
  if not found then return; end if;
  update iv.pay_invoices v set tried_at = p_now, tries = v.tries + 1 where v.order_id = i.order_id returning v.* into i;
  select * into o from iv.pay_orders p where p.id = i.order_id;
  return query select o.id, case when o.status <> 'paid' then 'cancel' when iv.tax_held(o.tenant_id, o.tax_id) then 'find' else 'issue' end, i.relate_no, i.tries, i.number, i.issued_at, o.plan, o.credits, o.amount, o.tax_id, o.buyer_name,
    case when i.ecpay_at is null then o.carrier else 'ecpay' end, case when i.ecpay_at is null then o.barcode end,
    (select m.email from iv.memberships m where m.tenant_id = o.tenant_id and m.account_id = o.created_by);
end $$;
create or replace function iv.pay_stuck(p_now timestamptz) returns table (kind text, trade_no text, since timestamptz) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.kind, x.trade_no, x.since from (
    select case when o.auth_no is null or o.auth_bad_at is not null then 'auth' else 'refund' end, o.trade_no, coalesce(o.auth_bad_at, o.refund_at), case when o.auth_bad_at is not null then interval '0' when o.auth_no is null then interval '1 hour' else interval '24 hours' end from iv.pay_orders o where o.status = 'refunding'
    union all
    select case when o.status = 'paid' and iv.tax_held(o.tenant_id, o.tax_id) then 'held' else 'invoice' end, o.trade_no, case o.status when 'paid' then o.paid_at else o.refunded_at end, interval '24 hours' from iv.pay_invoices v join iv.pay_orders o on o.id = v.order_id
      where (v.status = 'todo' and o.status in ('paid', 'refunded')) or (v.status = 'issued' and o.status = 'refunded')
    union all
    select 'deleted', o.trade_no, o.paid_at, interval '0' from iv.pay_orders o where o.gone_open
  ) x (kind, trade_no, since, wait) where x.since < p_now - x.wait or x.kind in ('deleted', 'held') order by x.since $$;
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
  -- 以前失去的統編也各留一個：之後還給它時已經沒有密鑰可以算
  update iv.tax_claims set mark = iv.tax_mark(tax_id, p_key) where tenant_id = t.id;
  return v_due;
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
-- 記結果。重做清單上的指令，代碼後面可以接「:」與清單的編號：結果那一列的對象寫那個編號，不寫公司，因為備份之後才註冊的公司是 unknown，分不出是哪一項
create or replace function iv.ops_end(p_run uuid, p_code text) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare v_code text := regexp_replace(p_code, ':[0-9A-Fa-f-]{36}$', ''); v_redo text := (select r.run::text from iv.tax_redo r where p_code <> v_code and r.run::text = lower(right(p_code, 36)));
begin
  perform 1 from iv.ops_log l where l.run = p_run and l.code is null and l.who = session_user for update;
  if not found then return false; end if;
  insert into iv.ops_log (run, action, target, code)
    select l.run, l.action, coalesce(v_redo, l.target), case when v_code ~ '^[A-Za-z0-9_]{1,40}$' then v_code else 'unavailable' end
      from iv.ops_log l where l.run = p_run and l.code is null and l.who = session_user
    on conflict do nothing;
  return found;
end $$;
-- 這一項改正時說過 tax_redo_start，之後還沒說過 ops_same：不知道是做的那次錯了，還是後來那次打錯
create function iv.tax_doubt(p_redo uuid) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select code = 'tax_redo_start' from iv.ops_log where target = p_redo::text and code in ('tax_redo_start', 'ops_same') order by id desc limit 1), false) $$;
-- 重做清單還有沒有沒做完的。先鎖住整張清單：統編的指令與恢復註冊一次一個，後到的看得到先到的結果。沒還原過就是空的，不會擋到誰
create function iv.tax_open() returns boolean language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.tax_redo order by at, run for update;
  return exists (select 1 from iv.tax_redo where done_at is null);
end $$;
create or replace function iv.ops_switch(p_run uuid, p_name text, p_stop boolean) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_changed boolean;
begin
  perform iv.ops_use(p_run, array[p_name || case when p_stop then '.stop' else '.start' end], p_name);
  -- 還原後的統編指令還沒重做完：備份裡的舊 Email、陌生人都可能把統編開通走
  if p_name = 'signup' and not p_stop and iv.tax_open() then raise exception 'tax_by_hand'; end if;
  -- 可能把別家的保留改錯了：弄清楚或補救好才行
  if p_name = 'signup' and not p_stop and exists (select 1 from iv.tax_redo where iv.tax_doubt(run)) then raise exception 'tax_redo_start'; end if;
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
-- 改統編、記稽核；叫的人要先鎖住公司。還在等的那次刪除要求，比對值跟著統編換：不能留舊號碼的（真正的公司就沒有試用），還回來的號碼要放回去（不然刪掉再註冊又有 3 場）。
-- 回傳舊號碼的比對值，記進 iv.tax_claims
create function iv.tax_change(p_tenant uuid, p_tax_id text) returns text language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_old text; v_new text;
begin
  update iv.tenants set tax_id = p_tax_id where id = p_tenant;
  select mark into v_old from iv.leavings where tenant_id = p_tenant and canceled_at is null and done_at is null;
  select mark into v_new from iv.tax_claims where tenant_id = p_tenant and tax_id = p_tax_id and mark is not null order by at desc limit 1;
  update iv.leavings set mark = v_new where tenant_id = p_tenant and canceled_at is null and done_at is null and mark is distinct from v_new;
  insert into iv.audit (tenant_id, actor, action, target, detail) values (p_tenant, null, 'tenants.tax', p_tenant::text, '{"changed": ["tax_id"]}');
  return v_old;
end $$;
-- 這一次能不能做。沒說是清單上哪一項（p_redo 空的）：清單做完才行，回傳空的。
-- 說了的，只能是輪到的（iv.tax_ready）。說過 tax_redo_start 的那一項之後也可以再打，但只問得到是不是已經這樣，不能再改（iv.tax_redone 會擋）
create function iv.tax_ready(p_redo uuid) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  -- 第一個還沒重做的，或剛做完的那一個（改正打錯的）；恢復註冊、或做過清單以外的之後就不能再改
  select r.run = (case when r.done_at is null then (select run from iv.tax_redo where done_at is null order by at, run limit 1) else (select run from iv.tax_redo where done_at is not null order by done_at desc limit 1) end)
    and not exists (select 1 from iv.ops_log where code = 'done' and at > r.done_at and action in ('tax.release', 'tax.set', 'signup.start') and run <> all (r.done_runs)) from iv.tax_redo r where r.run = p_redo $$;
-- 改錯的那個保留（r.claim）之後有沒有拿回來、重新保留過：Email 是人照當初的工單打的
create function iv.tax_mended(r iv.tax_redo) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.tax_claims c join iv.tax_claims x on x.tax_id = c.tax_id where c.id = r.claim and x.reserved and x.at > r.done_at) $$;
create function iv.tax_turn(p_redo uuid, p_company text, p_kind text) returns iv.tax_redo language plpgsql set search_path = pg_catalog, pg_temp as $$
declare r iv.tax_redo; v_open boolean := iv.tax_open();
begin
  if p_redo is null then
    if v_open then raise exception 'tax_by_hand'; end if;
    return null;
  end if;
  select * into r from iv.tax_redo where run = p_redo and company::text = lower(p_company) and kind = p_kind;
  if not found or not (iv.tax_ready(p_redo) or exists (select 1 from iv.ops_log where target = p_redo::text and code = 'tax_redo_start')) then raise exception 'tax_redo_other'; end if;
  return r;
end $$;
create function iv.tax_redone(p_redo uuid, p_run uuid, p_claim uuid) returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  -- 已經輪不到的，改了就會蓋掉後來做的：整個取消
  if not iv.tax_ready(p_redo) then raise exception 'tax_redo_other'; end if;
  update iv.tax_redo set done_runs = done_runs || p_run, claim = p_claim, done_at = clock_timestamp() where run = p_redo;
end $$;
-- 還沒重做的，照原本的順序；最後是還沒弄清楚的（doubt）。back 是剛做完的那一項。給 stuck，和重做時說怎麼走出來
create function iv.ops_tax_left(p_run uuid) returns table (run uuid, company uuid, kind text, at timestamptz, doubt boolean, back uuid) language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  perform iv.ops_use(p_run, array['stuck', 'tax.release', 'tax.set'], null);
  return query select r.run, r.company, r.kind, r.at, r.done_at is not null, (select b.run from iv.tax_redo b where b.done_at is not null order by b.done_at desc limit 1)
    from iv.tax_redo r where r.done_at is null or iv.tax_doubt(r.run) order by r.done_at is not null, r.at, r.run;
end $$;
-- 拿掉統編，保留給 p_email 開通。已經保留的再做一次是換 Email，公司刪完了也可以。回傳動到的是哪一家的保留；空的是沒有人保留，只記做過。
-- 公司代號和統編都要對：真正的公司開通之後，同一個統編已經是它的，重做不能拿掉它的。
-- 改正上一次時只能是同一列保留：另一列的 Email 已經蓋掉了，改不回來
create function iv.ops_tax_release(p_run uuid, p_company text, p_tax_id text, p_email text, p_redo uuid default null) returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t iv.tenants; c iv.tax_claims; r iv.tax_redo; v_email text := iv.signup_email(p_email); v_mark text; v_away boolean;
begin
  perform iv.ops_use(p_run, array['tax.release'], p_company);
  if v_email is null then raise exception 'bad_signup_email'; end if;
  if iv.free_email(v_email) then raise exception 'free_email'; end if;
  r := iv.tax_turn(p_redo, p_company, 'release');
  select * into t from iv.tenants where id::text = lower(p_company) for no key update;
  v_away := not found;
  if (v_away and p_redo is null) or t.status = 'deleting' then raise exception 'not_found'; end if;
  -- 公司不在這個資料庫（備份之後才註冊的）：保留著的那一列是別家的
  if v_away then
    if not iv.tax_id_ok(p_tax_id) then raise exception 'bad_tax_id'; end if;
    if exists (select 1 from iv.tenants where tax_id = p_tax_id) then raise exception 'tax_id_held'; end if;
  end if;
  select * into c from iv.tax_claims where (v_away or tenant_id = t.id) and tax_id = p_tax_id and closed_at is null for update;
  if c.id is null and not v_away then
    if t.status = 'deleted' then raise exception 'not_found'; end if;
    if t.tax_id is distinct from p_tax_id or p_tax_id is null then raise exception 'tax_id_other'; end if;
  end if;
  if r.claim is not null and c.id is distinct from r.claim then
    if iv.tax_ready(p_redo) then raise exception 'tax_redo_start'; end if;
    -- 改錯的補救好了，這一項該有的樣子也有了，才算弄清楚
    if iv.tax_mended(r) and (c.id is null or c.email_hash = iv.hash(v_email)) then raise exception 'ops_same'; end if;
    raise exception 'tax_redo_other';
  end if;
  if c.id is not null then
    -- 公司不在的第一次重做，一樣也要算做過
    if c.email_hash = iv.hash(v_email) and not (v_away and r.done_at is null) then raise exception 'ops_same'; end if;
    update iv.tax_claims set email_hash = iv.hash(v_email) where id = c.id;
  elsif not v_away then
    v_mark := iv.tax_change(t.id, null);
    insert into iv.tax_claims (tenant_id, tax_id, reserved, email_hash, mark) values (t.id, p_tax_id, true, iv.hash(v_email), v_mark) returning * into c;
  end if;
  if p_redo is not null then perform iv.tax_redone(p_redo, p_run, c.id); end if;
  perform iv.ops_end(p_run, 'done');
  return c.tenant_id;
end $$;
-- 改正填錯的，或把拿掉的還給它。保留給別人的，只有以前用過這個統編的公司拿得回來
create function iv.ops_tax_set(p_run uuid, p_company text, p_tax_id text, p_redo uuid default null) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t iv.tenants; c iv.tax_claims; r iv.tax_redo; v_mark text;
begin
  perform iv.ops_use(p_run, array['tax.set'], p_company);
  if not iv.tax_id_ok(p_tax_id) then raise exception 'bad_tax_id'; end if;
  r := iv.tax_turn(p_redo, p_company, 'set');
  select * into t from iv.tenants where id::text = lower(p_company) for no key update;
  if not found and p_redo is not null then
    perform iv.tax_redone(p_redo, p_run, null);
    perform iv.ops_end(p_run, 'done');
    return;
  end if;
  if not found or t.status not in ('active', 'suspended') then raise exception 'not_found'; end if;
  -- 關錯的保留要先補救好，才算弄清楚
  if r.claim is not null and not iv.tax_ready(p_redo) and not iv.tax_mended(r) then raise exception 'tax_redo_other'; end if;
  if t.tax_id = p_tax_id then raise exception 'ops_same'; end if;
  -- 上一次打錯，把別人的保留關掉了：那個 Email 已經沒有了
  if r.claim is not null then raise exception 'tax_redo_start'; end if;
  -- 先寫統編再鎖保留，和 iv.signup_open 同一個順序：反過來，同時有人用這個統編開通就會互相等。寫的時候會等正在取消或開通的那一個，所以之後才查得準
  begin
    v_mark := iv.tax_change(t.id, p_tax_id);
  exception when unique_violation then raise exception 'tax_id_held';
  end;
  select * into c from iv.tax_claims where tax_id = p_tax_id and closed_at is null for update;
  if found then
    if not exists (select 1 from iv.tax_claims x where x.tenant_id = t.id and x.tax_id = p_tax_id) then raise exception 'tax_id_reserved'; end if;
    perform iv.tax_close(c.id);
  end if;
  -- 改正時，現在這個是剛才打錯的，不算這家公司用過的
  if t.tax_id is not null and r.done_at is null then insert into iv.tax_claims (tenant_id, tax_id, reserved, closed_at, mark) values (t.id, t.tax_id, false, clock_timestamp(), v_mark); end if;
  if p_redo is not null then perform iv.tax_redone(p_redo, p_run, c.id); end if;
  perform iv.ops_end(p_run, 'done');
end $$;

revoke all on function iv.tax_close(uuid), iv.tax_wait(), iv.tax_open(), iv.tax_doubt(uuid), iv.tax_ready(uuid), iv.tax_mended(iv.tax_redo), iv.tax_turn(uuid, text, text), iv.tax_redone(uuid, uuid, uuid), iv.ops_tax_left(uuid), iv.tax_forget(), iv.tax_lost(), iv.tax_held(uuid, text), iv.tax_change(uuid, text), iv.ops_tax(uuid, text), iv.ops_tax_release(uuid, text, text, text, uuid), iv.ops_tax_set(uuid, text, text, uuid) from public;
grant execute on function iv.tax_lost() to iv_app;
grant execute on function iv.ops_tax(uuid, text), iv.ops_tax_left(uuid), iv.ops_tax_release(uuid, text, text, text, uuid), iv.ops_tax_set(uuid, text, text, uuid) to iv_ops;
reset role;
