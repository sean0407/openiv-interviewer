-- 回復 call_consent：不再收線上會議的同意，開始線上會議只看逐字稿同意。先把網站的 OPENSAID_CALL 關掉、網頁退回舊版，再執行這個檔。
-- 前提：0014_call 與 0015_leave 已經套用而且還在（start_interview 退回兩個合起來的版本）。它們也要回復的話，先執行這個檔，再執行 0015 的、最後 0014 的。
-- check_line、set_speaker 和它們要用的 consented、call_wording 不退：電腦裡沒送出的線上句子會晚到，舊網頁也一樣，沒有同意就不能收、不能改。
-- 分辨句子是換方式之前還是之後說的（interviews.call_until 與 note_call_until）也一樣留著。
-- 舊網頁沒有「線上面試」這一項，所以撤回逐字稿同意時一併撤回它（withdraw_call）；重新同意逐字稿不會把它帶回來。再套用 0016 就拿掉，兩項又各自撤回。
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
  -- 手動的也要先鎖公司（只是共用）：和要求刪除公司的人分出先後
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; else perform 1 from iv.tenants where id = i.tenant_id for share; end if;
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
  if iv.leaving(i.tenant_id) then raise exception 'company_leaving'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;
create or replace function iv.withdraw_call() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if (select granted from iv.consents where candidate_id = new.candidate_id and item = 'call' order by seq desc limit 1) then
    insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) values (new.tenant_id, new.candidate_id, 'call', false, new.notice_id);
  end if;
  return null;
end $$;
revoke all on function iv.withdraw_call() from public;
drop trigger if exists withdraw_call on iv.consents;
create trigger withdraw_call after insert on iv.consents for each row when (new.item = 'transcript' and not new.granted) execute function iv.withdraw_call();
revoke insert (way) on iv.lines from iv_app;
reset role;
