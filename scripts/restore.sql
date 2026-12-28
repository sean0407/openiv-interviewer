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
  reason text,
  detail jsonb not null default '{}'
);
-- 理由只收固定代碼，沒有自由文字：這裡的紀錄不會跟著公司一起刪。要改清單，scripts/restore.ts 的 REASON 一起改
alter table iv_restore.log drop constraint if exists log_reason_check;
alter table iv_restore.log add constraint log_reason_check check (reason in ('verified', 'our_error', 'customer_request', 'security', 'legal', 'later', 'other'));
-- decide：開始壞之後的某幾項要做或不做，一定有理由。改主意就再加一筆，最後一筆算數
alter table iv_restore.log drop constraint if exists log_action_check;
alter table iv_restore.log add constraint log_action_check check (action in ('stop', 'close', 'decide', 'redo', 'open') and (action <> 'decide' or reason is not null));

create or replace function iv_restore.utc(p timestamptz) returns text language sql stable set search_path = pg_catalog, pg_temp as $$
  select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') $$;

-- 現在算數的、收緊的決定。只有種類、編號、時間，沒有姓名、Email 或任何內容。每次都重新算，所以晚提交的交易下一次一定看得到
-- 時間寫成編號的一部分：1970 年起的微秒
create or replace function iv_restore.tick(p timestamptz) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$
  select (extract(epoch from p) * 1000000)::bigint::text $$;
