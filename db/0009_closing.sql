-- 結案、匯出、刪除、每天的停用。回復在 db/rollback/0009_closing.sql。約定見 CONTRACT.md「結案、匯出、刪除」。
--  * 狀態只能往前走：active → closed → disabled，任何一步之後都可以刪除（active 要先結案）。網站不能再直接改狀態、刪應徵者、寫 closings。
--  * 上鎖順序照舊：應徵者 → 面試 → closings；一次處理好幾位時照 id 排，兩批同時來也不會互相等死。
--  * 每天的停用走新的身分 iv_job：只能執行 iv.closing_run，沒有任何一張表的權限。
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'iv_job') then create role iv_job nologin; end if;
end $$;
set local role iv_owner;

-- 先照網站的上鎖順序（應徵者 → 面試 → 面試的內容 → 同意 → closings → 稽核）把會改到的表鎖好，再開始改。
-- 不先鎖的話，會先拿到 closings 再等應徵者，和正在結案的人互相等死。真的卡住時整份取消，可以直接重跑。
-- 等不到 5 秒就整份取消，不讓後面的人跟著排隊；請挑沒人用時套用
set local lock_timeout = '5s';
lock table iv.candidates, iv.interviews, iv.lines, iv.scores, iv.ai_scores, iv.resumes, iv.consents, iv.closings, iv.audit in access exclusive mode;

alter table iv.closings add column disabled_at timestamptz;

-- ---- 30 天怎麼算：台灣日期，結案當天不算，第 30 天整天都還能處理，隔天才到期（民法 120、121 條的算法） ----
create function iv.closing_last_day(p_closed timestamptz) returns date language sql immutable set search_path = pg_catalog, pg_temp as $$
  select (p_closed at time zone 'Asia/Taipei')::date + 30 $$;
create function iv.closing_due(p_closed timestamptz, p_at timestamptz) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select (p_at at time zone 'Asia/Taipei')::date > iv.closing_last_day(p_closed) $$;

-- ---- keep_at 是目前算數的留用同意的時間，撤回就清掉；只由資料庫寫 ----
create function iv.keep_time(p_candidate uuid) returns timestamptz language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.at from iv.consents c where c.candidate_id = p_candidate and c.item = 'keep' and iv.consented(p_candidate, 'keep') order by c.seq desc limit 1 $$;
create function iv.note_keep() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update iv.closings set keep_at = iv.keep_time(new.candidate_id) where candidate_id = new.candidate_id;
  return null;
end $$;
create trigger note_keep after insert on iv.consents for each row when (new.item = 'keep') execute function iv.note_keep();

-- ---- 停用：過了最後一天，本人的留用同意又不算數，隔天 0:00（台灣）起就算停用，不等排程；排程只補記狀態與時間 ----
create function iv.stopped_at(p_candidate uuid, p_at timestamptz) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.candidates c left join iv.closings k on k.candidate_id = c.id
    where c.id = p_candidate and (c.status = 'disabled' or (c.status = 'closed' and iv.closing_due(k.closed_at, p_at) and iv.keep_time(c.id) is null))) $$;
