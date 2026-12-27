-- 評分標準、應徵者、面試、分數、決定、場次與用量。約定見 CONTRACT.md。
-- 上鎖順序一律是：成員 → 公司 → 職缺 → 應徵者 → 面試，後面才寫其他表；照這個順序就不會互相等死。
-- （成員排第一，是因為 0001 停用成員時已經是先鎖成員再鎖公司。）
--  * 開場：鎖公司（場數一次只有一個人能算）、鎖應徵者（同意不能在檢查完後變）、鎖面試。
--  * 寫逐字稿：還沒扣場才鎖公司；鎖應徵者與面試，所以撤回同意、結束面試不是在它之前就是在它之後。
--  * 同意與撤回：鎖應徵者，等正在寫的那一句寫完；之後才開始寫的一定看得到撤回。
--  * 指派負責人：鎖職缺（第一次當上負責人也鎖這一列）與應徵者，所以和開場、升為負責人都分得出先後。
-- 鎖住之後要用新的一句查詢再讀一次，才讀得到剛剛別人存的；這依賴預設的 read committed。權限也要在這時再查一次。

-- 不讓任何人在這個資料庫建暫存物件：同名的暫存型別可能混進擁有者身分執行的函式。
-- 執行的人不是資料庫擁有者時，revoke 只會警告而不會失敗，所以要再查一次
do $$ begin
  execute format('revoke temporary on database %I from public', current_database());
  if has_database_privilege('public', current_database(), 'TEMPORARY') or has_database_privilege('iv_app', current_database(), 'TEMPORARY') then
    raise exception 'temp_not_revoked';
  end if;
end $$;
set local role iv_owner;

alter table iv.tenants add column ai_limit_micro_usd bigint not null default 20000000 check (ai_limit_micro_usd >= 0);

