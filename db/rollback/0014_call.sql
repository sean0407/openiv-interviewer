-- 回復 0014_call.sql：開始之後不能換方式，和 db/0002_hiring.sql 一樣。已經換過的場次保留最後的方式，不用改資料。
set local role iv_owner;
do $$ begin
  -- 0015、0016 還在就先回復它們，不然下面會蓋掉它們加的規則
  if to_regprocedure('iv.leaving(uuid)') is not null or to_regprocedure('iv.invite_call(text)') is not null then raise exception 'later_first'; end if;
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
    if i.mode <> p_mode then raise exception 'already_started'; end if;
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
reset role;
