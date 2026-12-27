-- 公司自己註冊：統編格式與公司 Email 都驗證過才開通，送 3 場，一個統編只有一次。約定見 CONTRACT.md。
-- 上鎖順序：寄送紀錄 → 申請 → 公司 → 帳號。
set local role iv_owner;

-- 統編的檢查碼。財政部財政資訊中心「營利事業統一編號檢查碼邏輯修正說明」與附件（112 年 4 月起由被 10 整除改為被 5 整除）：
-- https://www.fia.gov.tw/singlehtml/3?cntId=c4d9cff38c8642ef8872774ee9987283
-- 各位數乘 1 2 1 2 1 2 4 1，乘積的十位與個位相加後全部加總，能被 5 整除。第 7 碼是 7 時 7×4=28、2+8=10，這一位取 1 或 0 都可以。
-- 全是 0 也會通過公式，但不是真的號碼
create function iv.tax_id_ok(p text) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p is null or p !~ '^[0-9]{8}$' or p = '00000000' then false else (
    select sum(x / 10 + x % 10) % 5 = 0 or (substr(p, 7, 1) = '7' and (sum(x / 10 + x % 10) - 10) % 5 in (0, 4))
      from (select substr(p, i, 1)::integer * (array[1, 2, 1, 2, 1, 2, 4, 1])[i] as x from generate_series(1, 8) i) d) end $$;
-- 舊的公司沒有統編。只存得進正規化後的 8 碼，所以唯一不會因為寫法不同而失效；停權的公司還在，也就不能再註冊
alter table iv.tenants add column tax_id text unique check (tax_id is null or iv.tax_id_ok(tax_id));
create unique index quota_ledger_one_trial on iv.quota_ledger (tenant_id) where kind = 'trial';