create table iv.standards (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  job_id uuid not null,
  version integer not null check (version > 0),
  status text not null default 'draft' check (status in ('draft', 'final')),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (job_id, version),
  foreign key (tenant_id, job_id) references iv.jobs (tenant_id, id)
);
create table iv.skills (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  standard_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 120),
  description text not null default '' check (length(description) <= 4000),
  questions text[] not null check (cardinality(questions) between 1 and 5 and array_position(questions, null) is null and length(array_to_string(questions, '')) <= 5000),
  levels text[] not null check (cardinality(levels) = 5 and array_position(levels, null) is null and length(array_to_string(levels, '')) <= 5000),
  position integer not null,
  unique (tenant_id, id),
  unique (tenant_id, standard_id, id),
  foreign key (tenant_id, standard_id) references iv.standards (tenant_id, id)
);
create index on iv.skills (standard_id, position);
create table iv.candidates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  job_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 120),
  email text not null check (length(email) <= 254),
  status text not null default 'active' check (status in ('active', 'closed', 'disabled')),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, job_id, id),
  foreign key (tenant_id, job_id) references iv.jobs (tenant_id, id)
);
create table iv.resumes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  candidate_id uuid not null unique,
  body text not null check (length(body) <= 40000),
  follow_ups text[] not null default '{}' check (length(array_to_string(follow_ups, '')) <= 20000),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade
);
create table iv.notices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  version integer not null check (version > 0),
  body text not null check (length(btrim(body)) between 1 and 40000),
  backup_days integer not null check (backup_days between 0 and 3650),
  published_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, version)
);
-- 720 小時就是 30 天；用小時算才不受時區影響。多的一分鐘是給兩個時間分開取得的誤差
create table iv.invites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  candidate_id uuid not null,
  notice_id uuid not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '720 hours',
  revoked_at timestamptz,
  check (expires_at <= created_at + interval '720 hours 1 minute'),
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade,
  foreign key (tenant_id, notice_id) references iv.notices (tenant_id, id)
);
create index on iv.invites (candidate_id);
create table iv.consents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  candidate_id uuid not null,
  item text not null check (item in ('transcript', 'ai_score', 'keep')),
  granted boolean not null,
  notice_id uuid not null,
  at timestamptz not null default now(),
  -- 哪一筆是最後一筆看這個，不看時間；由 stamp_consent 在鎖住應徵者之後給號
  seq bigint not null,
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade,
  foreign key (tenant_id, notice_id) references iv.notices (tenant_id, id)
);
create sequence iv.consent_seq owned by iv.consents.seq;
create unique index on iv.consents (candidate_id, item, seq desc);
create table iv.requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  candidate_id uuid not null,
  kind text not null check (kind in ('correct', 'review')),
  body text not null check (length(btrim(body)) between 1 and 4000),
  handled_by uuid,
  result text check (length(result) <= 4000),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade,
  foreign key (tenant_id, handled_by) references iv.memberships (tenant_id, account_id)
);
create index on iv.requests (candidate_id);
create table iv.interviews (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  candidate_id uuid not null,
  standard_id uuid not null,
  mode text not null check (mode in ('room', 'call', 'manual')),
  status text not null default 'planned' check (status in ('planned', 'live', 'ended')),
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  -- 「開始了沒」只看 started_at：沒開始就取消的也是 ended
  check (status <> 'live' or started_at is not null),
  check (ended_at >= started_at),
  unique (tenant_id, id),
  unique (tenant_id, id, standard_id),
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade,
  foreign key (tenant_id, standard_id) references iv.standards (tenant_id, id)
);
create index on iv.interviews (candidate_id);
create index on iv.interviews (tenant_id) where status = 'live';
create table iv.assignments (
  tenant_id uuid not null,
  candidate_id uuid not null,
  account_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (candidate_id, account_id),
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade,
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id)
);
create index on iv.assignments (tenant_id, account_id);
create table iv.lines (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  interview_id uuid not null,
  client_id uuid not null,
  speaker text not null check (speaker in ('candidate', 'interviewer', 'unknown')),
  text text not null check (length(text) <= 10000),
  start_ms integer not null check (start_ms >= 0),
  end_ms integer not null,
  edited_by uuid,
  created_at timestamptz not null default now(),
  check (end_ms >= start_ms),
  unique (interview_id, client_id),
  foreign key (tenant_id, interview_id) references iv.interviews (tenant_id, id) on delete cascade,
  foreign key (tenant_id, edited_by) references iv.memberships (tenant_id, account_id)
);
create table iv.scores (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  interview_id uuid not null,
  account_id uuid not null,
  skill_id uuid not null,
  score smallint check (score between 1 and 5),
  reason text not null default '' check (length(reason) <= 4000),
  submitted_at timestamptz,
  unique (interview_id, account_id, skill_id),
  foreign key (tenant_id, interview_id) references iv.interviews (tenant_id, id) on delete cascade,
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id),
  foreign key (tenant_id, skill_id) references iv.skills (tenant_id, id)
);
create table iv.ai_scores (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  interview_id uuid not null,
  skill_id uuid not null,
  standard_id uuid not null,
  score smallint check (score between 1 and 5),
  reason text not null default '' check (length(reason) <= 4000),
  line_ids uuid[] not null default '{}',
  model text not null check (length(model) between 1 and 100),
  created_at timestamptz not null default now(),
  check (score is null or cardinality(line_ids) > 0),
  unique (interview_id, skill_id),
  -- 能力屬於這個版本，而且這個版本就是這場面試用的
  foreign key (tenant_id, standard_id, skill_id) references iv.skills (tenant_id, standard_id, id),
  foreign key (tenant_id, interview_id, standard_id) references iv.interviews (tenant_id, id, standard_id) on delete cascade
);
create table iv.decisions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  candidate_id uuid not null,
  decided_by uuid not null,
  decision text not null check (decision in ('hire', 'again', 'no')),
  -- 空白（含全形）不算字數
  reason text not null check (length(regexp_replace(reason, '[\s\u00a0\u200b\u3000]', '', 'g')) >= 5 and length(reason) <= 4000),
  at timestamptz not null default now(),
  foreign key (tenant_id, candidate_id) references iv.candidates (tenant_id, id) on delete cascade,
  foreign key (tenant_id, decided_by) references iv.memberships (tenant_id, account_id)
);
create index on iv.decisions (candidate_id, at desc);
create table iv.closings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  job_id uuid not null,
  candidate_id uuid unique,
  closed_at timestamptz not null default now(),
  reminded_at timestamptz,
  keep_at timestamptz,
  exported_at timestamptz,
  deleted_at timestamptz,
  foreign key (tenant_id, job_id) references iv.jobs (tenant_id, id),
  foreign key (tenant_id, job_id, candidate_id) references iv.candidates (tenant_id, job_id, id) on delete set null (candidate_id)
);
create index on iv.closings (tenant_id, job_id);
-- interview_id 不設外鍵：應徵者刪除後帳要原樣留著。寫入時由 check_ledger 檢查。只有 use 能帶，所以帳上有這個 id 就是扣過
create table iv.quota_ledger (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  kind text not null check (kind in ('trial', 'purchase', 'refund', 'use')),
  amount integer not null,
  interview_id uuid unique,
  at timestamptz not null default now(),
  check ((kind = 'use') = (interview_id is not null)),
  check (case kind when 'use' then amount = -1 when 'refund' then amount <> 0 else amount > 0 end)
);
create index on iv.quota_ledger (tenant_id);
create table iv.devices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  account_id uuid not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '720 hours',
  revoked_at timestamptz,
  check (expires_at <= created_at + interval '720 hours 1 minute'),
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id)
);
create index on iv.devices (tenant_id, account_id);
create table iv.ai_usage (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  day date not null default (now() at time zone 'Asia/Taipei')::date,
  purpose text not null check (purpose in ('standard', 'resume', 'follow_up', 'score')),
  micro_usd bigint not null check (micro_usd >= 0)
);
create index on iv.ai_usage (tenant_id, day);

-- 所有函式一律 search_path = pg_catalog, pg_temp。pg_temp 要寫在最後：沒寫（包括空字串）時 Postgres 會最先找暫存的型別。

