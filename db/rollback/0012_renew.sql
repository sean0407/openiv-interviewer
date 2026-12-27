-- 回復 iv.renew_interview，在單一交易裡執行。不會自動套用。先把網站改回不叫它的版本；資料不受影響。
-- 最後把 public.migrations 裡 <編號>_renew.sql 那一列拿掉。
set local role iv_owner;
drop function iv.renew_interview(uuid, text);
reset role;