-- 全形轉半形、去頭尾空白。\u00a0 與 \u3000 會被 NFKC 變成一般空白；中文句號打成的點也算點
create function iv.plain(p text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select btrim(normalize(coalesce(p, ''), NFKC), E' \t\r\n') $$;
-- 只收英文網域（國際化網域由程式先轉成 xn--）、不收 + 標籤：用 Google 登入時拿到的是沒有標籤的那個。看不懂的回 null。
-- 轉換前就只收英數符號與它的全形（中文句號當作點）：İ、ﬁ、① 這類字會被 NFKC 或小寫變成英文字母，資料庫存的和寄信程式解出來的就可能是兩個不同的網域
create function iv.signup_email(p text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p !~ '^[ \t\r\n\u00a0\u3000]*[!-~\uff01-\uff5e\u3002\uff61]+[ \t\r\n\u00a0\u3000]*$' then null when length(e) <= 254 and length(split_part(e, '@', 1)) <= 64
      and e ~ '^[a-z0-9_''&-]+(\.[a-z0-9_''&-]+)*@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$' then e end
    from (select regexp_replace(lower(replace(iv.plain(p), U&'\3002', '.') collate "C"), '\.$', '') as e) x $$;
-- 免費、電信業者與拋棄式信箱，子網域也算。寫在函式裡而不是資料表：每次改都有版本、測試與正式一致，代價是加一個網域要新的 SQL 檔。
-- 不可能列完，擋的是隨手用個人信箱的人
create function iv.free_email(p_email text) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select d ~ '(^|\.)(yahoo|hotmail|outlook)\.[a-z]{2,3}(\.[a-z]{2})?$' or exists (select 1 from unnest(array[
      'gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'privaterelay.appleid.com', 'ymail.com', 'rocketmail.com', 'aol.com',
      'live.com', 'live.com.tw', 'livemail.tw', 'live.cn', 'live.jp', 'live.hk', 'live.co.uk', 'msn.com', 'msn.cn', 'windowslive.com', 'passport.com',
      'hinet.net', 'pchome.com.tw', 'mail2000.com.tw', 'ethome.net.tw', 'kbronet.com.tw', 'tfn.net.tw', 'tisnet.net.tw', 'gigigaga.com', 'sinamail.com', 'seed.net.tw', 'so-net.net.tw', 'giga.net.tw', 'apol.com.tw', 'url.com.tw', 'xuite.net', 'yam.com', 'kimo.com', 'kimo.com.tw',
      'qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', '139.com', 'sina.com', 'sina.cn', 'sina.com.tw', 'sohu.com', 'naver.com', 'hanmail.net', 'daum.net',
      'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net', 'gmx.de', 'mail.com', 'zohomail.com', 'yandex.com', 'yandex.ru', 'mail.ru',
      'tutanota.com', 'tuta.com', 'tuta.io', 'fastmail.com', 'hey.com', 'duck.com',
      'mailinator.com', 'guerrillamail.com', 'sharklasers.com', '10minutemail.com', 'yopmail.com', 'temp-mail.org', 'tempmail.com', 'trashmail.com']) f
      where d = f or right(d, length(f) + 1) = '.' || f)
    from (select split_part(p_email, '@', 2) as d) x $$;

-- 還沒開通的申請。這時還沒有公司，所以沒有 tenant_id，也不寫稽核（會留下個資）；網站身分完全碰不到這兩張表。
-- 不存 token 與驗證碼：6 位數單獨雜湊一下子就能全部試完，和沒有存的 token 一起雜湊，拿到資料庫也猜不出來
create table iv.signups (
  token_hash text primary key,
  code_hash text not null,
  company text not null,
  tax_id text not null,
  email text not null unique,
  name text not null,
  created_at timestamptz not null,
  tries integer not null default 0 check (tries between 0 and 5),
  passed boolean not null default false,
  -- 最後一次輸入驗證碼的交易
  tried_in xid8
);
-- 寄過幾次，只用來算上限：不存 Email 本身
create table iv.signup_sends (
  id bigint generated always as identity primary key,
  email_hash text not null,
  tax_id text not null,
  at timestamptz not null
);
create index on iv.signup_sends (at);
alter table iv.signups enable row level security;
alter table iv.signup_sends enable row level security;

-- 清除：申請留 1 小時、寄送紀錄留 24 小時。排程至少每小時呼叫一次；沒有參數，誰呼叫都一樣
create function iv.signup_purge() returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  delete from iv.signup_sends where at <= clock_timestamp() - interval '24 hours';
  delete from iv.signups where created_at <= clock_timestamp() - interval '1 hour';
end $$;

-- 申請與重寄都是這一個：同一個 Email 再送一次，舊的就失效。統編或 Email 有沒有註冊過，回答都一樣。
-- 程式要等交易提交之後才寄信，而且只能寄到這裡回傳的 email，不能用使用者填的原文；token 給瀏覽器，code 只能放進信裡
create function iv.signup_start(p_company text, p_tax_id text, p_email text, p_name text) returns table (token text, code text, email text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_company text := iv.plain(p_company);
  v_name text := iv.plain(p_name);
  v_tax text := regexp_replace(iv.plain(p_tax_id), '[\s-]', '', 'g');
  v_email text := iv.signup_email(p_email);
  v_now timestamptz;
  seen constant text := '[^\s\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]';
begin
  if length(v_company) > 80 or v_company !~ seen or v_company ~ '[[:cntrl:]]' then raise exception 'bad_company'; end if;
  if length(v_name) > 60 or v_name !~ seen or v_name ~ '[[:cntrl:]]' then raise exception 'bad_name'; end if;
  if not iv.tax_id_ok(v_tax) then raise exception 'bad_tax_id'; end if;
  if v_email is null then raise exception 'bad_signup_email'; end if;
  if iv.free_email(v_email) then raise exception 'free_email'; end if;
  -- 一次只讓一個人數，同時送也不會超過
  lock table iv.signup_sends in share row exclusive mode;
  perform iv.signup_purge();
  v_now := clock_timestamp();
  -- 每寄一次就多 5 次猜碼的機會，所以一天也要有上限；紀錄只留 24 小時，全部都算
  if (select count(*) from iv.signup_sends where email_hash = iv.hash(v_email)) >= 10 then raise exception 'signup_wait_day'; end if;
  if (select count(*) from iv.signup_sends where email_hash = iv.hash(v_email) and at > v_now - interval '1 hour') >= 5
    or (select count(*) from iv.signup_sends where tax_id = v_tax and at > v_now - interval '1 hour') >= 10 then raise exception 'signup_wait'; end if;
  if (select count(*) from iv.signup_sends) >= 500 then raise exception 'signup_busy'; end if;
  insert into iv.signup_sends (email_hash, tax_id, at) values (iv.hash(v_email), v_tax, v_now);
  delete from iv.signups s where s.email = v_email;
  token := gen_random_uuid()::text;
  email := v_email;
  code := lpad((('x' || encode(substr(sha256(uuid_send(gen_random_uuid())), 1, 7), 'hex'))::bit(56)::bigint % 1000000)::text, 6, '0');
  insert into iv.signups (token_hash, code_hash, company, tax_id, email, name, created_at)
    values (iv.hash(token), iv.hash(token || ':' || code), v_company, v_tax, v_email, v_name, v_now);
  return next;
end $$;

-- 輸入驗證碼分兩步，而且要在兩個交易裡：這一步只記次數與對不對，不說結果；下一步才說。
-- 不然程式在猜錯之後取消交易，次數就沒記到，可以一直猜。所以這裡對與錯的反應要完全一樣，猜對之後再送也照算
create function iv.signup_check(p_token text, p_code text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s iv.signups; v_code text := regexp_replace(iv.plain(p_code), '\s', '', 'g');
begin
  select * into s from iv.signups where token_hash = iv.hash(p_token) for update;
  if not found or s.created_at <= clock_timestamp() - interval '10 minutes' then raise exception 'signup_expired'; end if;
  if s.tries >= 5 then raise exception 'signup_tries'; end if;
  if v_code !~ '^[0-9]{6}$' then raise exception 'bad_code'; end if;
  update iv.signups set tries = tries + 1, passed = passed or code_hash = iv.hash(p_token || ':' || v_code), tried_in = pg_current_xact_id() where token_hash = s.token_hash;
end $$;

-- 開通：公司、帳號、管理員、3 場、稽核一起成立。申請刪掉，驗證碼就不能再用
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

revoke all on function iv.tax_id_ok(text), iv.plain(text), iv.signup_email(text), iv.free_email(text), iv.signup_purge(),
  iv.signup_start(text, text, text, text), iv.signup_check(text, text), iv.signup_open(text) from public;
grant execute on function iv.signup_start(text, text, text, text), iv.signup_check(text, text), iv.signup_open(text), iv.signup_purge() to iv_app;
reset role;