-- 我和這一筆的關係。只回答自己的權限，所以可以開放給網站
create function iv.leads_any() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select iv.can_hire() and exists (select 1 from iv.job_members j where j.tenant_id = iv.tenant() and j.account_id = iv.me() and j.lead) $$;
create function iv.leads_candidate(p_candidate uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.candidates c where c.id = p_candidate and c.tenant_id = iv.tenant() and iv.leads(c.job_id)) $$;
create function iv.assigned(p_candidate uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select iv.member() and exists (select 1 from iv.assignments a where a.tenant_id = iv.tenant() and a.candidate_id = p_candidate and a.account_id = iv.me()) $$;
create function iv.assigned_on_job(p_job uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select iv.member() and exists (select 1 from iv.assignments a join iv.candidates c on c.id = a.candidate_id
    where a.tenant_id = iv.tenant() and a.account_id = iv.me() and c.job_id = p_job) $$;
create function iv.leads_standard(p_standard uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.standards s where s.id = p_standard and s.tenant_id = iv.tenant() and iv.leads(s.job_id)) $$;
create function iv.sees_standard(p_standard uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.standards s where s.id = p_standard and s.tenant_id = iv.tenant()
    and (iv.leads(s.job_id) or (s.status = 'final' and iv.assigned_on_job(s.job_id)))) $$;
create function iv.leads_interview(p_interview uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.interviews i where i.id = p_interview and i.tenant_id = iv.tenant() and iv.leads_candidate(i.candidate_id)) $$;
create function iv.assigned_interview(p_interview uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.interviews i where i.id = p_interview and i.tenant_id = iv.tenant() and iv.assigned(i.candidate_id)) $$;
-- 被指派、但這一場還有能力沒交分：別人與 AI 的分數都不能看
create function iv.blind(p_interview uuid) returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from iv.interviews i join iv.skills s on s.standard_id = i.standard_id
    where i.id = p_interview and i.tenant_id = iv.tenant() and iv.assigned(i.candidate_id)
      and not exists (select 1 from iv.scores x where x.interview_id = i.id and x.skill_id = s.id and x.account_id = iv.me() and x.submitted_at is not null)) $$;

-- 不用 security definer：網站呼叫時照樣受 RLS 限制
create function iv.consented(p_candidate uuid, p_item text) returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select c.granted from iv.consents c where c.candidate_id = p_candidate and c.item = p_item order by c.seq desc limit 1), false) $$;
-- 是不是網站的身分。觸發器比 RLS 早執行，所以先查權限再查別的，沒權限一律回 forbidden，才不會透露那一筆的狀態。
-- 不能放過讓 RLS 擋：RLS 看的是這句 SQL 開始時的資料，剛被取消指派的人會通過，等於跳過同意與扣場
create function iv.from_site() returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$ select current_setting('role', true) = 'iv_app' $$;

-- 評分標準：定案後不可改。改能力與定案都先鎖標準，定案時數到的能力不會再變
create function iv.check_standard() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then raise exception 'standard_not_draft'; end if;
    return new;
  end if;
  if old.status = 'final' then raise exception 'standard_final'; end if;
  if tg_op = 'DELETE' then return old; end if;
  if new.status = 'final' and (select count(*) from iv.skills where standard_id = new.id) not between 4 and 6 then raise exception 'bad_skill_count'; end if;
  return new;
end $$;
create trigger check_standard before insert or update or delete on iv.standards for each row execute function iv.check_standard();
create function iv.check_skill() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare s record;
begin
  if tg_op = 'INSERT' and iv.from_site() and not iv.leads_standard(new.standard_id) then raise exception 'forbidden'; end if;
  for s in select status from iv.standards
    where id in (case when tg_op <> 'INSERT' then old.standard_id end, case when tg_op <> 'DELETE' then new.standard_id end)
    order by id for no key update
  loop
    if s.status = 'final' then raise exception 'standard_final'; end if;
  end loop;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger check_skill before insert or update or delete on iv.skills for each row execute function iv.check_skill();

create function iv.check_notice() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if old.published_at is not null then raise exception 'notice_published'; end if;
  if tg_op = 'DELETE' then return old; end if;
  if new.published_at is not null and iv.from_site() then new.published_at := now(); end if;
  return new;
end $$;
create trigger check_notice before update or delete on iv.notices for each row execute function iv.check_notice();

create function iv.check_invite() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  if not exists (select 1 from iv.notices where id = new.notice_id and tenant_id = new.tenant_id and published_at is not null) then raise exception 'notice_not_published'; end if;
  return new;
end $$;
create trigger check_invite before insert on iv.invites for each row execute function iv.check_invite();
-- 作廢後就固定：再作廢一次不算錯，也不能復原
create function iv.keep_revoked() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin new.revoked_at := coalesce(old.revoked_at, new.revoked_at); return new; end $$;
create trigger keep_revoked before update on iv.invites for each row execute function iv.keep_revoked();
create trigger keep_revoked before update on iv.devices for each row execute function iv.keep_revoked();

create function iv.stamp_consent() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from iv.candidates where id = new.candidate_id for no key update;
  -- 鎖住之後才給時間與號碼，先後才和真正生效的順序一致
  new.at := clock_timestamp();
  new.seq := nextval('iv.consent_seq');
  return new;
end $$;
create trigger stamp_consent before insert on iv.consents for each row execute function iv.stamp_consent();

create function iv.check_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  if not exists (select 1 from iv.candidates c join iv.standards s on s.tenant_id = c.tenant_id and s.job_id = c.job_id
      where c.tenant_id = new.tenant_id and c.id = new.candidate_id and s.id = new.standard_id and s.status = 'final') then raise exception 'bad_standard'; end if;
  return new;
end $$;
create trigger check_interview before insert or update of candidate_id, standard_id on iv.interviews for each row execute function iv.check_interview();
-- 扣過場的 id 不能再用，不然刪掉應徵者後重用就不會再扣；別家公司用過的也不行。
-- 新增之後才查：同一個 id 剛被刪掉時，這時一定已經看得到它的帳
create function iv.check_new_interview() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from iv.quota_ledger where interview_id = new.id) then raise exception 'interview_used'; end if;
  return null;
end $$;
create trigger check_new_interview after insert on iv.interviews for each row execute function iv.check_new_interview();
create function iv.stamp_end() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.status = 'ended' and iv.from_site() then
    -- 這一列已經鎖住，用新的查詢再看一次權限
    if not (iv.leads_candidate(new.candidate_id) or iv.assigned(new.candidate_id)) then raise exception 'forbidden'; end if;
    -- 不用 now()：那是交易開始的時間，等到別人開場之後才輪到自己時會比開始還早
    new.ended_at := greatest(clock_timestamp(), new.started_at);
  end if;
  return new;