-- 給負責人的畫面用；不是負責人一律 false，問不出別人的狀態
create function iv.stopped(p_candidate uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select iv.leads_candidate(p_candidate) and iv.stopped_at(p_candidate, now()) $$;

-- ---- 最後一次匯出：結案前還沒有 closings，只有稽核記得 ----
create index audit_exports on iv.audit (target) where action in ('candidates.export_copy', 'candidates.export_company');
create function iv.last_export(p_candidate uuid) returns timestamptz language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select max(at) from iv.audit where target = p_candidate::text and action in ('candidates.export_copy', 'candidates.export_company') $$;

-- ---- 結案：p_live 是畫面上看到、會一起結束的面試；鎖住之後多了別場就丟 changed，不會默默結束別人剛開始的面試 ----
create function iv.close_candidates(p_candidates uuid[], p_live uuid[]) returns integer language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_id uuid; v_status text; v_count integer := 0;
begin
  if coalesce(cardinality(p_candidates), 0) = 0 then raise exception 'refused'; end if;
  if cardinality(p_candidates) > 200 then raise exception 'too_many_closed'; end if;
  for v_id in select distinct x from unnest(p_candidates) x order by x loop
    if not iv.leads_candidate(v_id) then raise exception 'not_found'; end if;
    select status into v_status from iv.candidates where id = v_id for no key update;
    if not found or not iv.leads_candidate(v_id) then raise exception 'not_found'; end if;
    -- 重送或別人先結案了：不重算 30 天
    if v_status <> 'active' then continue; end if;
    if exists (select 1 from iv.interviews where candidate_id = v_id and status = 'live' and id <> all (coalesce(array_remove(p_live, null), '{}'))) then raise exception 'changed'; end if;
    -- 結束時間由 stamp_end 給。一句都沒有的不會扣場，佔用的那一場放回來
    update iv.interviews set status = 'ended' where candidate_id = v_id and status <> 'ended';
    update iv.candidates set status = 'closed' where id = v_id;
    insert into iv.closings (tenant_id, job_id, candidate_id, closed_at, keep_at, exported_at)
      select tenant_id, job_id, id, clock_timestamp(), iv.keep_time(id), iv.last_export(id) from iv.candidates where id = v_id
      on conflict (candidate_id) do update set closed_at = excluded.closed_at, keep_at = excluded.keep_at, exported_at = greatest(closings.exported_at, excluded.exported_at), reminded_at = null, disabled_at = null;
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;

-- ---- 匯出：先叫這個，再在同一個交易裡讀。鎖住應徵者，逐字稿、分數、AI 分數、決定、結案與刪除都要等；草稿交分與回覆要求不鎖應徵者，讀的人要用一次查詢讀完；稽核只記誰、何時、哪一種 ----
create function iv.note_export(p_candidate uuid, p_kind text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_at timestamptz;
begin
  if p_kind is null or p_kind not in ('copy', 'company') then raise exception 'refused'; end if;
  if not iv.leads_candidate(p_candidate) then raise exception 'not_found'; end if;
  perform 1 from iv.candidates where id = p_candidate for no key update;
  if not found or not iv.leads_candidate(p_candidate) then raise exception 'not_found'; end if;
  v_at := clock_timestamp();
  -- 停用後公司不能再利用；應徵者本人還是可以要一份副本
  if p_kind = 'company' and iv.stopped_at(p_candidate, v_at) then raise exception 'candidate_disabled'; end if;
  insert into iv.audit (tenant_id, actor, action, target, at) values (iv.tenant(), iv.me(), 'candidates.export_' || p_kind, p_candidate::text, v_at);
  update iv.closings set exported_at = v_at where candidate_id = p_candidate;
  return v_at;
end $$;

-- ---- 刪除：先結案，而且要打對姓名。其他表靠外鍵一起刪，closings 清空應徵者並記下時間（stamp_deleted） ----
create function iv.delete_candidate(p_candidate uuid, p_name text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare c iv.candidates;
begin
  if not iv.leads_candidate(p_candidate) then raise exception 'not_found'; end if;
  select * into c from iv.candidates where id = p_candidate for update;
  if not found or not iv.leads_candidate(p_candidate) then raise exception 'not_found'; end if;
  if c.status = 'active' then raise exception 'close_first'; end if;
  if btrim(p_name) is distinct from btrim(c.name) then raise exception 'bad_confirm'; end if;
  delete from iv.candidates where id = p_candidate;
end $$;

-- ---- 結案後不能再排面試。先鎖應徵者，才不會和結案擦身而過，在已結案的人身上留下一場 ----
create or replace function iv.check_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  if tg_op = 'INSERT' then
    perform 1 from iv.candidates where id = new.candidate_id and tenant_id = new.tenant_id for share;
    if exists (select 1 from iv.candidates where id = new.candidate_id and tenant_id = new.tenant_id and status <> 'active') then raise exception 'candidate_closed'; end if;
  end if;
  if not exists (select 1 from iv.candidates c join iv.standards s on s.tenant_id = c.tenant_id and s.job_id = c.job_id
      where c.tenant_id = new.tenant_id and c.id = new.candidate_id and s.id = new.standard_id and s.status = 'final') then raise exception 'bad_standard'; end if;
  return new;
end $$;

-- 刪掉的面試，id 一律不能再用：帳本只有扣過場的，手動與沒扣場的要看稽核
create index audit_deleted_interviews on iv.audit (target) where action = 'interviews.delete';
create or replace function iv.check_new_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from iv.quota_ledger where interview_id = new.id)
    or exists (select 1 from iv.audit where action = 'interviews.delete' and target = new.id::text) then raise exception 'interview_used'; end if;
  return null;
end $$;

-- ---- 每天跑一次；一次最多 p_limit 位，more 是 true 就再叫一次。重跑不會重複停用、重複提醒或改掉時間 ----
create function iv.closing_run(p_limit integer default 200) returns table (disabled integer, reminded integer, more boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_now timestamptz := clock_timestamp(); v_ids uuid[]; v_id uuid;
begin
  if p_limit is null or p_limit not between 1 and 1000 then raise exception 'refused'; end if;
  disabled := 0;
  select array_agg(x.id) into v_ids from (select c.id from iv.closings k join iv.candidates c on c.id = k.candidate_id
    where c.status = 'closed' and iv.closing_due(k.closed_at, v_now) and iv.keep_time(c.id) is null order by k.closed_at, c.id limit p_limit) x;
  for v_id in select x from unnest(v_ids) x order by x loop
    perform 1 from iv.candidates where id = v_id for no key update;
    -- 等鎖的時候可能被刪掉或改了同意，鎖住之後再查一次
    if exists (select 1 from iv.closings k join iv.candidates c on c.id = k.candidate_id
        where c.id = v_id and c.status = 'closed' and iv.closing_due(k.closed_at, v_now) and iv.keep_time(c.id) is null) then
      update iv.candidates set status = 'disabled' where id = v_id;
      update iv.closings set disabled_at = clock_timestamp(), reminded_at = coalesce(reminded_at, clock_timestamp()) where candidate_id = v_id;
      disabled := disabled + 1;
    end if;
  end loop;
  -- 最後 7 天提醒一次。放在最後：之後不再鎖別的應徵者
  with soon as (select k.id from iv.closings k join iv.candidates c on c.id = k.candidate_id
      where c.status = 'closed' and k.reminded_at is null and not iv.closing_due(k.closed_at, v_now) and iv.closing_due(k.closed_at, v_now + interval '7 days')
        and iv.keep_time(c.id) is null order by k.id limit p_limit)
  update iv.closings k set reminded_at = clock_timestamp() from soon where k.id = soon.id and k.reminded_at is null;
  get diagnostics reminded = row_count;
  more := coalesce(cardinality(v_ids), 0) = p_limit or reminded = p_limit;
  return next;
end $$;

-- ---- 只有數量：給負責人的提醒，也讓管理員知道哪個職缺沒有人處理 ----
create function iv.closing_counts() returns table (job_id uuid, title text, led boolean, mine boolean, still_open bigint, waiting bigint, disabled bigint, asked bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select j.id, j.title, iv.has_lead(j.id), iv.leads(j.id), count(c.id) filter (where c.status = 'active' and j.status = 'closed'),
    count(c.id) filter (where c.status = 'closed' and iv.keep_time(c.id) is null and not iv.stopped_at(c.id, now())), count(c.id) filter (where c.status <> 'active' and iv.stopped_at(c.id, now())),
    count(c.id) filter (where exists (select 1 from iv.requests r where r.candidate_id = c.id and r.kind = 'delete' and r.handled_by is null))
    from iv.jobs j left join iv.candidates c on c.job_id = j.id
    where j.tenant_id = iv.tenant() and (iv.is_admin() or iv.leads(j.id)) group by j.id $$;

-- ---- 停用之後，面試官看不到內容；負責人還看得到，才能決定刪除 ----
create function iv.assigned_sees(p_candidate uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select iv.assigned(p_candidate) and not iv.stopped_at(p_candidate, now()) $$;
create function iv.assigned_sees_interview(p_interview uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.interviews i where i.id = p_interview and i.tenant_id = iv.tenant() and iv.assigned_sees(i.candidate_id)) $$;
drop policy see on iv.candidates;
create policy see on iv.candidates for select to iv_app using (tenant_id = iv.tenant() and (iv.leads(job_id) or iv.assigned_sees(id)));
drop policy see on iv.resumes;
create policy see on iv.resumes for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned_sees(candidate_id)));
drop policy see on iv.consents;
create policy see on iv.consents for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned_sees(candidate_id)));
drop policy see on iv.interviews;
create policy see on iv.interviews for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned_sees(candidate_id)));
drop policy see on iv.lines;
create policy see on iv.lines for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_interview(interview_id) or iv.assigned_sees_interview(interview_id)));
drop policy see on iv.scores;
create policy see on iv.scores for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_interview(interview_id) or iv.assigned_sees_interview(interview_id)) and (
  (account_id = iv.me() and iv.assigned_interview(interview_id))
  or (not iv.blind(interview_id) and (iv.leads_interview(interview_id) or (submitted_at is not null and iv.assigned_interview(interview_id))))));
