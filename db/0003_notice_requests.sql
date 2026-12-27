-- 追問附上履歷原句、告知頁寫明聯絡 Email、應徵者可以要求刪除、連結頁看得到是誰在蒐集資料。約定見 CONTRACT.md。
set local role iv_owner;

-- 這個檔裡的空白都另外列出 \u00a0 與全形空白 \u3000：資料庫的語系是 C 時 \s 不包含它們

-- 追問：[{ask, quote}]。網站身分寫入時會執行檢查條件，所以 follow_ups_ok 要開放給它
create function iv.follow_ups_ok(p jsonb) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when jsonb_typeof(p) is distinct from 'array' then false when jsonb_array_length(p) > 30 then false
    else not exists (select 1 from jsonb_array_elements(p) e where case when jsonb_typeof(e) <> 'object' then true else not coalesce(
      e ?& array['ask', 'quote'] and e - 'ask' - 'quote' = '{}'
      and jsonb_typeof(e -> 'ask') = 'string' and e ->> 'ask' ~ '[^\s\u00a0\u3000]' and length(e ->> 'ask') <= 500
      and (jsonb_typeof(e -> 'quote') = 'null' or (jsonb_typeof(e -> 'quote') = 'string' and e ->> 'quote' ~ '[^\s\u00a0\u3000]' and length(e ->> 'quote') <= 500)), false) end) end $$;
-- 只給下面轉換用。空白的丟掉
create function iv.old_follow_ups(p text[]) returns jsonb language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('ask', btrim(u, E' \t\r\n\u00a0\u3000'), 'quote', null) order by n), '[]')
    from unnest(p) with ordinality as x (u, n) where u ~ '[^\s\u00a0\u3000]' $$;
-- 舊的追問超過 30 筆或單筆超過 500 字就停在這裡，整個更新都不生效：不默默截掉，先請人整理
do $$ begin
  if exists (select 1 from iv.resumes where not iv.follow_ups_ok(iv.old_follow_ups(follow_ups))) then raise exception 'old_follow_ups_too_long'; end if;
end $$;
alter table iv.resumes drop constraint resumes_follow_ups_check, alter column follow_ups drop default;
alter table iv.resumes alter column follow_ups type jsonb using iv.old_follow_ups(follow_ups);
alter table iv.resumes alter column follow_ups set default '[]', add constraint resumes_follow_ups_check check (iv.follow_ups_ok(follow_ups));
drop function iv.old_follow_ups(text[]);

-- 告知頁的聯絡 Email。既有的版本填一看就知道無效的地址，不拿成員的 Email 頂替：那是沒問過就公開個人信箱，發布後又改不了。
-- 公司正式使用前要發新版。發布後不可改的觸發器只在這裡暫停
alter table iv.notices add column contact_email text check (length(contact_email) <= 254
  and contact_email ~ '^[^\s\u00a0\u3000[:cntrl:]@<>"(),:;\\]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$');
alter table iv.notices disable trigger check_notice;
update iv.notices set contact_email = 'no-contact@example.invalid';
alter table iv.notices enable trigger check_notice;
alter table iv.notices alter column contact_email set not null;
-- not valid：不查既有的，之後新增、修改、發布都不能用無效的地址（舊草稿要先換掉才能發布）
alter table iv.notices add constraint notices_real_contact check (contact_email !~* '\.invalid$') not valid;
-- 沒有聯絡 Email 的舊版本不能再發新連結；已經發出去的照常可用
create or replace function iv.check_invite() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_contact text;
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  select contact_email into v_contact from iv.notices where id = new.notice_id and tenant_id = new.tenant_id and published_at is not null;
  if not found then raise exception 'notice_not_published'; end if;
  if v_contact ~* '\.invalid$' then raise exception 'old_notice'; end if;
  return new;
end $$;

-- 要求刪除：可以不寫內容，未處理的最多一筆
alter table iv.requests drop constraint requests_kind_check, drop constraint requests_body_check;
alter table iv.requests add constraint requests_kind_check check (kind in ('correct', 'review', 'delete')),
  add constraint requests_body_check check (length(btrim(body)) between case kind when 'delete' then 0 else 1 end and 4000);
create unique index requests_one_delete on iv.requests (candidate_id) where kind = 'delete' and handled_by is null;

-- 回傳的欄位變了，要先移除再建
drop function iv.invite_view(text);
create function iv.invite_view(p_token text) returns table (candidate_name text, candidate_email text, notice_version integer, notice_body text, backup_days integer,
  company_name text, job_title text, contact_email text, expires_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.name, c.email, n.version, n.body, n.backup_days, t.name, j.title, n.contact_email, v.expires_at from iv.invite(p_token) v
    join iv.candidates c on c.id = v.candidate_id join iv.notices n on n.id = v.notice_id
    join iv.tenants t on t.id = v.tenant_id join iv.jobs j on j.id = c.job_id $$;

drop function iv.invite_request(text, text, text);
create function iv.invite_request(p_token text, p_kind text, p_body text) returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v iv.invites := iv.hold_invite(p_token, false);
  blank constant text := E' \t\r\n\u00a0\u3000';
  v_body text := btrim(coalesce(p_body, ''), blank);
  v_id uuid;
begin
  -- 應徵者鎖住了才比對與計數：同時送也不會多一筆、不會超過
  select id into v_id from iv.requests where candidate_id = v.candidate_id and handled_by is null
    and kind = p_kind and (kind = 'delete' or btrim(body, blank) = v_body) order by created_at, id limit 1;
  if found then return v_id; end if;
  -- 要求刪除永遠送得出去，也不占別種要求的名額
  if p_kind is distinct from 'delete' and (select count(*) from iv.requests where candidate_id = v.candidate_id and handled_by is null and kind <> 'delete') >= 20 then raise exception 'too_many_requests'; end if;
  insert into iv.requests (tenant_id, candidate_id, kind, body) values (v.tenant_id, v.candidate_id, p_kind, v_body) returning id into v_id;
  return v_id;
end $$;

revoke all on function iv.follow_ups_ok(jsonb), iv.invite_view(text), iv.invite_request(text, text, text) from public;
grant execute on function iv.follow_ups_ok(jsonb), iv.invite_view(text), iv.invite_request(text, text, text) to iv_app;
grant insert (contact_email), update (contact_email) on iv.notices to iv_app;
reset role;