end $$;
create trigger stamp_end before update on iv.interviews for each row execute function iv.stamp_end();

-- 負責人沒被指派時看得到所有分數，所以開始後不能再加入；曾任的也算，不然降級或退出後就能繞過
create function iv.check_assignment() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_job uuid;
begin
  if iv.from_site() and not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  -- 鎖住這位成員，避免指派的同時被停用
  perform 1 from iv.memberships where tenant_id = new.tenant_id and account_id = new.account_id and active for share;
  if not found then raise exception 'bad_member'; end if;
  select j.id into v_job from iv.jobs j join iv.candidates c on c.job_id = j.id
    where c.id = new.candidate_id and c.tenant_id = new.tenant_id for share of j;
  if exists (select 1 from iv.past_leads where job_id = v_job and account_id = new.account_id) then
    perform 1 from iv.candidates where id = new.candidate_id for no key update;
    if exists (select 1 from iv.interviews where candidate_id = new.candidate_id and started_at is not null) then raise exception 'already_started'; end if;
  end if;
  return new;
end $$;
create trigger check_assignment before insert on iv.assignments for each row execute function iv.check_assignment();

-- 逐字稿：存之前上鎖、檢查同意與狀態；真的存進去之後才扣場（charge_line），被略過的句子才不會扣
create function iv.check_line() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if iv.from_site() and not iv.assigned_interview(new.interview_id) then raise exception 'forbidden'; end if;
  select * into i from iv.interviews where id = new.interview_id and tenant_id = new.tenant_id;
  if not found then raise exception 'not_found'; end if;
  if not exists (select 1 from iv.quota_ledger where interview_id = i.id and tenant_id = i.tenant_id) then
    perform 1 from iv.tenants where id = i.tenant_id for no key update;
  end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  -- 同一場一次只讓一個人寫：重送的同一批不會互相等死
  select * into i from iv.interviews where id = i.id for no key update;
  if not found then raise exception 'not_found'; end if;
  if iv.from_site() and not iv.assigned_interview(i.id) then raise exception 'forbidden'; end if;
  -- 重送已存過的：略過，不管現在還能不能寫。要在查完權限之後，不然沒權限的人能問出有沒有這一句
  if iv.from_site() and exists (select 1 from iv.lines where interview_id = i.id and client_id = new.client_id) then return null; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if i.mode = 'manual' or (i.status <> 'live' and iv.from_site()) then raise exception 'not_live'; end if;
  if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
  return new;
end $$;
create trigger check_line before insert on iv.lines for each row execute function iv.check_line();
-- 公司與面試在 check_line 已經鎖住，同時來的第一句只有一個會走到 insert
create function iv.charge_line() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from iv.quota_ledger where interview_id = new.interview_id and tenant_id = new.tenant_id) then
    insert into iv.quota_ledger (tenant_id, kind, amount, interview_id) values (new.tenant_id, 'use', -1, new.interview_id);
  end if;
  return null;
