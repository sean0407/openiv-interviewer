-- 回復 db/0008_decisions.sql，在單一交易裡執行。不會自動套用：程式只看 db/ 這一層。
-- 先換回沒有比較與決定的網站版本。決定都還在，只少了「接在哪一筆後面」。最後把 public.migrations 裡 0008_decisions.sql 那一列拿掉。
set local role iv_owner;
drop policy see on iv.decisions;
create policy see on iv.decisions for select to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create or replace function iv.check_decision() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.me() is null or new.decided_by is distinct from iv.me() or not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  return new;
end $$;
alter table iv.decisions drop column previous_id;
alter table iv.decisions drop constraint decisions_tenant_id_candidate_id_id_key;
drop function iv.owes_scores(uuid);
reset role;
