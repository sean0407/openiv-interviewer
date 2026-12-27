-- 提案：決定的紀錄串起來（之後是 db/0008_decisions.sql，由總控決定要不要照用）。這個檔不會被任何程式套用。
-- iv.decisions 在 0002 就有：只加不改、一定有人與理由、只有負責人本人。這裡補三件事：
--  * 每一筆記住改之前是哪一筆（previous_id），只能接在最後一筆後面：同時送出只有一個成功，紀錄不會分岔。
--  * 只收網站身分（iv_app）的寫入：排程、匯入、腳本用擁有者連線時，填了負責人的帳號也不行。
--  * 負責人自己被指派又還沒交分時，看不到也不能做決定：理由會透露別人的意見。
set local role iv_owner;

-- 我有沒有開始過、但還沒交分的面試。只回答自己的事，所以可以開放給網站
create function iv.owes_scores(p_candidate uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.interviews i where i.candidate_id = p_candidate and i.tenant_id = iv.tenant() and i.started_at is not null and iv.blind(i.id)) $$;
grant execute on function iv.owes_scores(uuid) to iv_app;

alter table iv.decisions add column previous_id uuid, add unique (tenant_id, candidate_id, id);
-- 既有的決定照時間接起來；這不是有人改了決定，所以不寫稽核
alter table iv.decisions disable trigger no_change;
alter table iv.decisions disable trigger log_change;
update iv.decisions d set previous_id = p.previous
  from (select id, lag(id) over (partition by candidate_id order by at, id) as previous from iv.decisions) p where p.id = d.id and p.previous is not null;
-- 外鍵與唯一鍵要等上面的修改檢查完才能加
set constraints all immediate;
alter table iv.decisions enable trigger no_change;
alter table iv.decisions enable trigger log_change;
alter table iv.decisions add foreign key (tenant_id, candidate_id, previous_id) references iv.decisions (tenant_id, candidate_id, id),
  add unique nulls not distinct (candidate_id, previous_id);
grant insert (previous_id) on iv.decisions to iv_app;

create or replace function iv.check_decision() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_status text;
begin
  if not iv.from_site() or iv.me() is null or new.decided_by is distinct from iv.me() or not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  -- 鎖住應徵者再查一次：排隊時可能被別人決定、結案、刪除，或自己不再是負責人
  select status into v_status from iv.candidates where id = new.candidate_id for no key update;
  if not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  if iv.owes_scores(new.candidate_id) then raise exception 'own_scores_first'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if new.previous_id is distinct from (select d.id from iv.decisions d where d.candidate_id = new.candidate_id
      and not exists (select 1 from iv.decisions x where x.previous_id = d.id)) then raise exception 'changed'; end if;
  new.at := clock_timestamp();
  return new;
end $$;

drop policy see on iv.decisions;
create policy see on iv.decisions for select to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id) and not iv.owes_scores(candidate_id));
reset role;

-- 回復（db/rollback/0008_decisions.sql，要另外成檔）：先換回舊版網站。決定都還在，只少了「接在哪一筆後面」。
--   set local role iv_owner;
--   drop policy see on iv.decisions;
--   create policy see on iv.decisions for select to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
--   把 iv.check_decision() 換回 0002 的內容
--   alter table iv.decisions drop column previous_id;
--   alter table iv.decisions drop constraint decisions_tenant_id_candidate_id_id_key;
--   drop function iv.owes_scores(uuid);
--   reset role;