end $$;
create trigger charge_line after insert on iv.lines for each row execute function iv.charge_line();
-- 改說話者只走這裡：直接 update 會先鎖到句子才輪到鎖應徵者，順序反了會和刪除應徵者互相等死
create function iv.set_speaker(p_interview uuid, p_client uuid, p_speaker text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_candidate uuid; v_status text;
begin
  if not iv.assigned_interview(p_interview) then raise exception 'forbidden'; end if;
  if p_speaker is null or p_speaker not in ('candidate', 'interviewer', 'unknown') then raise exception 'bad_speaker'; end if;
  select candidate_id into v_candidate from iv.interviews where id = p_interview;
  -- 不用 share：同一個交易改好幾句時，兩個人順序不同就會互相等死
  select status into v_status from iv.candidates where id = v_candidate for no key update;
  perform 1 from iv.lines where interview_id = p_interview and client_id = p_client for no key update;
  if not iv.assigned_interview(p_interview) then raise exception 'forbidden'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if not iv.consented(v_candidate, 'transcript') then raise exception 'no_consent'; end if;
  update iv.lines set speaker = p_speaker, edited_by = iv.me() where interview_id = p_interview and client_id = p_client;
  if not found then raise exception 'not_found'; end if;
end $$;

create function iv.check_score() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_started timestamptz; v_status text;
begin
  if iv.from_site() and not (new.account_id is not distinct from iv.me() and iv.assigned_interview(new.interview_id)) then raise exception 'forbidden'; end if;
  -- 修改時這一列已經鎖住，不能再回頭鎖應徵者：會和刪除應徵者互相等死
  if tg_op = 'INSERT' then
    perform 1 from iv.candidates where id = (select candidate_id from iv.interviews where id = new.interview_id and tenant_id = new.tenant_id) for share;
    if iv.from_site() and not iv.assigned_interview(new.interview_id) then raise exception 'forbidden'; end if;
  end if;
  if tg_op = 'UPDATE' and old.submitted_at is not null then raise exception 'already_submitted'; end if;
  select i.started_at, c.status into v_started, v_status from iv.interviews i join iv.skills s on s.standard_id = i.standard_id join iv.candidates c on c.id = i.candidate_id
    where i.id = new.interview_id and i.tenant_id = new.tenant_id and s.id = new.skill_id;
  if not found then raise exception 'bad_skill'; end if;
  if v_started is null then raise exception 'not_started'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if new.submitted_at is not null and iv.from_site() then new.submitted_at := now(); end if;
  return new;
end $$;
create trigger check_score before insert or update on iv.scores for each row execute function iv.check_score();

create function iv.check_ai_score() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_candidate uuid; v_mode text; v_started timestamptz; v_status text;
begin
  if iv.from_site() and (iv.blind(new.interview_id) or not (iv.leads_interview(new.interview_id) or iv.assigned_interview(new.interview_id))) then raise exception 'forbidden'; end if;
  select candidate_id, mode, started_at into v_candidate, v_mode, v_started from iv.interviews where id = new.interview_id and tenant_id = new.tenant_id;
  if not found then raise exception 'not_found'; end if;
  -- 開始之後方式就不會再變，不用鎖住再查
  if v_started is null then raise exception 'not_started'; end if;
  if v_mode = 'manual' then raise exception 'manual_no_ai'; end if;
  select status into v_status from iv.candidates where id = v_candidate for share;
  if iv.from_site() and (iv.blind(new.interview_id) or not (iv.leads_interview(new.interview_id) or iv.assigned_interview(new.interview_id))) then raise exception 'forbidden'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if not iv.consented(v_candidate, 'ai_score') then raise exception 'no_consent'; end if;
  if exists (select 1 from unnest(new.line_ids) x (id)
      left join iv.lines l on l.id = x.id and l.interview_id = new.interview_id and l.speaker = 'candidate' where l.id is null) then raise exception 'bad_quote'; end if;
  return new;
end $$;
create trigger check_ai_score before insert or update on iv.ai_scores for each row execute function iv.check_ai_score();

-- 決定一定是負責人本人；連資料庫擁有者（排程、腳本）也不能代寫，所以不只靠 RLS
create function iv.check_decision() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if iv.me() is null or new.decided_by is distinct from iv.me() or not iv.leads_candidate(new.candidate_id) then raise exception 'forbidden'; end if;
  return new;
end $$;
create trigger check_decision before insert on iv.decisions for each row execute function iv.check_decision();

create function iv.check_ledger() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.interview_id is not null then
    perform 1 from iv.interviews where id = new.interview_id and tenant_id = new.tenant_id for key share;
    if not found then raise exception 'bad_interview'; end if;
  end if;
  return new;
end $$;
create trigger check_ledger before insert on iv.quota_ledger for each row execute function iv.check_ledger();

create function iv.stamp_deleted() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if old.candidate_id is not null and new.candidate_id is null then new.deleted_at := now(); end if;
  return new;
end $$;
create trigger stamp_deleted before update on iv.closings for each row execute function iv.stamp_deleted();

-- 只加不改。應徵者刪除時會連帶刪掉，那時上一層已經不在了；其他情況一律不能刪
create function iv.keep_history() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r jsonb := to_jsonb(old);
begin
  if exists (select 1 from iv.candidates where id = (r ->> 'candidate_id')::uuid)
    or exists (select 1 from iv.interviews where id = (r ->> 'interview_id')::uuid) then raise exception 'append_only'; end if;
  return old;
end $$;
create trigger keep_history before delete on iv.consents for each row execute function iv.keep_history();
create trigger keep_history before delete on iv.decisions for each row execute function iv.keep_history();
create trigger keep_history before delete on iv.interviews for each row execute function iv.keep_history();
create trigger keep_history before delete on iv.scores for each row execute function iv.keep_history();
create trigger no_change before update or truncate on iv.consents for each statement execute function iv.no_change();
create trigger no_change before update or truncate on iv.decisions for each statement execute function iv.no_change();
create trigger no_change before update or delete or truncate on iv.quota_ledger for each statement execute function iv.no_change();
create trigger no_truncate before truncate on iv.audit for each statement execute function iv.no_change();

-- 帳上的餘額、進行中還沒扣的場數、這個月（台灣）的 AI 用量。不檢查身分，所以不開放給網站
create function iv.balance(p_tenant uuid) returns bigint language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(q.amount), 0)::bigint from iv.quota_ledger q where q.tenant_id = p_tenant $$;
create function iv.pending(p_tenant uuid) returns bigint language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select count(*) from iv.interviews i where i.tenant_id = p_tenant and i.status = 'live' and i.mode <> 'manual'
    and not exists (select 1 from iv.quota_ledger q where q.interview_id = i.id and q.tenant_id = i.tenant_id) $$;
-- 給人看的 AI 用量不含今天：不然還沒交分的人看數字變動，就知道有人觸發了 AI 評分
create function iv.ai_used(p_tenant uuid, p_today boolean) returns bigint language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(u.micro_usd), 0)::bigint from iv.ai_usage u
    where u.tenant_id = p_tenant and u.day >= date_trunc('month', now() at time zone 'Asia/Taipei')::date
      and (p_today or u.day < (now() at time zone 'Asia/Taipei')::date) $$;
