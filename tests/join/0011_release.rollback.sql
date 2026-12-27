-- 決定不套用（2026-12-28）：不影響對錯，少一個觸發器比較好維護。留著只供參考，沒有檢查依賴它；編號 0011 留給營運工具。
-- 回復 0011_release.sql，在單一交易裡執行。只是結束後不再自動刪掉佔用。
set local role iv_owner;
drop trigger release_recorder on iv.interviews;
drop function iv.release_interview();
reset role;
