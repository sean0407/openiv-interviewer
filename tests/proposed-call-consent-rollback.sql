-- 回復 call_consent：不再收、不再查線上會議的同意。先把網站的 OPENSAID_CALL 關掉、網頁退回舊版，再執行這個檔，
-- 不然線上會議會變成只看逐字稿同意。已經有的同意、撤回與句子是紀錄，全部留著，所以 wording、way 兩欄不拿掉，再套用一次就接得上。
set local role iv_owner;
-- 照網站的上鎖順序先鎖好，不和正在開始、撤回的人互相等死。等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';
lock table iv.candidates, iv.interviews, iv.lines, iv.consents in access exclusive mode;
drop trigger if exists note_call on iv.consents;
drop function if exists iv.note_call();
drop function if exists iv.invite_call(text);
drop function if exists iv.invite_call_consent(text, boolean, uuid, integer);
create or replace function iv.consented(p_candidate uuid, p_item text) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select c.granted and iv.on_last_notice(p_candidate, c.notice_id) from iv.consents c where c.candidate_id = p_candidate and c.item = p_item order by c.seq desc limit 1), false)
    and (p_item = 'keep' or exists (select 1 from iv.candidates where id = p_candidate and status = 'active')) $$;
drop function if exists iv.call_wording();
create or replace function iv.withdraw_for(p_candidate uuid, p_item text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  if p_item is null or p_item not in ('transcript', 'ai_score', 'keep') then raise exception 'bad_item'; end if;
  perform 1 from iv.candidates where id = p_candidate for no key update;
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select c.tenant_id, c.id, p_item, false, n.id from iv.candidates c join iv.notices n on n.id = iv.last_notice(c.id) where c.id = p_candidate;
  if not found then raise exception 'not_found'; end if;
end $$;
create or replace function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if p_mode is null or p_mode not in ('room', 'call', 'manual') then raise exception 'bad_mode'; end if;
  if not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  select * into i from iv.interviews where id = p_id;
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  select * into i from iv.interviews where id = p_id for no key update;
  if not found or not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  if i.status = 'ended' then raise exception 'interview_ended'; end if;
  if i.status = 'live' then
    -- 換方式不能當成重送，不然可以先開再改成不扣場
    if i.mode <> p_mode then
      if 'manual' in (i.mode, p_mode) then raise exception 'already_started'; end if;
      if v_status <> 'active' then raise exception 'candidate_closed'; end if;
      if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
      update iv.interviews set mode = p_mode where id = p_id;
    end if;
    return i.started_at;
  end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;
create or replace function iv.check_line() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if iv.from_site() and not iv.assigned_interview(new.interview_id) then raise exception 'forbidden'; end if;
  select * into i from iv.interviews where id = new.interview_id and tenant_id = new.tenant_id;
  if not found then raise exception 'not_found'; end if;
  if not exists (select 1 from iv.quota_ledger where interview_id = i.id and tenant_id = i.tenant_id) then
    perform 1 from iv.tenants where id = i.tenant_id for no key update;
  end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  -- 同一場一次只讓一個人寫：重送的同一批不會互相等死
  select * into i from iv.interviews where id = i.id for no key update;
  if not found then raise exception 'not_found'; end if;
  if iv.from_site() and not iv.assigned_interview(i.id) then raise exception 'forbidden'; end if;
  -- 重送已存過的：略過，不管現在還能不能寫。要在查完權限之後，不然沒權限的人能問出有沒有這一句
  if iv.from_site() and exists (select 1 from iv.lines where interview_id = i.id and client_id = new.client_id) then return null; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if i.mode = 'manual' or (i.status <> 'live' and iv.from_site()) then raise exception 'not_live'; end if;
  if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
  return new;
end $$;
create or replace function iv.set_speaker(p_interview uuid, p_client uuid, p_speaker text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_candidate uuid; v_status text;
begin
  if not iv.assigned_interview(p_interview) then raise exception 'forbidden'; end if;
  if p_speaker is null or p_speaker not in ('candidate', 'interviewer', 'unknown') then raise exception 'bad_speaker'; end if;
  select candidate_id into v_candidate from iv.interviews where id = p_interview;
  -- 不用 share：同一個交易改好幾句時，兩個人順序不同就會互相等死
  select status into v_status from iv.candidates where id = v_candidate for no key update;
  perform 1 from iv.lines where interview_id = p_interview and client_id = p_client for no key update;
  if not iv.assigned_interview(p_interview) then raise exception 'forbidden'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if not iv.consented(v_candidate, 'transcript') then raise exception 'no_consent'; end if;
  update iv.lines set speaker = p_speaker, edited_by = iv.me() where interview_id = p_interview and client_id = p_client;
  if not found then raise exception 'not_found'; end if;
end $$;
revoke insert (way) on iv.lines from iv_app;
-- not valid：留著的 call 不用改，之後不能再新增
alter table iv.consents drop constraint if exists consents_item_check;
alter table iv.consents add constraint consents_item_check check (item in ('transcript', 'ai_score', 'keep')) not valid;
reset role;