create or replace function iv_restore.facts() returns table (kind text, id text, at text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select f.kind, f.id, iv_restore.utc(coalesce(f.at, now())) from (
    select 'deleted' as kind, split_part(target, ':', 1) as id, min(at) as at from iv.audit where action = 'candidates.delete' group by 2
    union all select 'closed', k.candidate_id::text, k.closed_at from iv.closings k join iv.candidates c on c.id = k.candidate_id where c.status <> 'active'
    union all select 'disabled', c.id::text, k.disabled_at from iv.candidates c left join iv.closings k on k.candidate_id = c.id where c.status = 'disabled'
    -- 最後一筆不是同意，或同意的是舊版告知（之後發過新版的連結）、舊版線上說明（iv.call_wording 改過）：都不算數，還原後不能又變成算數。規則和 iv.consented 一樣，只是不看結案了沒
    union all select 'withdrawn', c.candidate_id || ':' || c.item, c.at from (select distinct on (candidate_id, item) * from iv.consents order by candidate_id, item, seq desc) c
      where not (c.granted and iv.on_last_notice(c.candidate_id, c.notice_id) and (c.item <> 'call' or c.wording = iv.call_wording()))
    union all select 'invite', i.id::text, i.revoked_at from iv.invites i where i.revoked_at is not null
    union all select 'request', r.id || ':' || r.candidate_id || ':' || r.kind, r.created_at from iv.requests r
    union all select 'ended', i.id::text, i.ended_at from iv.interviews i where i.status = 'ended'
    union all select 'job_closed', j.id::text, j.updated_at from iv.jobs j where j.status = 'closed'
    union all select 'company', t.id::text, null from iv.tenants t where t.status = 'suspended'
    union all select 'member_ops', m.tenant_id || ':' || m.account_id, m.updated_at from iv.memberships m where m.ops_was_active is not null
    union all select 'member', m.tenant_id || ':' || m.account_id, m.updated_at from iv.memberships m where not m.active and m.ops_was_active is not true
    -- 帳號、那一次解除的時間：同一個人解除第二次是另一筆，才不會被當成已經記過
    union all select 'unbound', a.id || ':' || iv_restore.tick(a.unbound_at), a.unbound_at from iv.accounts a where a.unbound_at is not null
    -- 做完的統編指令：公司、哪一次、哪一種；不寫統編與 Email。還原後重做的算原本那一次，原本的從 iv.tax_redo 帶著走
    union all select 'tax_op', g.target || ':' || g.run || ':' || split_part(g.action, '.', 2), g.at from iv.ops_log g where g.action in ('tax.release', 'tax.set') and g.code = 'done' and not exists (select 1 from iv.tax_redo r where g.run = any (r.done_runs)) union all select 'tax_op', r.company || ':' || r.run || ':' || r.kind, r.at from iv.tax_redo r
    union all select x.kind, m.tenant_id || ':' || m.account_id, m.updated_at from iv.memberships m cross join (values ('not_admin', 'is_admin'), ('not_hire', 'can_hire')) x (kind, col)
      where not (case x.col when 'is_admin' then m.is_admin else m.can_hire end)
        and exists (select 1 from iv.audit a where a.tenant_id = m.tenant_id and a.action = 'memberships.update' and a.target = m.account_id::text and a.detail -> 'changed' ? x.col)
    union all select 'job', a.target, max(a.at) from iv.audit a where a.action = 'job_members.delete' and not exists (select 1 from iv.job_members m where m.job_id || ':' || m.account_id = a.target) group by a.target
    union all select 'not_lead', m.job_id || ':' || m.account_id, null from iv.job_members m join iv.past_leads p on p.job_id = m.job_id and p.account_id = m.account_id where not m.lead
    -- 刪掉整個人時一起沒了的指派不算：那是刪除的一部分
    union all select 'assignment', a.target, max(a.at) from iv.audit a where a.action = 'assignments.delete' and not exists (select 1 from iv.assignments m where m.candidate_id || ':' || m.account_id = a.target) and not exists (select 1 from iv.audit d where d.action = 'candidates.delete' and d.at = a.at and split_part(d.target, ':', 1) = split_part(a.target, ':', 1)) group by a.target
    union all select o.status, o.trade_no, case o.status when 'refunded' then o.refunded_at else o.refund_at end from iv.pay_orders o where o.status in ('refunding', 'refunded') and not o.closings @> '[{"result": "deleted_refunded"}]'
    -- 公司停止使用：公司、哪一次要求、那一次的到期日。已經開始刪的不能回頭，和刪完的一樣算
    union all select case when l.done_at is not null or t.status = 'deleting' then 'leave_deleted' else 'leave_asked' end, l.tenant_id || ':' || l.id || ':' || iv_restore.tick(l.due_at), case when t.status = 'deleting' then null else coalesce(l.done_at, l.asked_at) end
      from iv.leavings l join iv.tenants t on t.id = l.tenant_id where l.canceled_at is null
    union all select 'leave_canceled', l.tenant_id || ':' || l.id || ':' || iv_restore.tick(l.due_at), l.canceled_at from iv.leavings l where l.canceled_at is not null
    -- 公司開始刪之後才收到的錢，和人怎麼處理的：綠界的編號、自己開的發票號碼與時間
    union all select 'gone_paid', o.trade_no || ':' || o.ecpay_no, o.paid_at from iv.pay_orders o where o.gone_open or o.closings @> '[{"result": "deleted_refunded"}]' or o.closings @> '[{"result": "deleted_kept"}]'
    union all select 'gone_refunded', o.trade_no, o.refunded_at from iv.pay_orders o where o.closings @> '[{"result": "deleted_refunded"}]'
    union all select 'gone_kept', o.trade_no || ':' || v.number || ':' || iv_restore.tick(v.issued_at), (select max((c ->> 'at')::timestamptz) from jsonb_array_elements(o.closings) c where c ->> 'result' = 'deleted_kept')
      from iv.pay_orders o join iv.pay_invoices v on v.order_id = o.id where o.closings @> '[{"result": "deleted_kept"}]' and v.number is not null
  ) f $$;

-- 讀到哪裡。closed：這是還原出來、還沒開放的。出事時停掉的舊資料庫（stop）不算，它還要再記最後一次
-- redone：這個資料庫補做過、也開放了的話，是什麼時候補做的
drop function if exists iv_restore.mark();
create function iv_restore.mark() returns table (audit text, audit_at text, now text, closed boolean, redone text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(a.id, 0)::text, coalesce(iv_restore.utc(a.at), ''), iv_restore.utc(now()), not has_schema_privilege('iv_app', 'iv', 'usage') and (select l.action from iv_restore.log l order by l.id desc limit 1) is distinct from 'stop',
      (select iv_restore.utc(l.at) from iv_restore.log l where l.action = 'redo' and exists (select 1 from iv_restore.log o where o.action = 'open' and o.id > l.id) order by l.id desc limit 1)
    from (select 1) one left join lateral (select id, at from iv.audit order by id desc limit 1) a on true $$;
-- 這些「編號與時間」裡，有沒有一個真的在稽核裡：還原過的資料庫，同一個編號的時間不會一樣
-- p_purged：平常接著記的時候用。那一筆可能是刪掉的公司的，跟著刪了：編號空著，而且之後真的刪過公司，也算認得
drop function if exists iv_restore.known(jsonb);
create or replace function iv_restore.known(p_marks jsonb, p_purged boolean default false) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from jsonb_to_recordset(p_marks) m (audit bigint, audit_at text) join iv.audit a on a.id = m.audit where iv_restore.utc(a.at) = m.audit_at)
    or (p_purged and exists (select 1 from jsonb_to_recordset(p_marks) m (audit bigint, audit_at text) join iv.audit p on p.action = 'tenants.purge' and p.id > m.audit and iv_restore.utc(p.at) > m.audit_at where not exists (select 1 from iv.audit a where a.id = m.audit))) $$;

-- 補做：早就刪完的公司再刪一次，回傳真的刪完的。用刪除公司自己的函式，刪完的時間照紀錄的。
-- 一家刪不掉只退回那一家，原因的代碼（只有 SQLSTATE）記在那一次要求上，和每天刪除的排程一樣。在這裡接住錯，不在程式裡：連線那一邊有查詢失敗過，就算接住了，整筆交易還是會取消
create or replace function iv_restore.purge(p_rows jsonb) returns setof text language plpgsql set search_path = pg_catalog, pg_temp as $$
declare w record; v_done boolean; v_n integer;
begin
  for w in select * from jsonb_to_recordset(p_rows) x (id text, a text, b text, at timestamptz) loop
    begin
      update iv.tenants set status = 'deleting' where id::text = w.a and status not in ('deleting', 'deleted');
      if exists (select 1 from iv.tenants where id::text = w.a and status = 'deleting') then
        -- 一次只刪一批（和每天的排程一樣大，約 2 萬列），回 false 是還有剩：接著叫到刪完。每一批都有進度，一萬批還沒完就是壞了，不能一直繞
        v_done := false; v_n := 0;
        while not v_done loop
          v_n := v_n + 1;
          if v_n > 10000 then raise exception 'not finished'; end if;
          v_done := iv.leave_purge(w.a::uuid, 200);
        end loop;
        update iv.leavings set done_at = w.at where id::text = w.b and done_at is not null;
        if not found then raise exception 'not finished'; end if;
        return next w.id;
      end if;
    exception when others then update iv.leavings set failed_at = clock_timestamp(), failed_code = sqlstate where id::text = w.b;
    end;
  end loop;
end $$;

revoke all on all functions in schema iv_restore from public;
grant usage on schema iv_restore to iv_journal;
grant execute on function iv_restore.facts(), iv_restore.mark(), iv_restore.known(jsonb, boolean) to iv_journal;
reset role;
