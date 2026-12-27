-- 提案：收音中的查詢只延長，不搶（CONTRACT.md「同一場同時只能一台電腦收音」）。放進 db/ 時檔名用 <編號>_renew.sql。
-- 只加一個函式；0010 的 hold_interview 不變，開始收音與沒在收音的查詢照舊用它。
set local role iv_owner;

-- 最後佔位的還是這台才延長，斷線多久都可以。別台正在佔是 other_device，接手過、已經停了是 taken_over。
-- 收音中憑證到期、同一個人重新登入，是同一台：舊的那張是同一個帳號、沒作廢、只是到期。
create function iv.renew_interview(p_interview uuid, p_token text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_device uuid; r iv.recorders; d iv.devices;
begin
  if not iv.assigned_interview(p_interview) then raise exception 'not_found'; end if;
  select id into v_device from iv.devices
    where token_hash = iv.hash(p_token) and account_id = iv.me() and tenant_id = iv.tenant() and revoked_at is null and expires_at > now();
  if not found then raise exception 'signed_out'; end if;
  -- 別台同時按開始：後到的在這裡等先到的提交，再看是誰
  select * into r from iv.recorders where interview_id = p_interview for update;
  if not found then return; end if;
  select * into d from iv.devices where id = r.device_id;
  if r.device_id <> v_device and not (d.account_id = iv.me() and d.revoked_at is null and d.expires_at <= now()) then
    if r.seen_at > clock_timestamp() - interval '2 minutes' and d.revoked_at is null and d.expires_at > now() then raise exception 'other_device'; end if;
    raise exception 'taken_over';
  end if;
  update iv.recorders set device_id = v_device, seen_at = clock_timestamp() where interview_id = p_interview;
end $$;

revoke all on function iv.renew_interview(uuid, text) from public;
grant execute on function iv.renew_interview(uuid, text) to iv_app;
reset role;