create function iv.company_overview() returns table (interviews_left bigint, interviews_pending bigint, ai_used_micro_usd bigint, ai_limit_micro_usd bigint, jobs bigint, candidates bigint, interviews bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select iv.balance(t.id), iv.pending(t.id), iv.ai_used(t.id, false), t.ai_limit_micro_usd, (select count(*) from iv.jobs j where j.tenant_id = t.id),
    (select count(*) from iv.candidates c where c.tenant_id = t.id), (select count(*) from iv.interviews i where i.tenant_id = t.id)
    from iv.tenants t where t.id = iv.tenant() and (iv.is_admin() or iv.leads_any()) $$;

create function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if p_mode is null or p_mode not in ('room', 'call', 'manual') then raise exception 'bad_mode'; end if;
  if not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  select * into i from iv.interviews where id = p_id;
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  select * into i from iv.interviews where id = p_id for no key update;
  if not found or not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  if i.status = 'ended' then raise exception 'interview_ended'; end if;
  if i.status = 'live' then
    -- 換方式不能當成重送，不然可以先開再改成不扣場
    if i.mode <> p_mode then raise exception 'already_started'; end if;
    return i.started_at;
  end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;

-- AI 用量：這個月還能不能用。不是這家公司的人回 null
create function iv.ai_on() returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.ai_limit_micro_usd > iv.ai_used(t.id, true) from iv.tenants t where t.id = iv.tenant() and iv.member() $$;
create function iv.add_ai_usage(p_purpose text, p_micros bigint) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- 不看 active：送出之後才被停用或停權，那一次的費用還是要記；從來不是這家公司的人不行
  if not exists (select 1 from iv.memberships where tenant_id = iv.tenant() and account_id = iv.me()) then raise exception 'forbidden'; end if;
  insert into iv.ai_usage (tenant_id, purpose, micro_usd) values (iv.tenant(), p_purpose, p_micros);
end $$;

-- 桌面 App 與應徵者連結：傳原始 token，這裡做雜湊再比對
create function iv.hash(p_token text) returns text language sql immutable set search_path = pg_catalog, pg_temp as $$ select encode(sha256(convert_to(p_token, 'UTF8')), 'hex') $$;
create function iv.device(p_token text) returns table (account_id uuid, tenant_id uuid) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.account_id, d.tenant_id from iv.devices d
    join iv.memberships m on m.tenant_id = d.tenant_id and m.account_id = d.account_id join iv.tenants t on t.id = d.tenant_id
    where d.token_hash = iv.hash(p_token) and d.revoked_at is null and d.expires_at > now() and m.active and t.status = 'active' $$;
create function iv.invite(p_token text) returns setof iv.invites language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from iv.invites where token_hash = iv.hash(p_token) and revoked_at is null and expires_at > clock_timestamp() $$;
-- 寫入前先鎖（公司 → 應徵者），鎖完再查一次：排隊的時候連結可能作廢、到期，公司可能停權。
-- 停權後仍可撤回與提出要求，所以只有新增同意才看公司
create function iv.hold_invite(p_token text, p_granting boolean) returns iv.invites language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v iv.invites;
begin
  select * into v from iv.invite(p_token);
  if not found then raise exception 'bad_invite'; end if;
  if p_granting then perform 1 from iv.tenants where id = v.tenant_id for share; end if;
  perform 1 from iv.candidates where id = v.candidate_id for no key update;
  select * into v from iv.invite(p_token);
  if not found then raise exception 'bad_invite'; end if;
  if p_granting and not exists (select 1 from iv.tenants where id = v.tenant_id and status = 'active') then raise exception 'company_suspended'; end if;
  return v;
end $$;
create function iv.invite_view(p_token text) returns table (candidate_name text, candidate_email text, notice_version integer, notice_body text, backup_days integer)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.name, c.email, n.version, n.body, n.backup_days from iv.invite(p_token) v
    join iv.candidates c on c.id = v.candidate_id join iv.notices n on n.id = v.notice_id $$;
create function iv.invite_consents(p_token text) returns table (item text, granted boolean) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct on (c.item) c.item, c.granted from iv.invite(p_token) v join iv.consents c on c.candidate_id = v.candidate_id order by c.item, c.seq desc $$;
create function iv.invite_consent(p_token text, p_item text, p_granted boolean) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v iv.invites := iv.hold_invite(p_token, p_granted);
begin
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) values (v.tenant_id, v.candidate_id, p_item, p_granted, v.notice_id);
end $$;
-- 招募負責人代為登記撤回，連結還有效時也可以；只能撤回，稽核會記下是誰。本來就沒同意的不用再記，重送也不算錯
create function iv.withdraw_for(p_candidate uuid, p_item text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  if p_item is null or p_item not in ('transcript', 'ai_score', 'keep') then raise exception 'bad_item'; end if;
  perform 1 from iv.candidates where id = p_candidate for no key update;
  if not iv.leads_candidate(p_candidate) then raise exception 'forbidden'; end if;
  insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id)
    select c.tenant_id, c.candidate_id, c.item, false, c.notice_id from iv.consents c
      where c.candidate_id = p_candidate and c.item = p_item and iv.consented(p_candidate, p_item) order by c.seq desc limit 1;
