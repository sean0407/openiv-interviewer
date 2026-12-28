-- 線上會議要另外同意（CONTRACT.md「線上會議」的「同意」）：項目 call，和逐字稿同意分開，舊的逐字稿同意不沿用。
-- 線上會議要 transcript 與 call 都同意；面對面只看 transcript，和以前一樣。
-- 上鎖順序照舊：公司 → 應徵者 → 面試，所以同意、撤回、開始、寫逐字稿都分得出先後。可以重複套用。
set local role iv_owner;
-- 照網站的上鎖順序先鎖好，不和正在開始、撤回的人互相等死。等不到 5 秒就整份取消，可以重跑
set local lock_timeout = '5s';
lock table iv.candidates, iv.interviews, iv.lines, iv.consents in access exclusive mode;

alter table iv.consents drop constraint if exists consents_item_check;
alter table iv.consents add constraint consents_item_check check (item in ('transcript', 'ai_score', 'keep', 'call'));
-- 同意時看的是哪一版線上說明；撤回和別的項目不用寫
alter table iv.consents add column if not exists wording integer;
alter table iv.consents drop constraint if exists consents_wording_check;
alter table iv.consents add constraint consents_wording_check check ((wording is not null) = (item = 'call' and granted));
-- 這一句是怎麼收的。以前存的是空的，不回頭猜
alter table iv.lines add column if not exists way text;
alter table iv.lines drop constraint if exists lines_way_check;
alter table iv.lines add constraint lines_way_check check (way in ('room', 'call'));
grant insert (way) on iv.lines to iv_app;
-- 最後一次從線上會議換成別的方式是什麼時候。舊網頁補送的句子沒說怎麼收的，靠它分出是換之前還是換之後說的
alter table iv.interviews add column if not exists call_until timestamptz;
create or replace function iv.note_call_until() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.call_until := clock_timestamp();
  return new;
end $$;
drop trigger if exists note_call_until on iv.interviews;
create trigger note_call_until before update of mode on iv.interviews for each row when (old.mode = 'call' and new.mode <> 'call') execute function iv.note_call_until();

-- 現在的線上說明是第幾版，和 core/call.ts 的 CALL_NOTICE.version 相同。說明改了就兩邊一起加 1，之前的同意就不算數
create or replace function iv.call_wording() returns integer language sql immutable set search_path = pg_catalog, pg_temp as $$ select 1 $$;
create or replace function iv.consented(p_candidate uuid, p_item text) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select c.granted and iv.on_last_notice(p_candidate, c.notice_id) and (c.item <> 'call' or c.wording = iv.call_wording()) from iv.consents c where c.candidate_id = p_candidate and c.item = p_item order by c.seq desc limit 1), false)
    and (p_item = 'keep' or exists (select 1 from iv.candidates where id = p_candidate and status = 'active')) $$;

-- 三個項目的 invite_consents 不動，舊網頁照常用；這一項另外問。還沒選過的 id 是 null，連結無效是 0 列
create or replace function iv.invite_call(p_token text) returns table (granted boolean, id uuid, current boolean) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(c.granted, false), c.id, c.id is not null and iv.on_last_notice(v.candidate_id, c.notice_id) and (not c.granted or c.wording = iv.call_wording())
    from iv.invite(p_token) v left join lateral (select * from iv.consents x where x.candidate_id = v.candidate_id and x.item = 'call' order by x.seq desc limit 1) c on true $$;
