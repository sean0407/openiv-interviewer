-- 回復 db/0010_recorder.sql，在單一交易裡執行。不會自動套用。
-- 先把 app/api/desk 改回不叫 iv.hold_interview 的版本。只會失去「現在是哪一台在收音」，逐字稿不受影響。
-- 最後把 public.migrations 裡 0010_recorder.sql 那一列拿掉。
set local role iv_owner;
drop function iv.hold_interview(uuid, text, boolean);
drop table iv.recorders;
alter table iv.devices drop constraint devices_tenant_id_id_key;
reset role;
