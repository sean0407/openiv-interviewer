-- 公司、成員、職缺。規則：
--  * 網站用 iv_app 連線，只能透過 RLS 看到「自己這家公司、自己有權限」的資料。
--  * 身分由每個交易的 app.me（帳號）與 app.tenant（公司）決定；沒設就什麼都看不到。
--  * 有 tenant_id 的表，外鍵一律帶 tenant_id，不會連到別家公司。
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'iv_owner') then create role iv_owner nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'iv_app') then create role iv_app nologin; end if;
end $$;
grant iv_owner to current_user;
create schema iv authorization iv_owner;
set local role iv_owner;
-- 之後新增的函式也預設不開放
alter default privileges revoke execute on functions from public;

create table iv.accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email) and length(email) <= 254),
  google_sub text unique,
  created_at timestamptz not null default now()
);
create table iv.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  status text not null default 'active' check (status in ('active', 'suspended')),
  created_at timestamptz not null default now()
);
create table iv.memberships (
  tenant_id uuid not null references iv.tenants,
  account_id uuid not null references iv.accounts,
  email text not null,
  name text not null check (length(btrim(name)) between 1 and 60),
  is_admin boolean not null default false,
  can_hire boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, account_id),
  unique (tenant_id, email)
);
create index on iv.memberships (account_id);
create table iv.jobs (
  id uuid primary key,
  tenant_id uuid not null references iv.tenants,
  title text not null check (length(btrim(title)) between 1 and 120),
  description text not null default '' check (length(description) <= 20000),
  status text not null default 'draft' check (status in ('draft', 'open', 'closed')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  -- 每次修改加一，兩個人同時改時後存的會被擋下來
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, created_by) references iv.memberships (tenant_id, account_id)
);
create index on iv.jobs (tenant_id, created_at desc);
create table iv.job_members (
  tenant_id uuid not null,
  job_id uuid not null,
  account_id uuid not null,
  lead boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (job_id, account_id),
  foreign key (tenant_id, job_id) references iv.jobs (tenant_id, id),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id)
);
create index on iv.job_members (tenant_id, account_id);
create table iv.audit (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references iv.tenants,
  actor uuid,
  action text not null,
  target text not null,
  detail jsonb not null default '{}',
  at timestamptz not null default now()
);
create index on iv.audit (tenant_id, id desc);

-- 目前的身分
create function iv.me() returns uuid language sql stable set search_path = '' as
  $$ select nullif(current_setting('app.me', true), '')::uuid $$;
create function iv.tenant() returns uuid language sql stable set search_path = '' as
  $$ select nullif(current_setting('app.tenant', true), '')::uuid $$;
create function iv.member() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.tenant_id = iv.tenant() and m.account_id = iv.me() and m.active and t.status = 'active') $$;
create function iv.is_admin() returns boolean language sql stable security definer set search_path = '' as $$
  select iv.member() and exists (select 1 from iv.memberships m where m.tenant_id = iv.tenant() and m.account_id = iv.me() and m.is_admin) $$;
create function iv.can_hire() returns boolean language sql stable security definer set search_path = '' as $$
  select iv.member() and exists (select 1 from iv.memberships m where m.tenant_id = iv.tenant() and m.account_id = iv.me() and m.can_hire) $$;
