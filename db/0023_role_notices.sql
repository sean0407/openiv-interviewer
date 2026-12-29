-- 人員變動通知（CONTRACT.md「人員變動通知」）：管理員把人加進職缺、換負責人、設定或取消管理員時，留紀錄並通知別的管理員與這個職缺的負責人。
-- 系統認不出同一個人的第二個帳號，所以不猜，一律通知。用觸發器：直接改資料也躲不掉，而且和那次變動同一個交易。
-- 只加東西，不改既有的表，舊程式照常。先套這個檔，再上新版網站；回復檔是 db/rollback/0023_role_notices.sql。
set local role iv_owner;
set local lock_timeout = '5s';

create table iv.role_notices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants (id),
  at timestamptz not null default clock_timestamp(),
  actor uuid not null,
  account_id uuid not null,
  -- 空的是公司管理員的變動
  job_id uuid,
  was text not null check (was in ('none', 'member', 'admin', 'interviewer', 'lead')),
  now text not null check (now in ('none', 'member', 'admin', 'interviewer', 'lead') and now <> was),
  -- 那時候沒有別人可通知：之後加入的管理員與負責人看得到
  alone boolean not null,
  tx xid8 not null default pg_current_xact_id(),
  unique (tenant_id, id),
  foreign key (tenant_id, actor) references iv.memberships (tenant_id, account_id),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id),
  foreign key (tenant_id, job_id) references iv.jobs (tenant_id, id),
  check ((job_id is null) = (was in ('none', 'member', 'admin') and now in ('member', 'admin')))
);
create index on iv.role_notices (tenant_id, at);
create index on iv.role_notices (tenant_id, job_id);
-- 收件人在當時就記下：之後被移出職缺，給他的那一則還在
create table iv.role_notice_people (
  tenant_id uuid not null,
  notice_id uuid not null,
  account_id uuid not null,
  seen_at timestamptz,
  mailed_at timestamptz,
  mail_tried_at timestamptz,
  primary key (notice_id, account_id),
  foreign key (tenant_id, notice_id) references iv.role_notices (tenant_id, id),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id)
);
create index on iv.role_notice_people (tenant_id, account_id);
-- 沒有任何規則，也不給 iv_app 權限：只能經過下面的函式，誰都改不了、刪不掉
alter table iv.role_notices enable row level security;
alter table iv.role_notice_people enable row level security;
create trigger log_change after insert or update or delete on iv.role_notices for each row execute function iv.log_change();
create trigger log_change after insert or update or delete on iv.role_notice_people for each row execute function iv.log_change();

create function iv.note_role() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_me uuid := iv.me(); v_tenant uuid; v_who uuid; v_job uuid; v_was text; v_now text; v_down boolean; v_id uuid := gen_random_uuid(); v_people uuid[]; v_told boolean;
begin
  -- 註冊、營運工具、刪除公司沒有身分，各有自己的紀錄
  if v_me is null then return null; end if;
  if tg_table_name = 'job_members' then
    v_was := case when tg_op = 'INSERT' then 'none' when old.lead then 'lead' else 'interviewer' end;
    v_now := case when tg_op = 'DELETE' then 'none' when new.lead then 'lead' else 'interviewer' end;
    if tg_op = 'DELETE' then v_tenant := old.tenant_id; v_who := old.account_id; v_job := old.job_id; else v_tenant := new.tenant_id; v_who := new.account_id; v_job := new.job_id; end if;
  else
    v_was := case when tg_op = 'INSERT' then 'none' when old.is_admin then 'admin' else 'member' end;
    v_now := case when new.is_admin then 'admin' else 'member' end;
    v_tenant := new.tenant_id; v_who := new.account_id;
    if v_was = 'none' and v_now = 'member' then return null; end if;
  end if;
  -- 自己開職缺成為負責人、自己退出，不是動別人
  if v_was = v_now or v_who = v_me then return null; end if;
  v_down := v_was in ('lead', 'admin');
  -- 少了一位負責人：不管誰動手都要說，不然分身當上負責人就能自己趕走原來的。其他的只看管理員
  if v_job is not null and not v_down and (v_now = 'none' or not iv.is_admin()) then return null; end if;
  -- 只看負責人這個身分，不看還能不能招募、有沒有停用：先關掉他的權限、先停用他再換人，也躲不過，重新啟用後就看得到。被加的人不算；被拿掉的要收到
  select array_agg(m.account_id), coalesce(bool_or(m.active), false) into v_people, v_told from iv.memberships m where m.tenant_id = v_tenant and m.account_id <> v_me
    and case when m.account_id = v_who then v_down
      else (m.is_admin and m.active) or (v_job is not null and exists (select 1 from iv.job_members j where j.tenant_id = v_tenant and j.job_id = v_job and j.account_id = m.account_id and j.lead)) end;
  insert into iv.role_notices (id, tenant_id, actor, account_id, job_id, was, now, alone) values (v_id, v_tenant, v_me, v_who, v_job, v_was, v_now, not v_told);
  insert into iv.role_notice_people (tenant_id, notice_id, account_id) select v_tenant, v_id, x from unnest(v_people) x;
  return null;
