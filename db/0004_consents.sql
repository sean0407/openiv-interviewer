-- 哪一筆同意算數、新增同意要看過最新的那一筆、代為撤回一定留紀錄、結案或停用後的限制。約定見 CONTRACT.md。
-- 上鎖順序照舊：公司 → 應徵者。產生連結也鎖應徵者，所以和同意、撤回、寫逐字稿都分得出先後。
set local role iv_owner;

-- 這位應徵者的第幾條連結，由 check_invite 在鎖住應徵者之後給。不看 created_at：同時或同一個交易裡發的時間會一樣或顛倒。
-- 每位應徵者各自從 1 開始：共用流水號的缺號會透露別家公司發了多少連結
alter table iv.invites add column seq integer;
update iv.invites v set seq = x.n from (select id, row_number() over (partition by candidate_id order by created_at, id) as n from iv.invites) x where x.id = v.id;
alter table iv.invites alter column seq set not null, add unique (candidate_id, seq);

-- 這個告知版本是不是最後一次發給這位應徵者的（作廢、過期也算）。面試官看不到連結，但要問得出同意，所以開放給網站；
-- 只回答是或否，不回傳版本
create function iv.on_last_notice(p_candidate uuid, p_notice uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select v.notice_id = p_notice from iv.invites v where v.candidate_id = p_candidate order by v.seq desc limit 1), false) $$;
-- 照舊不用 security definer：網站呼叫時受 RLS 限制。結案或停用也是 false：送 AI 之前只問這裡
create or replace function iv.consented(p_candidate uuid, p_item text) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select c.granted and iv.on_last_notice(p_candidate, c.notice_id) from iv.consents c where c.candidate_id = p_candidate and c.item = p_item order by c.seq desc limit 1), false)
    and exists (select 1 from iv.candidates where id = p_candidate and status = 'active') $$;

create or replace function iv.check_invite() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_contact text; v_version integer; v_status text;
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  select contact_email, version into v_contact, v_version from iv.notices where id = new.notice_id and tenant_id = new.tenant_id and published_at is not null;
  if not found then raise exception 'notice_not_published'; end if;
  if v_contact ~* '\.invalid$' then raise exception 'old_notice'; end if;
  select status into v_status from iv.candidates where id = new.candidate_id and tenant_id = new.tenant_id for no key update;
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  -- 不能退回較舊的版本，不然那一版的舊同意會又算數。每次都查，所以最後一次發的就是最新的
  if v_version < (select n.version from iv.invites v join iv.notices n on n.id = v.notice_id where v.candidate_id = new.candidate_id order by v.seq desc limit 1) then raise exception 'old_notice'; end if;
  new.seq := (select coalesce(max(seq), 0) + 1 from iv.invites where candidate_id = new.candidate_id);
  return new;
end $$;

-- 新增同意時多查兩件：應徵者還在進行中、連結是最後一次發的告知版本。都要在鎖住之後查
create or replace function iv.hold_invite(p_token text, p_granting boolean) returns iv.invites language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v iv.invites; v_status text;
begin
  select * into v from iv.invite(p_token);
  if not found then raise exception 'bad_invite'; end if;
  if p_granting then perform 1 from iv.tenants where id = v.tenant_id for share; end if;
  select status into v_status from iv.candidates where id = v.candidate_id for no key update;
  select * into v from iv.invite(p_token);
  if not found then raise exception 'bad_invite'; end if;
  if p_granting then
    if not exists (select 1 from iv.tenants where id = v.tenant_id and status = 'active') then raise exception 'company_suspended'; end if;
    if v_status <> 'active' then raise exception 'candidate_closed'; end if;
    if not iv.on_last_notice(v.candidate_id, v.notice_id) then raise exception 'old_notice'; end if;
  end if;
  return v;
end $$;

-- 三個項目各一列；還沒選過的 id 是 null。granted 是最後一筆選了什麼，granted 和 current 都是 true 才算同意
drop function iv.invite_consents(text);
create function iv.invite_consents(p_token text) returns table (item text, granted boolean, id uuid, current boolean) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select i.item, coalesce(c.granted, false), c.id, c.id is not null and iv.on_last_notice(v.candidate_id, c.notice_id)
    from iv.invite(p_token) v cross join unnest(array['transcript', 'ai_score', 'keep']) with ordinality i (item, n)
    left join lateral (select * from iv.consents x where x.candidate_id = v.candidate_id and x.item = i.item order by x.seq desc limit 1) c on true
    order by i.n $$;

-- 只比是或否不夠：別的分頁同意又被撤回之後，值和舊分頁看到的一樣，所以比最後一筆的 id
drop function iv.invite_consent(text, text, boolean);
create function iv.invite_consent(p_token text, p_item text, p_granted boolean, p_seen uuid) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v iv.invites := iv.hold_invite(p_token, p_granted);
begin
  if p_granted and p_seen is distinct from (select id from iv.consents where candidate_id = v.candidate_id and item = p_item order by seq desc limit 1) then raise exception 'changed'; end if;
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) values (v.tenant_id, v.candidate_id, p_item, p_granted, v.notice_id);
end $$;

-- 本來就不是同意也要留一筆，舊分頁上的同意才會被擋下
create or replace function iv.withdraw_for(p_candidate uuid, p_item text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  if p_item is null or p_item not in ('transcript', 'ai_score', 'keep') then raise exception 'bad_item'; end if;
  perform 1 from iv.candidates where id = p_candidate for no key update;
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select tenant_id, candidate_id, p_item, false, notice_id from iv.invites where candidate_id = p_candidate order by seq desc limit 1;
  if not found then raise exception 'not_found'; end if;
end $$;

revoke all on function iv.on_last_notice(uuid, uuid), iv.invite_consents(text), iv.invite_consent(text, text, boolean, uuid) from public;
grant execute on function iv.on_last_notice(uuid, uuid), iv.invite_consents(text), iv.invite_consent(text, text, boolean, uuid) to iv_app;
reset role;