create function iv.on_job(p_job uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select iv.member() and exists (select 1 from iv.job_members j where j.tenant_id = iv.tenant() and j.job_id = p_job and j.account_id = iv.me()) $$;
create function iv.leads(p_job uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select iv.can_hire() and exists (select 1 from iv.job_members j where j.tenant_id = iv.tenant() and j.job_id = p_job and j.account_id = iv.me() and j.lead) $$;

-- 有沒有還在職、仍可招募的負責人；沒有就要管理員交接
create function iv.has_lead(p_job uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from iv.job_members j join iv.memberships m on m.tenant_id = j.tenant_id and m.account_id = j.account_id
    where j.tenant_id = iv.tenant() and j.job_id = p_job and j.lead and m.active and m.can_hire) $$;

-- 登入：Email 要先被某家啟用中的公司加入；第一次登入綁定 Google 帳號
create function iv.sign_in(p_email text, p_sub text) returns uuid language plpgsql security definer set search_path = '' as $$
declare a iv.accounts;
begin
  select * into a from iv.accounts where email = lower(btrim(p_email)) for update;
  if a.id is null or not exists (select 1 from iv.memberships m join iv.tenants t on t.id = m.tenant_id
      where m.account_id = a.id and m.active and t.status = 'active') then return null; end if;
  if a.google_sub is null then
    -- 這個 Google 帳號已經綁在另一個 Email 上（例如公司改過 Email）
    if exists (select 1 from iv.accounts where google_sub = p_sub) then raise exception 'rebind'; end if;
    update iv.accounts set google_sub = p_sub where id = a.id;
  elsif a.google_sub <> p_sub then raise exception 'rebind'; end if;
  return a.id;
end $$;
create function iv.my_tenants() returns table (tenant_id uuid, tenant_name text, name text, email text, is_admin boolean, can_hire boolean)
language sql stable security definer set search_path = '' as $$
  select t.id, t.name, m.name, m.email, m.is_admin, m.can_hire from iv.memberships m join iv.tenants t on t.id = m.tenant_id
    where m.account_id = iv.me() and m.active and t.status = 'active' order by t.name, t.id $$;
create function iv.add_member(p_email text, p_name text, p_admin boolean, p_hire boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_email text := lower(btrim(p_email)); v_id uuid;
begin
  if not iv.is_admin() then raise exception 'forbidden'; end if;
  if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then raise exception 'bad_email'; end if;
  if exists (select 1 from iv.memberships where tenant_id = iv.tenant() and email = v_email) then raise exception 'member_exists'; end if;
  insert into iv.accounts (email) values (v_email) on conflict (email) do nothing;
  select id into v_id from iv.accounts where email = v_email;
  insert into iv.memberships (tenant_id, account_id, email, name, is_admin, can_hire)
    values (iv.tenant(), v_id, v_email, btrim(p_name), p_admin, p_hire);
end $$;

-- 公司至少留一位管理員、職缺至少留一位負責人（先鎖住再數，兩個人同時改也不會都過）
create function iv.keep_admin() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- no key：不擋外鍵檢查，避免和開職缺互相等待
  perform 1 from iv.tenants where id = new.tenant_id for no key update;
  if not exists (select 1 from iv.memberships where tenant_id = new.tenant_id and is_admin and active) then raise exception 'last_admin'; end if;
  return null;
end $$;
create trigger keep_admin after update on iv.memberships for each row execute function iv.keep_admin();

-- 管理員不能替自己加招募權限，要由另一位管理員給
create function iv.check_member() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.account_id = iv.me() and new.can_hire and not old.can_hire then raise exception 'self_grant'; end if;
  return new;
end $$;
create trigger check_member before update on iv.memberships for each row execute function iv.check_member();

create function iv.check_job_member() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- 這裡比 RLS 早執行，先擋掉別家公司，錯誤訊息才不會透露對方有哪些成員
  if new.tenant_id is distinct from iv.tenant() then raise exception 'forbidden'; end if;
  -- 管理員不能把自己放進別人的職缺；開職缺時由 first_lead 觸發的那一次除外
  if new.account_id = iv.me() and pg_trigger_depth() = 1 and not iv.leads(new.job_id) then raise exception 'self_grant'; end if;
  -- 鎖住這位成員，避免指派的同時被停用
  perform 1 from iv.memberships where tenant_id = new.tenant_id and account_id = new.account_id and active and (can_hire or not new.lead) for share;
  if not found then raise exception 'bad_member'; end if;
  return new;
end $$;
create trigger check_job_member before insert or update on iv.job_members for each row execute function iv.check_job_member();

create function iv.keep_lead() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from iv.jobs where id = old.job_id for no key update;
  if old.lead and not iv.has_lead(old.job_id) then raise exception 'last_lead'; end if;
  return null;
end $$;
create trigger keep_lead after update or delete on iv.job_members for each row execute function iv.keep_lead();

create function iv.first_lead() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into iv.job_members (tenant_id, job_id, account_id, lead) values (new.tenant_id, new.id, new.created_by, true);
  return null;
end $$;
create trigger first_lead after insert on iv.jobs for each row execute function iv.first_lead();

create function iv.touch() returns trigger language plpgsql set search_path = '' as $$
begin new.version := old.version + 1; new.updated_at := now(); return new; end $$;
create trigger touch before update on iv.jobs for each row execute function iv.touch();
create trigger touch before update on iv.memberships for each row execute function iv.touch();

-- 稽核：只記誰、什麼時候、動了哪些欄位，不記內容。只能新增
create function iv.log_change() returns trigger language plpgsql security definer set search_path = '' as $$
declare r jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end; o jsonb; cols jsonb := '[]';
begin
  if tg_op = 'UPDATE' then
    o := to_jsonb(old);
    select coalesce(jsonb_agg(k order by k), '[]') into cols from jsonb_object_keys(r) k
      where r -> k is distinct from o -> k and k not in ('version', 'updated_at');
    if cols = '[]' then return null; end if;
  end if;
  insert into iv.audit (tenant_id, actor, action, target, detail)
    values ((r ->> 'tenant_id')::uuid, iv.me(), tg_table_name || '.' || lower(tg_op),
      concat_ws(':', coalesce(r ->> 'job_id', r ->> 'id'), r ->> 'account_id'), jsonb_build_object('changed', cols));
  return null;
end $$;
create trigger log_change after insert or update or delete on iv.memberships for each row execute function iv.log_change();
create trigger log_change after insert or update or delete on iv.jobs for each row execute function iv.log_change();
create trigger log_change after insert or update or delete on iv.job_members for each row execute function iv.log_change();
create function iv.no_change() returns trigger language plpgsql set search_path = '' as $$ begin raise exception 'audit_is_append_only'; end $$;
create trigger no_change before update or delete on iv.audit for each statement execute function iv.no_change();

-- 權限：預設全部收回，再逐項給
revoke all on schema iv from public;
revoke all on all functions in schema iv from public;
grant usage on schema iv to iv_app;
grant execute on function iv.me(), iv.tenant(), iv.member(), iv.is_admin(), iv.can_hire(), iv.on_job(uuid), iv.leads(uuid), iv.has_lead(uuid),
  iv.sign_in(text, text), iv.my_tenants(), iv.add_member(text, text, boolean, boolean) to iv_app;
grant select on iv.tenants, iv.memberships, iv.jobs, iv.job_members, iv.audit to iv_app;
grant update (name, is_admin, can_hire, active) on iv.memberships to iv_app;
grant insert (id, tenant_id, title, description, created_by), update (title, description, status) on iv.jobs to iv_app;
grant insert (tenant_id, job_id, account_id, lead), update (lead) on iv.job_members to iv_app;
grant delete on iv.job_members to iv_app;

alter table iv.accounts enable row level security;
alter table iv.tenants enable row level security;
alter table iv.memberships enable row level security;
alter table iv.jobs enable row level security;
alter table iv.job_members enable row level security;
alter table iv.audit enable row level security;
create policy see on iv.tenants for select to iv_app using (id = iv.tenant() and iv.member());
-- 一般面試官只看得到自己；要指派人的管理員與負責人才看得到同事名單
create policy see on iv.memberships for select to iv_app
  using (tenant_id = iv.tenant() and (iv.is_admin() or iv.can_hire() or (account_id = iv.me() and iv.member())));
create policy change on iv.memberships for update to iv_app
  using (tenant_id = iv.tenant() and iv.is_admin()) with check (tenant_id = iv.tenant());
-- 管理員看得到職缺才能處理離職交接；應徵者內容（之後的表）不給
create policy see on iv.jobs for select to iv_app using (tenant_id = iv.tenant() and (iv.is_admin() or iv.on_job(id)));
create policy make on iv.jobs for insert to iv_app with check (tenant_id = iv.tenant() and created_by = iv.me() and iv.can_hire());
create policy change on iv.jobs for update to iv_app using (tenant_id = iv.tenant() and iv.leads(id)) with check (tenant_id = iv.tenant());
create policy see on iv.job_members for select to iv_app using (tenant_id = iv.tenant() and (iv.is_admin() or iv.on_job(job_id)));
create policy make on iv.job_members for insert to iv_app with check (tenant_id = iv.tenant() and (iv.is_admin() or iv.leads(job_id)));
create policy change on iv.job_members for update to iv_app
  using (tenant_id = iv.tenant() and (iv.is_admin() or iv.leads(job_id))) with check (tenant_id = iv.tenant());
create policy remove on iv.job_members for delete to iv_app using (tenant_id = iv.tenant() and (iv.is_admin() or iv.leads(job_id)));
create policy see on iv.audit for select to iv_app using (tenant_id = iv.tenant() and iv.is_admin());
reset role;
