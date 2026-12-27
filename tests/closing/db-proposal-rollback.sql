-- 回復 db-proposal.sql（之後是 db/rollback/0009_closing.sql），在單一交易裡執行。不會自動套用。
-- 先換回沒有結案功能的網站版本，並停掉每天的排程。已經結案、停用、刪除的不會變回來；只少了停用的時間，網站又可以直接改狀態。
-- 最後把 public.migrations 裡 0009_closing.sql 那一列拿掉。iv_job 這個身分還有登入帳號掛著時會刪不掉，先移除那個帳號。
set local role iv_owner;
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
drop index iv.audit_deleted_interviews;
drop trigger note_keep on iv.consents;
drop function iv.note_keep(), iv.close_candidates(uuid[], uuid[]), iv.note_export(uuid, text), iv.delete_candidate(uuid, text), iv.closing_run(integer), iv.closing_counts(),
  iv.keep_time(uuid), iv.closing_due(timestamptz, timestamptz), iv.closing_last_day(timestamptz), iv.assigned_sees_interview(uuid), iv.assigned_sees(uuid);
alter table iv.closings drop column disabled_at;
revoke usage on schema iv from iv_job;
reset role;
drop role iv_job;
