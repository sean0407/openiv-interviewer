-- 回復 db/0009_closing.sql，在單一交易裡執行。不會自動套用。
-- 先換回沒有結案功能的網站版本，並停掉每天的排程。已經結案、停用、刪除的不會變回來；停用的時間會不見，網站又可以直接改狀態。
-- 注意：回復後，面試官又看得到「已停用」的人的履歷、逐字稿與分數。有已停用的人時，先由負責人刪除，或確認可以接受再執行。
-- 最後把 public.migrations 裡 0009_closing.sql 那一列拿掉。iv_job 這個身分會留著，已經沒有任何權限；確定不再用、也沒有別的資料庫用到時，再自己執行 drop role iv_job（登入帳號會直接失去這個身分）。
set local role iv_owner;
-- 先照網站的上鎖順序（應徵者 → 面試 → 面試的內容 → 同意 → closings → 稽核）把會改到的表鎖好，再開始改（和 0009 一樣）。
-- 不先鎖的話，會先拿到 closings 再等應徵者，和正在結案的人互相等死。真的卡住時整份取消，可以直接重跑。
-- 等不到 5 秒就整份取消，不讓後面的人跟著排隊；請挑沒人用時套用
set local lock_timeout = '5s';
lock table iv.candidates, iv.interviews, iv.lines, iv.scores, iv.ai_scores, iv.resumes, iv.consents, iv.closings, iv.audit in access exclusive mode;
drop policy see on iv.candidates;
create policy see on iv.candidates for select to iv_app using (tenant_id = iv.tenant() and (iv.leads(job_id) or iv.assigned(id)));
create policy remove on iv.candidates for delete to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
drop policy see on iv.resumes;
create policy see on iv.resumes for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)));
drop policy see on iv.consents;
create policy see on iv.consents for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)));
drop policy see on iv.interviews;
create policy see on iv.interviews for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)));
drop policy see on iv.lines;
create policy see on iv.lines for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_interview(interview_id) or iv.assigned_interview(interview_id)));
drop policy see on iv.scores;
create policy see on iv.scores for select to iv_app using (tenant_id = iv.tenant() and (
  (account_id = iv.me() and iv.assigned_interview(interview_id))
  or (not iv.blind(interview_id) and (iv.leads_interview(interview_id) or (submitted_at is not null and iv.assigned_interview(interview_id))))));
drop policy see on iv.ai_scores;
create policy see on iv.ai_scores for select to iv_app
  using (tenant_id = iv.tenant() and not iv.blind(interview_id) and (iv.leads_interview(interview_id) or iv.assigned_interview(interview_id)));
create policy make on iv.closings for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads(job_id));
create policy change on iv.closings for update to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
grant delete, update (status) on iv.candidates to iv_app;
grant insert (tenant_id, job_id, candidate_id), update (reminded_at, keep_at, exported_at, deleted_at) on iv.closings to iv_app;

create or replace function iv.check_new_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from iv.quota_ledger where interview_id = new.id) then raise exception 'interview_used'; end if;
  return null;
end $$;
create or replace function iv.check_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  if not exists (select 1 from iv.candidates c join iv.standards s on s.tenant_id = c.tenant_id and s.job_id = c.job_id
      where c.tenant_id = new.tenant_id and c.id = new.candidate_id and s.id = new.standard_id and s.status = 'final') then raise exception 'bad_standard'; end if;
  return new;
end $$;
drop index iv.audit_deleted_interviews, iv.audit_exports;
drop trigger note_keep on iv.consents;
drop function iv.note_keep(), iv.close_candidates(uuid[], uuid[]), iv.note_export(uuid, text), iv.delete_candidate(uuid, text), iv.closing_run(integer), iv.closing_counts(),
  iv.stopped(uuid), iv.last_export(uuid), iv.assigned_sees_interview(uuid), iv.assigned_sees(uuid), iv.stopped_at(uuid, timestamptz),
  iv.keep_time(uuid), iv.closing_due(timestamptz, timestamptz), iv.closing_last_day(timestamptz);
alter table iv.closings drop column disabled_at;
revoke usage on schema iv from iv_job;
reset role;
