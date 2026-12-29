-- 回復 0021_sign_out.sql，要人手動執行，在單一交易裡。程式要先換回舊版，不然大家都進不了網站。
-- 登出的紀錄會不見：登出前被複製走的登入，到期（最久 12 小時）之前又能用。
-- 最後把 public.migrations 裡 0021_sign_out.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
drop function iv.sign_out(uuid, timestamptz), iv.is_signed_out(uuid);
drop table iv.signed_out;
reset role;