end $$;
create function iv.invite_requests(p_token text) returns table (kind text, body text, result text) language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.kind, r.body, r.result from iv.invite(p_token) v join iv.requests r on r.candidate_id = v.candidate_id order by r.created_at, r.id $$;
create function iv.invite_request(p_token text, p_kind text, p_body text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v iv.invites := iv.hold_invite(p_token, false);
begin
  -- 應徵者鎖住了才數，同時送也不會超過
  if (select count(*) from iv.requests where candidate_id = v.candidate_id and handled_by is null) >= 20 then raise exception 'too_many_requests'; end if;
  insert into iv.requests (tenant_id, candidate_id, kind, body) values (v.tenant_id, v.candidate_id, p_kind, p_body);
end $$;

-- 稽核：分數記是哪一場的，下面的規則才能對還沒交分的管理員藏起來
create or replace function iv.log_change() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end; o jsonb; cols jsonb := '[]';
begin
  if tg_op = 'UPDATE' then
    o := to_jsonb(old);
    select coalesce(jsonb_agg(k order by k), '[]') into cols from jsonb_object_keys(r) k
      where r -> k is distinct from o -> k and k not in ('version', 'updated_at');
    if cols = '[]' then return null; end if;
  end if;
  insert into iv.audit (tenant_id, actor, action, target, detail)
    values ((r ->> 'tenant_id')::uuid, iv.me(), tg_table_name || '.' || lower(tg_op),
      concat_ws(':', coalesce(r ->> 'interview_id', r ->> 'id', r ->> 'job_id', r ->> 'candidate_id'), r ->> 'account_id'), jsonb_build_object('changed', cols));
  return null;
end $$;
drop policy see on iv.audit;
create policy see on iv.audit for select to iv_app using (tenant_id = iv.tenant() and iv.is_admin()
  and case split_part(action, '.', 1) when 'ai_usage' then false
    when 'scores' then not iv.blind(split_part(target, ':', 1)::uuid) when 'ai_scores' then not iv.blind(split_part(target, ':', 1)::uuid) else true end);
-- 流水號不給讀：缺號會透露有人寫了看不到的東西。排序用時間
revoke select on iv.audit from iv_app;
grant select (tenant_id, actor, action, target, detail, at) on iv.audit to iv_app;
create index on iv.audit (tenant_id, at desc);

-- 內部表：曾任負責人的紀錄，網站身分完全碰不到。只增不減，退出或降級都留著
create table iv.past_leads (
  tenant_id uuid not null,
  job_id uuid not null,
  account_id uuid not null,
  since timestamptz not null default now(),
  primary key (job_id, account_id),
  foreign key (tenant_id, job_id) references iv.jobs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, account_id) references iv.memberships (tenant_id, account_id) on delete cascade
);
alter table iv.past_leads enable row level security;
create trigger log_change after insert or update or delete on iv.past_leads for each row execute function iv.log_change();
create function iv.note_lead() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from iv.past_leads where job_id = new.job_id and account_id = new.account_id) then return null; end if;
  -- 鎖職缺：和正在把這個人指派給應徵者的交易分出先後
  perform 1 from iv.jobs where id = new.job_id for no key update;
  insert into iv.past_leads (tenant_id, job_id, account_id) values (new.tenant_id, new.job_id, new.account_id) on conflict do nothing;
  return null;
end $$;
create trigger note_lead after insert or update on iv.job_members for each row when (new.lead) execute function iv.note_lead();
-- 既有資料：現在的負責人、開職缺的人，和稽核裡負責人身分變動過的人
insert into iv.past_leads (tenant_id, job_id, account_id)
  select tenant_id, job_id, account_id from iv.job_members where lead
  union select tenant_id, id, created_by from iv.jobs
  union select j.tenant_id, j.id, split_part(a.target, ':', 2)::uuid from iv.audit a join iv.jobs j on j.tenant_id = a.tenant_id and j.id::text = split_part(a.target, ':', 1)
    where a.action = 'job_members.update' and a.detail -> 'changed' ? 'lead';

do $$ declare t text; begin
  foreach t in array array['standards', 'skills', 'candidates', 'resumes', 'notices', 'invites', 'consents', 'requests', 'interviews', 'assignments',
    'lines', 'scores', 'ai_scores', 'decisions', 'closings', 'quota_ledger', 'devices', 'ai_usage'] loop
    execute format('create trigger log_change after insert or update or delete on iv.%I for each row execute function iv.log_change()', t);
    execute format('alter table iv.%I enable row level security', t);
    -- AI 用量明細不給網站讀：看得出 AI 打過分沒。總數走 company_overview
    if t <> 'ai_usage' then execute format('grant select on iv.%I to iv_app', t); end if;
  end loop;
end $$;

-- 0001 建的函式也換成同樣的 search_path
do $$ declare f regprocedure; begin
  for f in select oid from pg_proc where pronamespace = 'iv'::regnamespace loop
    execute format('alter function %s set search_path = pg_catalog, pg_temp', f);
  end loop;
end $$;

-- 權限：逐欄給；沒列的都不行
revoke all on all functions in schema iv from public;
grant execute on function iv.leads_any(), iv.set_speaker(uuid, uuid, text), iv.leads_candidate(uuid), iv.assigned(uuid), iv.assigned_on_job(uuid), iv.leads_standard(uuid), iv.sees_standard(uuid),
  iv.leads_interview(uuid), iv.assigned_interview(uuid), iv.blind(uuid), iv.consented(uuid, text), iv.ai_on(), iv.company_overview(),
  iv.start_interview(uuid, text), iv.add_ai_usage(text, bigint), iv.device(text), iv.invite_view(text), iv.invite_consents(text),
  iv.invite_consent(text, text, boolean), iv.withdraw_for(uuid, text), iv.invite_requests(text), iv.invite_request(text, text, text) to iv_app;
grant insert (id, tenant_id, job_id, version), update (status) on iv.standards to iv_app;
grant insert (id, tenant_id, standard_id, name, description, questions, levels, position), update (name, description, questions, levels, position), delete on iv.skills to iv_app;
grant insert (id, tenant_id, job_id, name, email), update (name, email, status), delete on iv.candidates to iv_app;
grant insert (id, tenant_id, candidate_id, body, follow_ups), update (body, follow_ups) on iv.resumes to iv_app;
grant insert (id, tenant_id, version, body, backup_days), update (body, backup_days, published_at) on iv.notices to iv_app;
grant insert (id, tenant_id, candidate_id, notice_id, token_hash), update (revoked_at) on iv.invites to iv_app;
grant update (handled_by, result) on iv.requests to iv_app;
grant insert (id, tenant_id, candidate_id, standard_id, mode), update (status, ended_at) on iv.interviews to iv_app;
grant insert (tenant_id, candidate_id, account_id), delete on iv.assignments to iv_app;
grant insert (id, tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) on iv.lines to iv_app;
grant insert (id, tenant_id, interview_id, account_id, skill_id, score, reason, submitted_at), update (score, reason, submitted_at) on iv.scores to iv_app;
grant insert (id, tenant_id, interview_id, skill_id, standard_id, score, reason, line_ids, model) on iv.ai_scores to iv_app;
grant insert (id, tenant_id, candidate_id, decided_by, decision, reason) on iv.decisions to iv_app;
grant insert (tenant_id, job_id, candidate_id), update (reminded_at, keep_at, exported_at, deleted_at) on iv.closings to iv_app;
grant insert (id, tenant_id, account_id, token_hash), update (revoked_at) on iv.devices to iv_app;