-- 同意要帶看到的那一筆和看到的是第幾版說明，不同就是 changed；撤回都不比對，永遠寫得進去
create or replace function iv.invite_call_consent(p_token text, p_granted boolean, p_seen uuid, p_wording integer) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v iv.invites := iv.hold_invite(p_token, p_granted);
begin
  if p_granted and (p_wording is distinct from iv.call_wording()
    or p_seen is distinct from (select id from iv.consents where candidate_id = v.candidate_id and item = 'call' order by seq desc limit 1)) then raise exception 'changed'; end if;
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id, wording) values (v.tenant_id, v.candidate_id, 'call', p_granted, v.notice_id, case when p_granted then p_wording end);
end $$;
create or replace function iv.withdraw_for(p_candidate uuid, p_item text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  if p_item is null or p_item not in ('transcript', 'ai_score', 'keep', 'call') then raise exception 'bad_item'; end if;
  perform 1 from iv.candidates where id = p_candidate for no key update;
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select c.tenant_id, c.id, p_item, false, n.id from iv.candidates c join iv.notices n on n.id = iv.last_notice(c.id) where c.id = p_candidate;
  if not found then raise exception 'not_found'; end if;
end $$;

-- 稽核原本只記「多了一筆同意」；這一項另外記是同意還是撤回、第幾版說明。不含個資，刪除應徵者後也還在
create or replace function iv.note_call() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into iv.audit (tenant_id, actor, action, target, detail)
    values (new.tenant_id, iv.me(), 'consents.call', new.id::text, jsonb_build_object('granted', new.granted, 'wording', new.wording));
  return null;
end $$;
drop trigger if exists note_call on iv.consents;
create trigger note_call after insert on iv.consents for each row when (new.item = 'call') execute function iv.note_call();

-- 第一次開始、中途從面對面換過來、同一種方式重送，都要查。這是 0014、0015、0016 合起來的最後一版，要在那兩個之後套用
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
    if i.mode <> p_mode and 'manual' in (i.mode, p_mode) then raise exception 'already_started'; end if;
    -- 線上會議用同一種方式重送也要查：撤回之後再按一次開始，不能當成重送就放行
    if i.mode <> p_mode or p_mode = 'call' then
      if v_status <> 'active' then raise exception 'candidate_closed'; end if;
      if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
      if p_mode = 'call' and not iv.consented(i.candidate_id, 'call') then raise exception 'no_call_consent'; end if;
    end if;
    if i.mode <> p_mode then update iv.interviews set mode = p_mode where id = p_id; end if;
    return i.started_at;
  end if;
  if iv.leaving(i.tenant_id) then raise exception 'company_leaving'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if p_mode = 'call' and not iv.consented(i.candidate_id, 'call') then raise exception 'no_call_consent'; end if;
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
  -- 這一句是怎麼收的，不看現在的方式：換成面對面之後才補送的線上會議句子一樣要查。
  -- 沒說的（舊版 App、舊網頁）照這一場的方式；但在換掉線上會議之前說的，都當成線上。時間是 App 說的，不是一定準
  new.way := coalesce(new.way, case when i.started_at + new.start_ms * interval '1 millisecond' < i.call_until then 'call' else i.mode end);
  if new.way = 'call' and not iv.consented(i.candidate_id, 'call') then raise exception 'no_call_consent'; end if;
  return new;
end $$;
-- 撤回之後不能再改線上會議收的句子，和逐字稿的撤回一樣；面對面收的照改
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
  if not iv.consented(v_candidate, 'call') and exists (select 1 from iv.lines where interview_id = p_interview and client_id = p_client and way = 'call') then raise exception 'no_call_consent'; end if;
  update iv.lines set speaker = p_speaker, edited_by = iv.me() where interview_id = p_interview and client_id = p_client;
  if not found then raise exception 'not_found'; end if;
end $$;

-- 只有回復之後才要的（見回復檔）：現在兩項各自撤回
drop trigger if exists withdraw_call on iv.consents;
drop function if exists iv.withdraw_call();

revoke all on function iv.call_wording(), iv.invite_call(text), iv.invite_call_consent(text, boolean, uuid, integer), iv.note_call(), iv.note_call_until() from public;
grant execute on function iv.call_wording(), iv.invite_call(text), iv.invite_call_consent(text, boolean, uuid, integer) to iv_app;
reset role;