drop policy see on iv.ai_scores;
create policy see on iv.ai_scores for select to iv_app
  using (tenant_id = iv.tenant() and not iv.blind(interview_id) and (iv.leads_interview(interview_id) or iv.assigned_sees_interview(interview_id)));

-- ---- 既有資料：已結案、停用卻沒有紀錄的補一筆，30 天從套用這一刻起算 ----
insert into iv.closings (tenant_id, job_id, candidate_id, keep_at, disabled_at, exported_at)
  select tenant_id, job_id, id, iv.keep_time(id), case status when 'disabled' then now() end, iv.last_export(id) from iv.candidates where status <> 'active'
  on conflict (candidate_id) do update set keep_at = excluded.keep_at, disabled_at = excluded.disabled_at, exported_at = greatest(closings.exported_at, excluded.exported_at);

-- ---- 權限：只留函式這一條路 ----
drop policy remove on iv.candidates;
drop policy make on iv.closings;
drop policy change on iv.closings;
revoke delete, update (status) on iv.candidates from iv_app;
revoke insert (tenant_id, job_id, candidate_id), update (reminded_at, keep_at, exported_at, deleted_at) on iv.closings from iv_app;
revoke all on function iv.closing_last_day(timestamptz), iv.closing_due(timestamptz, timestamptz), iv.keep_time(uuid), iv.note_keep(), iv.stopped_at(uuid, timestamptz), iv.stopped(uuid), iv.last_export(uuid), iv.close_candidates(uuid[], uuid[]), iv.note_export(uuid, text),
  iv.delete_candidate(uuid, text), iv.closing_run(integer), iv.closing_counts(), iv.assigned_sees(uuid), iv.assigned_sees_interview(uuid) from public;
grant execute on function iv.closing_last_day(timestamptz), iv.closing_due(timestamptz, timestamptz), iv.stopped(uuid), iv.close_candidates(uuid[], uuid[]), iv.note_export(uuid, text),
  iv.delete_candidate(uuid, text), iv.closing_counts(), iv.assigned_sees(uuid), iv.assigned_sees_interview(uuid) to iv_app;
grant usage on schema iv to iv_job;
grant execute on function iv.closing_run(integer) to iv_job;
reset role;