create policy see on iv.standards for select to iv_app
  using (tenant_id = iv.tenant() and (iv.leads(job_id) or (status = 'final' and iv.assigned_on_job(job_id))));
create policy make on iv.standards for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads(job_id));
create policy change on iv.standards for update to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
create policy see on iv.skills for select to iv_app using (tenant_id = iv.tenant() and iv.sees_standard(standard_id));
create policy make on iv.skills for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads_standard(standard_id));
create policy change on iv.skills for update to iv_app using (tenant_id = iv.tenant() and iv.leads_standard(standard_id));
create policy remove on iv.skills for delete to iv_app using (tenant_id = iv.tenant() and iv.leads_standard(standard_id));

create policy see on iv.candidates for select to iv_app using (tenant_id = iv.tenant() and (iv.leads(job_id) or iv.assigned(id)));
create policy make on iv.candidates for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads(job_id));
create policy change on iv.candidates for update to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
create policy remove on iv.candidates for delete to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
create policy see on iv.resumes for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)));
create policy make on iv.resumes for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy change on iv.resumes for update to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy see on iv.assignments for select to iv_app
  using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or (account_id = iv.me() and iv.member())));
create policy make on iv.assignments for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy remove on iv.assignments for delete to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));

create policy see on iv.notices for select to iv_app using (tenant_id = iv.tenant() and (iv.is_admin() or iv.leads_any()));
create policy make on iv.notices for insert to iv_app with check (tenant_id = iv.tenant() and iv.is_admin());
create policy change on iv.notices for update to iv_app using (tenant_id = iv.tenant() and iv.is_admin());
create policy see on iv.invites for select to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy make on iv.invites for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy change on iv.invites for update to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy see on iv.consents for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)));
create policy see on iv.requests for select to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy change on iv.requests for update to iv_app
  using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id)) with check (tenant_id = iv.tenant() and handled_by = iv.me());

create policy see on iv.interviews for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)));
create policy make on iv.interviews for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
-- 網站只能把面試改成結束；開始一定要走 iv.start_interview。已結束的改不到（0 筆），重送不算錯
create policy change on iv.interviews for update to iv_app
  using (tenant_id = iv.tenant() and status <> 'ended' and (iv.leads_candidate(candidate_id) or iv.assigned(candidate_id)))
  with check (tenant_id = iv.tenant() and status = 'ended');
create policy see on iv.lines for select to iv_app using (tenant_id = iv.tenant() and (iv.leads_interview(interview_id) or iv.assigned_interview(interview_id)));
create policy make on iv.lines for insert to iv_app with check (tenant_id = iv.tenant() and iv.assigned_interview(interview_id));

create policy see on iv.scores for select to iv_app using (tenant_id = iv.tenant() and (
  (account_id = iv.me() and iv.assigned_interview(interview_id))
  or (not iv.blind(interview_id) and (iv.leads_interview(interview_id) or (submitted_at is not null and iv.assigned_interview(interview_id))))));
create policy make on iv.scores for insert to iv_app with check (tenant_id = iv.tenant() and account_id = iv.me() and iv.assigned_interview(interview_id));
create policy change on iv.scores for update to iv_app using (tenant_id = iv.tenant() and account_id = iv.me() and iv.assigned_interview(interview_id));
create policy see on iv.ai_scores for select to iv_app
  using (tenant_id = iv.tenant() and not iv.blind(interview_id) and (iv.leads_interview(interview_id) or iv.assigned_interview(interview_id)));
create policy make on iv.ai_scores for insert to iv_app
  with check (tenant_id = iv.tenant() and not iv.blind(interview_id) and (iv.leads_interview(interview_id) or iv.assigned_interview(interview_id)));
create policy see on iv.decisions for select to iv_app using (tenant_id = iv.tenant() and iv.leads_candidate(candidate_id));
create policy make on iv.decisions for insert to iv_app with check (tenant_id = iv.tenant() and decided_by = iv.me() and iv.leads_candidate(candidate_id));

create policy see on iv.closings for select to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
create policy make on iv.closings for insert to iv_app with check (tenant_id = iv.tenant() and iv.leads(job_id));
create policy change on iv.closings for update to iv_app using (tenant_id = iv.tenant() and iv.leads(job_id));
create policy see on iv.quota_ledger for select to iv_app using (tenant_id = iv.tenant() and iv.is_admin());
create policy see on iv.devices for select to iv_app using (tenant_id = iv.tenant() and account_id = iv.me() and iv.member());
create policy make on iv.devices for insert to iv_app with check (tenant_id = iv.tenant() and account_id = iv.me() and iv.member());
create policy change on iv.devices for update to iv_app using (tenant_id = iv.tenant() and account_id = iv.me() and iv.member());
reset role;
