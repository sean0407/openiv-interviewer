-- 還原用的東西，放在自己的 schema，不屬於 db/ 的編號，也不改 iv 的任何一張表。約定見 tests/ops/RESTORE.md。
-- 由 scripts/restore.ts 用資料庫擁有者的帳號執行，可以重複執行。
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'iv_journal') then create role iv_journal nologin; end if;
end $$;
create schema if not exists iv_restore authorization iv_owner;
set local role iv_owner;

-- 這個資料庫被關起來、補做、開放的經過。detail 只有代碼、時間與筆數
create table if not exists iv_restore.log (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  who text not null default session_user,
  action text not null,
  reason text check (length(reason) <= 300),
  detail jsonb not null default '{}'
);
-- decide：開始壞之後的某幾項要做或不做，一定有理由。改主意就再加一筆，最後一筆算數
alter table iv_restore.log drop constraint if exists log_action_check;
alter table iv_restore.log add constraint log_action_check check (action in ('stop', 'close', 'decide', 'redo', 'open') and (action <> 'decide' or reason is not null));

create or replace function iv_restore.utc(p timestamptz) returns text language sql stable set search_path = pg_catalog, pg_temp as $$
  select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;

-- 現在算數的、收緊的決定。只有種類、編號、時間，沒有姓名、Email 或任何內容。每次都重新算，所以晚提交的交易下一次一定看得到
create or replace function iv_restore.facts() returns table (kind text, id text, at text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select f.kind, f.id, iv_restore.utc(coalesce(f.at, now())) from (
    select 'deleted' as kind, split_part(target, ':', 1) as id, min(at) as at from iv.audit where action = 'candidates.delete' group by 2
    union all select 'closed', k.candidate_id::text, k.closed_at from iv.closings k join iv.candidates c on c.id = k.candidate_id where c.status <> 'active'
    union all select 'disabled', c.id::text, k.disabled_at from iv.candidates c left join iv.closings k on k.candidate_id = c.id where c.status = 'disabled'
    -- 最後一筆不是同意，或同意的是舊版告知（之後發過新版的連結）：都不算數，還原後不能又變成算數
    union all select 'withdrawn', c.candidate_id || ':' || c.item, c.at from (select distinct on (candidate_id, item) * from iv.consents order by candidate_id, item, seq desc) c
      where not (c.granted and iv.on_last_notice(c.candidate_id, c.notice_id))
    union all select 'invite', i.id::text, i.revoked_at from iv.invites i where i.revoked_at is not null
    union all select 'request', r.id || ':' || r.candidate_id || ':' || r.kind, r.created_at from iv.requests r
    union all select 'ended', i.id::text, i.ended_at from iv.interviews i where i.status = 'ended'
    union all select 'job_closed', j.id::text, j.updated_at from iv.jobs j where j.status = 'closed'
    union all select 'company', t.id::text, null from iv.tenants t where t.status = 'suspended'
    union all select 'member_ops', m.tenant_id || ':' || m.account_id, m.updated_at from iv.memberships m where m.ops_was_active is not null
    union all select 'member', m.tenant_id || ':' || m.account_id, m.updated_at from iv.memberships m where not m.active and m.ops_was_active is not true
    union all select x.kind, m.tenant_id || ':' || m.account_id, m.updated_at from iv.memberships m cross join (values ('not_admin', 'is_admin'), ('not_hire', 'can_hire')) x (kind, col)
      where not (case x.col when 'is_admin' then m.is_admin else m.can_hire end)
        and exists (select 1 from iv.audit a where a.tenant_id = m.tenant_id and a.action = 'memberships.update' and a.target = m.account_id::text and a.detail -> 'changed' ? x.col)
    union all select 'job', a.target, max(a.at) from iv.audit a where a.action = 'job_members.delete' and not exists (select 1 from iv.job_members m where m.job_id || ':' || m.account_id = a.target) group by a.target
    union all select 'not_lead', m.job_id || ':' || m.account_id, null from iv.job_members m join iv.past_leads p on p.job_id = m.job_id and p.account_id = m.account_id where not m.lead
    -- 刪掉整個人時一起沒了的指派不算：那是刪除的一部分
    union all select 'assignment', a.target, max(a.at) from iv.audit a where a.action = 'assignments.delete' and not exists (select 1 from iv.assignments m where m.candidate_id || ':' || m.account_id = a.target) and not exists (select 1 from iv.audit d where d.action = 'candidates.delete' and d.at = a.at and split_part(d.target, ':', 1) = split_part(a.target, ':', 1)) group by a.target
    union all select o.status, o.trade_no, case o.status when 'refunded' then o.refunded_at else o.refund_at end from iv.pay_orders o where o.status in ('refunding', 'refunded')
  ) f $$;

-- 讀到哪裡。closed：這是還原出來、還沒開放的。出事時停掉的舊資料庫（stop）不算，它還要再記最後一次
-- redone：這個資料庫補做過、也開放了的話，是什麼時候補做的
drop function if exists iv_restore.mark();
create function iv_restore.mark() returns table (audit text, audit_at text, now text, closed boolean, redone text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(a.id, 0)::text, coalesce(iv_restore.utc(a.at), ''), iv_restore.utc(now()), not has_schema_privilege('iv_app', 'iv', 'usage') and (select l.action from iv_restore.log l order by l.id desc limit 1) is distinct from 'stop',
      (select iv_restore.utc(l.at) from iv_restore.log l where l.action = 'redo' and exists (select 1 from iv_restore.log o where o.action = 'open' and o.id > l.id) order by l.id desc limit 1)
    from (select 1) one left join lateral (select id, at from iv.audit order by id desc limit 1) a on true $$;
-- 這些「編號與時間」裡，有沒有一個真的在稽核裡：還原過的資料庫，同一個編號的時間不會一樣
create or replace function iv_restore.known(p_marks jsonb) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from jsonb_to_recordset(p_marks) m (audit bigint, audit_at text) join iv.audit a on a.id = m.audit where iv_restore.utc(a.at) = m.audit_at) $$;

revoke all on all functions in schema iv_restore from public;
grant usage on schema iv_restore to iv_journal;
grant execute on function iv_restore.facts(), iv_restore.mark(), iv_restore.known(jsonb) to iv_journal;
reset role;