end $$;
create trigger note_role after insert or update of lead or delete on iv.job_members for each row execute function iv.note_role();
create trigger note_role after insert or update of is_admin on iv.memberships for each row execute function iv.note_role();

-- 我看得到的：寄給我的；我自己被動過之後，同一則裡後來又動我的（被移除又加回來）；還有當時沒有別人可通知的，現在的管理員與這個職缺的負責人看得到（動手的人與被動的人除外）
create function iv.role_visible(n iv.role_notices) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select n.tenant_id = iv.tenant() and iv.member() and (exists (select 1 from iv.role_notice_people p where p.notice_id = n.id and p.account_id = iv.me())
    or (n.account_id = iv.me() and exists (select 1 from iv.role_notices k join iv.role_notice_people p on p.notice_id = k.id and p.account_id = iv.me()
      where k.tenant_id = n.tenant_id and k.actor = n.actor and k.account_id = n.account_id and k.job_id is not distinct from n.job_id and (k.at, k.id) < (n.at, n.id)))
    or (n.alone and iv.me() not in (n.actor, n.account_id) and (iv.is_admin() or exists (select 1 from iv.job_members j where j.tenant_id = n.tenant_id and j.job_id = n.job_id and j.account_id = iv.me() and j.lead)))) $$;
-- 同一個動手的人、同一人、同一職缺算一則，每一則最多給最近 200 步：連續切換幾千次也洗不掉別則，頁面也不會太大。total 是全部幾步，topped 是曾經當過負責人（或管理員）
create function iv.my_role_notices() returns table (id uuid, at timestamptz, actor uuid, actor_name text, actor_email text, account_id uuid, name text, email text, job_id uuid, job_title text, was text, now text, alone boolean, seen boolean, total integer, topped boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.id, x.at, x.actor, a.name, a.email, x.account_id, w.name, w.email, x.job_id, j.title, x.was, x.now, x.alone, x.seen, x.total, x.topped
    from (select n.*, coalesce(p.seen_at is not null, false) as seen, (count(*) over g)::integer as total, bool_or(n.was in ('lead', 'admin') or n.now in ('lead', 'admin')) over g as topped,
        row_number() over (partition by n.actor, n.account_id, n.job_id order by n.at desc, n.id desc) as back
      from iv.role_notices n left join iv.role_notice_people p on p.notice_id = n.id and p.account_id = iv.me()
      where n.tenant_id = iv.tenant() and iv.role_visible(n) window g as (partition by n.actor, n.account_id, n.job_id)) x
    join iv.memberships a on a.tenant_id = x.tenant_id and a.account_id = x.actor
    join iv.memberships w on w.tenant_id = x.tenant_id and w.account_id = x.account_id
    left join iv.jobs j on j.tenant_id = x.tenant_id and j.id = x.job_id
    where x.back <= 200 order by x.at desc, x.id desc $$;
-- 只記「我看過了」：這幾件，和同一則裡更早的。之後才發生的不算；看不到的編號不理
create function iv.see_role_notices(p_ids uuid[]) returns void language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into iv.role_notice_people as x (tenant_id, notice_id, account_id, seen_at, mailed_at)
    select n.tenant_id, n.id, iv.me(), clock_timestamp(), clock_timestamp() from iv.role_notices n
      where n.tenant_id = iv.tenant() and iv.role_visible(n) and exists (select 1 from iv.role_notices k where k.id = any (p_ids[1:1000]) and k.tenant_id = n.tenant_id and iv.role_visible(k)
        and k.actor = n.actor and k.account_id = n.account_id and k.job_id is not distinct from n.job_id and (n.at, n.id) <= (k.at, k.id)) order by n.id
    on conflict (notice_id, account_id) do update set seen_at = coalesce(x.seen_at, excluded.seen_at) where x.seen_at is null $$;
-- 這一次動作通知了幾個人；沒有需要通知的是 null，0 是沒有別人可通知。要在同一個交易裡問
create function iv.role_told() returns integer language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (select count(distinct p.account_id) from iv.role_notices n join iv.role_notice_people p on p.notice_id = n.id join iv.memberships m on m.tenant_id = p.tenant_id and m.account_id = p.account_id and m.active where n.tenant_id = iv.tenant() and n.actor = iv.me() and n.tx = pg_current_xact_id())::integer
    where exists (select 1 from iv.role_notices n where n.tenant_id = iv.tenant() and n.actor = iv.me() and n.tx = pg_current_xact_id()) $$;

-- 寄信：領出該寄的，寄成功要叫 role_mail_sent；沒叫就是沒寄成，5 分鐘後再領得到。同一位收件人一小時最多一封，還在寄的時候也不領第二封；看過的、超過 3 天的不寄（網站裡看得到）。
-- p_actor 只用來挑收件人：挑到的人，別人動的、還沒寄的也一起帶走，不然後面的小事會一直把前面沒寄成的擠掉（一小時一封）。沒試過的人排前面，一直寄不成的不會佔住名額。
-- p_limit 是最多幾位收件人：網站一次領一位、寄完再領，還沒輪到的才不會被記成試過，下次才輪得到
create function iv.role_mail(p_tenant uuid, p_actor uuid, p_limit integer) returns table (notice_id uuid, account_id uuid, mail_to text, company text, at timestamptz, actor_name text, actor_email text, name text, email text, job_title text, was text, now text)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare v_now timestamptz; v_to text[];
begin
  -- 挑到的人可能剛被另一邊領走，這時領到 0 件：再挑一次，不然網站與排程會以為全部寄完了
  for i in 1..5 loop
  -- 先鎖住收件人，再用新的一句重新看：兩邊同時領，才不會各寄一封給同一位。別人正在領的這次先跳過
  select array_agg(m.tenant_id || ':' || m.account_id) into v_to from (select m.tenant_id, m.account_id from iv.memberships m join iv.tenants t on t.id = m.tenant_id where m.active and t.status = 'active' and (p_tenant is null or m.tenant_id = p_tenant)
    and exists (select 1 from iv.role_notice_people p join iv.role_notices n on n.id = p.notice_id where p.tenant_id = m.tenant_id and p.account_id = m.account_id and p.mailed_at is null and p.seen_at is null
      and n.at > clock_timestamp() - interval '3 days' and (p_actor is null or n.actor = p_actor))
    and not exists (select 1 from iv.role_notice_people o where o.tenant_id = m.tenant_id and o.account_id = m.account_id and o.mail_tried_at is not null
      and (o.mailed_at > clock_timestamp() - interval '1 hour' or (o.mailed_at is null and o.mail_tried_at > clock_timestamp() - interval '5 minutes')))
    order by (select max(o.mail_tried_at) from iv.role_notice_people o where o.tenant_id = m.tenant_id and o.account_id = m.account_id and o.mailed_at is null) nulls first, m.tenant_id, m.account_id limit least(p_limit, 200) for no key update of m skip locked) m;
  exit when v_to is null;
  v_now := clock_timestamp();
  return query with took as (update iv.role_notice_people p set mail_tried_at = v_now from iv.role_notices n
      where n.id = p.notice_id and p.tenant_id || ':' || p.account_id = any (v_to) and (p_tenant is null or p.tenant_id = p_tenant)
        and p.mailed_at is null and p.seen_at is null and n.at > v_now - interval '3 days'
        and not exists (select 1 from iv.role_notice_people o where o.tenant_id = p.tenant_id and o.account_id = p.account_id and o.mail_tried_at is not null
          and (o.mailed_at > v_now - interval '1 hour' or (o.mailed_at is null and o.mail_tried_at > v_now - interval '5 minutes')))
      returning p.notice_id, p.account_id, p.tenant_id)
    select k.notice_id, k.account_id, m.email, t.name, n.at, a.name, a.email, w.name, w.email, j.title, n.was, n.now from took k join iv.role_notices n on n.id = k.notice_id join iv.tenants t on t.id = k.tenant_id
      join iv.memberships m on m.tenant_id = k.tenant_id and m.account_id = k.account_id
      join iv.memberships a on a.tenant_id = k.tenant_id and a.account_id = n.actor join iv.memberships w on w.tenant_id = k.tenant_id and w.account_id = n.account_id
      left join iv.jobs j on j.id = n.job_id order by m.email, n.at, n.id;
  exit when found;
  end loop;
end $$;
-- 網站只領得到自己公司、自己剛通知到的那幾位；全部公司的只給每天的排程（iv_job）
create function iv.role_mail_mine(p_limit integer default 200) returns table (notice_id uuid, account_id uuid, mail_to text, company text, at timestamptz, actor_name text, actor_email text, name text, email text, job_title text, was text, now text) language sql volatile security definer set search_path = pg_catalog, pg_temp as $$ select * from iv.role_mail(iv.tenant(), iv.me(), p_limit) where iv.member() $$;
create function iv.role_mail_all(p_limit integer default 200) returns table (notice_id uuid, account_id uuid, mail_to text, company text, at timestamptz, actor_name text, actor_email text, name text, email text, job_title text, was text, now text) language sql volatile security definer set search_path = pg_catalog, pg_temp as $$ select * from iv.role_mail(null, null, p_limit) $$;
-- 寄成功了。只認領出去過、還沒記的；網站只能記自己公司的，排程沒有公司，看它是不是 iv_job
create function iv.role_mail_sent(p_notices uuid[], p_account uuid) returns void language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update iv.role_notice_people set mailed_at = clock_timestamp() where notice_id = any (p_notices) and account_id = p_account and mail_tried_at is not null and mailed_at is null
    and (tenant_id = iv.tenant() or (iv.tenant() is null and pg_has_role(session_user, 'iv_job', 'member'))) $$;

-- 刪除公司：和 0015 的一樣，多刪這兩張表
create or replace function iv.leave_purge(p_tenant uuid, p_limit integer) returns boolean language plpgsql set search_path = pg_catalog, pg_temp set plan_cache_mode = force_custom_plan as $$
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
  foreach t in array array['leave_exports', 'recorders', 'devices', 'ai_usage', 'closings', 'quota_ledger', 'skills', 'standards', 'notices', 'past_leads', 'job_members', 'role_notice_people', 'role_notices', 'jobs'] loop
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

revoke all on function iv.note_role(), iv.role_visible(iv.role_notices), iv.my_role_notices(), iv.see_role_notices(uuid[]), iv.role_told(), iv.role_mail(uuid, uuid, integer), iv.role_mail_mine(integer), iv.role_mail_all(integer), iv.role_mail_sent(uuid[], uuid) from public;
grant execute on function iv.my_role_notices(), iv.see_role_notices(uuid[]), iv.role_told(), iv.role_mail_mine(integer), iv.role_mail_sent(uuid[], uuid) to iv_app;
grant execute on function iv.role_mail_all(integer), iv.role_mail_sent(uuid[], uuid) to iv_job;
reset role;
