-- 回復 0022_signup_shared.sql，要人手動執行，在單一交易裡。程式要先換回舊版，不然沒有人能註冊。
-- 這一小時內算過的次數會不見，換回舊版後每台主機又各算各的。
-- 最後把 public.migrations 裡 0022_signup_shared.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
create or replace function iv.signup_purge() returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  delete from iv.signup_sends where at <= clock_timestamp() - interval '24 hours';
  delete from iv.signups where created_at <= clock_timestamp() - interval '1 hour';
end $$;
drop function iv.signup_hit(text, text);
drop table iv.signup_hits;
reset role;
