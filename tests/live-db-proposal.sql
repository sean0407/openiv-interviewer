-- 提案，還沒有生效：同一場同時只能一台電腦收音（CONTRACT.md「桌面 App：面對面面試」的「伺服器」）。
-- 為什麼要改資料庫：iv.lines、iv.interviews 與稽核都不記是哪一張裝置憑證寫的，網站身分也沒有別的地方可以寫，所以不改做不到。
-- 核准後由總控搬到 db/（下一個號碼），並在 core/errors.ts 加上 other_device。檢查在 tests/live-one-device.test.ts，它會自己把這個檔案跑進測試資料庫。
set local role iv_owner;

-- 只有下面的函式碰得到這張表；網站身分讀不到也寫不了
create table iv.recorders (
  interview_id uuid primary key,
  tenant_id uuid not null,
  device_id uuid not null references iv.devices (id) on delete cascade,
  seen_at timestamptz not null default clock_timestamp(),
  foreign key (tenant_id, interview_id) references iv.interviews (tenant_id, id) on delete cascade
);
create index on iv.recorders (device_id);
alter table iv.recorders enable row level security;

-- p_start：開始收音，佔住這一場。不是的話只看：佔住的那台延長，別台被擋，沒有人佔就什麼都不做。
-- 2 分鐘沒消息，或那張憑證已經作廢、過期，就換得了別台。
create function iv.hold_interview(p_interview uuid, p_token text, p_start boolean) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_device uuid; r iv.recorders; v_free boolean;
begin
  if not iv.assigned_interview(p_interview) then raise exception 'not_found'; end if;
  select id into v_device from iv.devices
    where token_hash = iv.hash(p_token) and account_id = iv.me() and tenant_id = iv.tenant() and revoked_at is null and expires_at > now();
  if not found then raise exception 'signed_out'; end if;
  if p_start then
    insert into iv.recorders (interview_id, tenant_id, device_id) values (p_interview, iv.tenant(), v_device) on conflict (interview_id) do nothing;
    if found then return; end if;
  end if;
  -- 兩台同時開始：後到的在這裡等先到的提交
  select * into r from iv.recorders where interview_id = p_interview for update;
  if not found then return; end if;
  v_free := r.seen_at <= clock_timestamp() - interval '2 minutes'
    or not exists (select 1 from iv.devices where id = r.device_id and revoked_at is null and expires_at > now());
  if r.device_id <> v_device and not v_free then raise exception 'other_device'; end if;
  if p_start or (r.device_id = v_device and not v_free) then
    update iv.recorders set device_id = v_device, seen_at = clock_timestamp() where interview_id = p_interview;
  end if;
end $$;

revoke all on function iv.hold_interview(uuid, text, boolean) from public;
grant execute on function iv.hold_interview(uuid, text, boolean) to iv_app;
reset role;

-- 回復（要先把 app/api/desk 改回不叫 iv.hold_interview 的版本；只會失去「現在誰在收音」，逐字稿不受影響）
-- set local role iv_owner;
-- drop function iv.hold_interview(uuid, text, boolean);
-- drop table iv.recorders;
-- reset role;
