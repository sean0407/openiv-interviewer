-- 回復 call_consent：不再收線上會議的同意，開始線上會議只看逐字稿同意。先把網站的 OPENSAID_CALL 關掉、網頁退回舊版，再執行這個檔。
-- 前提：0014_call 已經套用而且還在（start_interview 退回它的版本）。0014 也要回復的話，先執行這個檔，再執行 0014 的。
-- check_line、set_speaker 和它們要用的 consented、call_wording 不退：電腦裡沒送出的線上句子會晚到，舊網頁也一樣，沒有同意就不能收、不能改。
-- 已經有的同意、撤回與句子是紀錄，全部留著，所以 consents_item_check 與 wording、way 兩欄也不動，再套用一次就接得上。
set local role iv_owner;
-- 照網站的上鎖順序先鎖好，不和正在開始、撤回的人互相等死。等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';
lock table iv.candidates, iv.interviews, iv.lines, iv.consents in access exclusive mode;
drop trigger if exists note_call on iv.consents;
drop function if exists iv.note_call();
drop function if exists iv.invite_call(text);
drop function if exists iv.invite_call_consent(text, boolean, uuid, integer);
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
revoke insert (way) on iv.lines from iv_app;
reset role;
