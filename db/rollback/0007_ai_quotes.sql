-- 回復 db/0007_ai_quotes.sql，在單一交易裡執行。不會自動套用：程式只看 db/ 這一層。
-- 先換回不用片段的網站版本。片段會不見，逐字稿和分數都還在。最後把 public.migrations 裡 0007_ai_quotes.sql 那一列拿掉。
set local role iv_owner;
alter table iv.ai_scores drop constraint ai_scores_quotes, drop column quotes;
reset role;
