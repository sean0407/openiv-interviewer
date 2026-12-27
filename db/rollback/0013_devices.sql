-- 回復 0013_devices.sql，要人手動執行。已經作廢的憑證不會復原。
-- 回復後：停用再恢復的帳號，沒被作廢的憑證又能用；系統種類與最後使用時間會不見。程式要先換回舊版
set local role iv_owner;
drop trigger revoke_devices on iv.memberships;
drop trigger revoke_devices on iv.tenants;
drop trigger lock_company on iv.memberships;
drop trigger check_device on iv.devices;
drop trigger log_revoked on iv.devices;
drop trigger log_change on iv.devices;
create trigger log_change after insert or update or delete on iv.devices for each row execute function iv.log_change();
drop function iv.lock_company(), iv.revoke_devices(), iv.check_device(), iv.company_devices(), iv.sign_out_device(uuid), iv.device_seen(text), iv.device_revoked(text);
alter table iv.devices drop column system, drop column seen_at;
reset role;
