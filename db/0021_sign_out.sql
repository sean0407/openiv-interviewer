-- 瀏覽器登出馬上失效（CONTRACT.md「瀏覽器登出馬上失效」）：登入在 cookie 裡，登出時把那一次登入的編號記在這裡，被複製走的也不能再用。
-- 只加東西，不改既有的表，套用時沒有人會被登出，舊版網站照常能用。先套這個檔，再上新版網站；回復檔是 db/rollback/0021_sign_out.sql。
set local role iv_owner;
set local lock_timeout = '5s';

-- 只有隨機編號與那次登入的到期時間，看不出是誰、哪一家公司，所以沒有 tenant_id，也不進稽核
create table iv.signed_out (
  id uuid primary key,
  until timestamptz not null
);
create index on iv.signed_out (until);
-- 沒有任何規則，也不給 iv_app 權限：只能經過下面兩個函式
alter table iv.signed_out enable row level security;

create function iv.sign_out(p_id uuid, p_until timestamptz) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.me() is null then raise exception 'forbidden'; end if;
  if p_id is null or p_until is null then raise exception 'refused'; end if;
  -- 過期的登入本來就不能用，不必再記。別人正在清的先跳過，兩個人同時登出才不會互相等死
  delete from iv.signed_out where id in (select s.id from iv.signed_out s where s.until <= now() for update skip locked);
  -- 登入最久 12 小時，網站會多給 1 小時（主機之間的時間差），再久的不收
  insert into iv.signed_out (id, until) values (p_id, least(p_until, now() + interval '13 hours')) on conflict (id) do nothing;
end $$;
create function iv.is_signed_out(p_id uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.signed_out where id = p_id) $$;

revoke all on function iv.sign_out(uuid, timestamptz), iv.is_signed_out(uuid) from public;
grant execute on function iv.sign_out(uuid, timestamptz), iv.is_signed_out(uuid) to iv_app;
reset role;
