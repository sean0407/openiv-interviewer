-- 逐台登出電腦；停用成員、停權公司時，電腦的憑證永遠作廢（CONTRACT.md「登入的電腦」）。
-- 和營運工具的 0011_ops.sql 的關係：沒有它也能套用，先後都可以，兩邊不互相呼叫。
--   營運停用成員（iv.ops_set_member）、停用公司（iv.ops_set_company）改的是 memberships.active 與 tenants.status，
--   這裡的觸發器看的就是這兩欄，所以公司管理員、營運、以後新增的路都一樣，不必各寫一次。
--   0011 有 memberships.ops_was_active：恢復時 active 變回 true，但這裡只作廢、不復原，要重新登入。
set local role iv_owner;

-- 稽核只記登入與作廢，不記每一次使用。先拿掉舊的，下面補時間才不會每張憑證多記一筆
drop trigger log_change on iv.devices;
-- 系統種類與最後使用時間；不存 IP、電腦名稱或版本。以前登入的不知道是哪一種，最後使用時間從登入時間算起
alter table iv.devices add column system text not null default 'unknown' check (system in ('mac', 'windows', 'unknown')),
  add column seen_at timestamptz;
update iv.devices set seen_at = created_at;
alter table iv.devices alter column seen_at set default now(), alter column seen_at set not null;
grant insert (system) on iv.devices to iv_app;

create trigger log_change after insert or delete on iv.devices for each row execute function iv.log_change();
create trigger log_revoked after update on iv.devices for each row when (old.revoked_at is distinct from new.revoked_at) execute function iv.log_change();

-- 作廢只寫在這裡。停用成員：這個人在這家公司的全部；停權公司：全公司的。已經作廢的不動
create function iv.revoke_devices() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_table_name = 'tenants' then
    update iv.devices set revoked_at = now() where tenant_id = new.id and revoked_at is null;
  else
    -- 和 check_device 同一把鎖：正在換憑證的先做完，下面才看得到那一張。keep_admin 也鎖這一列
    perform 1 from iv.tenants where id = new.tenant_id for no key update;
    update iv.devices set revoked_at = now() where tenant_id = new.tenant_id and account_id = new.account_id and revoked_at is null;
  end if;
  return null;
end $$;
create trigger revoke_devices after update on iv.memberships for each row when (old.active and not new.active) execute function iv.revoke_devices();
create trigger revoke_devices after update on iv.tenants for each row when (old.status = 'active' and new.status <> 'active') execute function iv.revoke_devices();
-- 改成員之前先鎖公司，和營運工具的 iv.ops_set_member 同一個順序。不然一邊鎖了成員等公司、一邊鎖了公司等成員，會有一邊失敗。
-- 營運那邊自己先鎖了，沒有設定目前公司，這裡什麼都不做
create function iv.lock_company() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.tenants where id = iv.tenant() for no key update;
  return null;
end $$;
create trigger lock_company before update on iv.memberships for each statement execute function iv.lock_company();
-- 換憑證的同時被停用：排在後面的要再看一次，不然會留下一張恢復後還能用的
create function iv.check_device() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.tenants where id = new.tenant_id for share;
  if not exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.tenant_id = new.tenant_id and m.account_id = new.account_id and m.active and t.status = 'active') then raise exception 'state'; end if;
  return new;
end $$;
create trigger check_device before insert on iv.devices for each row execute function iv.check_device();
-- 套用之前就停用、停權的，也不能在恢復後又能用
update iv.devices d set revoked_at = now() from iv.memberships m join iv.tenants t on t.id = m.tenant_id
  where m.tenant_id = d.tenant_id and m.account_id = d.account_id and d.revoked_at is null and not (m.active and t.status = 'active');

-- 管理員看公司其他人登入中的電腦；自己的用資料列規則看。不回憑證雜湊
create function iv.company_devices() returns table (id uuid, account_id uuid, name text, email text, system text, created_at timestamptz, seen_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.is_admin() then raise exception 'forbidden'; end if;
  return query select d.id, d.account_id, m.name, m.email, d.system, d.created_at, d.seen_at
    from iv.devices d join iv.memberships m on m.tenant_id = d.tenant_id and m.account_id = d.account_id
    where d.tenant_id = iv.tenant() and d.account_id <> iv.me() and d.revoked_at is null and d.expires_at > now()
    order by m.name, m.email, d.seen_at desc, d.id;
end $$;
-- 登出一台：自己的，或管理員登出同公司的。猜的編號、別家公司的、不是管理員看別人的，都說一樣的 not_found。已經登出的再按一次不算錯
create function iv.sign_out_device(p_id uuid) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.member() then raise exception 'not_found'; end if;
  update iv.devices set revoked_at = now() where id = p_id and tenant_id = iv.tenant() and (account_id = iv.me() or iv.is_admin());
  if not found then raise exception 'not_found'; end if;
end $$;
-- 記最後使用時間：有效的才記，5 分鐘內記過就不再寫。傳雜湊，因為網頁登入裡記的是雜湊
create function iv.device_seen(p_hash text) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.devices set seen_at = now() where token_hash = p_hash and revoked_at is null and expires_at > now() and seen_at < now() - interval '5 minutes' $$;
-- 這張憑證是不是被作廢的（不是過期）。要拿得出原始憑證才問得到
create function iv.device_revoked(p_token text) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.devices where token_hash = iv.hash(p_token) and revoked_at is not null) $$;

revoke all on function iv.lock_company(), iv.revoke_devices(), iv.check_device(), iv.company_devices(), iv.sign_out_device(uuid), iv.device_seen(text), iv.device_revoked(text) from public;
grant execute on function iv.company_devices(), iv.sign_out_device(uuid), iv.device_seen(text), iv.device_revoked(text) to iv_app;
reset role;
