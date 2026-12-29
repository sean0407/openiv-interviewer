-- 註冊的 IP 次數限制改成所有主機共用一份（CONTRACT.md「公司註冊」）。以前記在各主機的記憶體，主機一多就等於沒擋住。
-- 只加東西，不改既有的表，舊版網站照常能用。先套這個檔，再上新版網站；回復檔是 db/rollback/0022_signup_shared.sql。
set local role iv_owner;
set local lock_timeout = '5s';

-- 每個來源、每種動作一列：key 是網站用密鑰算的比對值，這裡看不出 IP，也沒有密鑰可以試。還沒有公司，所以沒有 tenant_id，也不進稽核
create table iv.signup_hits (
  key text primary key,
  last timestamptz not null,
  times timestamptz[] not null
);
create index on iv.signup_hits (last);
-- 沒有任何規則，也不給 iv_app 權限：只能經過 iv.signup_hit
alter table iv.signup_hits enable row level security;

-- 記一次，回傳能不能繼續。滑動的一小時：申請 10 次、輸入碼 30 次；被擋下的那次不算，也不延長
create function iv.signup_hit(p_what text, p_key text) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_most integer := case p_what when 'start' then 10 when 'code' then 30 end; v_key text := p_what || ' ' || p_key; v_times timestamptz[]; v_now timestamptz;
begin
  if v_most is null or (p_key ~ '^[A-Za-z0-9_-]{43}$') is not true then raise exception 'refused'; end if;
  -- 同一個來源同時來的，在這裡排隊
  insert into iv.signup_hits as h (key, last, times) values (v_key, clock_timestamp(), '{}') on conflict (key) do update set last = h.last returning h.times into v_times;
  v_now := clock_timestamp();
  v_times := array(select t from unnest(v_times) t where t > v_now - interval '1 hour' order by t);
  if cardinality(v_times) >= v_most then return false; end if;
  update iv.signup_hits set last = v_now, times = v_times || v_now where key = v_key;
  -- 順手清掉過期的，一次最多 100 列；別人正在用的先跳過，而且要在拿到自己那一列之後才清，才不會互相等死
  delete from iv.signup_hits where key in (select h.key from iv.signup_hits h where h.last <= clock_timestamp() - interval '1 hour' limit 100 for update skip locked);
  return true;
end $$;

-- 和 0005 的一樣，多清一張表。iv.signup_start 也會叫它，所以一次最多一萬列，別人的申請才不會等太久；剩的下一次再清
create or replace function iv.signup_purge() returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  delete from iv.signup_sends where at <= clock_timestamp() - interval '24 hours';
  delete from iv.signups where created_at <= clock_timestamp() - interval '1 hour';
  delete from iv.signup_hits where key in (select h.key from iv.signup_hits h where h.last <= clock_timestamp() - interval '1 hour' limit 10000 for update skip locked);
end $$;

revoke all on function iv.signup_hit(text, text) from public;
grant execute on function iv.signup_hit(text, text) to iv_app;
reset role;
