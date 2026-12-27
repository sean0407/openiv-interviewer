-- 回復 0011_release.sql，在單一交易裡執行。只是結束後不再自動刪掉佔用。
set local role iv_owner;
drop trigger release_recorder on iv.interviews;
drop function iv.release_interview();
reset role;
