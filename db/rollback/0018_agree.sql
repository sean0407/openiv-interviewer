-- 回復 0018_agree.sql，要人手動執行。程式要先換回舊版，不然每一頁都會壞。
-- 同意的紀錄會全部不見；之後再套用，每個人都要重新同意一次。
set local role iv_owner;
set local lock_timeout = '5s';
drop function iv.agree(text, text), iv.agreed(text, text);
drop table iv.agreements;
drop function iv.keep_agreement();
reset role;
