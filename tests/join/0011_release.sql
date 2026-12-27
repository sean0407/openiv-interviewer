-- 決定不套用（2026-12-28）：不影響對錯，少一個觸發器比較好維護。留著只供參考，沒有檢查依賴它；編號 0011 留給營運工具。
-- 提案，還沒套用（放在 tests/，要用時由管資料庫的人搬到 db/）：面試一結束，收音的佔用跟著刪掉。
-- 0010 只在刪面試、刪裝置時才刪；結束、結案之後那一列會留著。網站已經不看結束了的佔用，所以沒有這份也不會出錯，只是多留一列。
-- 觸發器跑在結束面試的同一個交易，那時已經鎖住面試，順序還是 應徵者 → 面試 → recorders。
set local role iv_owner;
create function iv.release_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  delete from iv.recorders where interview_id = new.id;
  return null;
end $$;
revoke all on function iv.release_interview() from public;
create trigger release_recorder after update of status on iv.interviews for each row when (new.status = 'ended' and old.status is distinct from new.status) execute function iv.release_interview();
delete from iv.recorders r using iv.interviews i where i.id = r.interview_id and i.status = 'ended';
reset role;
