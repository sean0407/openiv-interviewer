-- 回復 0023_role_notices.sql，要人手動執行，在單一交易裡。程式要先換回舊版，不然首頁、職缺頁與成員頁打不開。
-- 人員變動的通知與紀錄會不見；稽核還在，查得到誰、什麼時候動了哪個職缺的成員。
-- 最後把 public.migrations 裡 0023_role_notices.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
drop trigger note_role on iv.job_members;
drop trigger note_role on iv.memberships;
create or replace function iv.leave_purge(p_tenant uuid, p_limit integer) returns boolean language plpgsql set search_path = pg_catalog, pg_temp set plan_cache_mode = force_custom_plan as $$
declare v_ids uuid[]; v_left integer := greatest(p_limit * 100, 2000); v_n integer; t text;
begin
  if not iv.purging(p_tenant) then raise exception 'refused'; end if;
  -- 先鎖應徵者，再刪逐字稿：和改說話的人同一個順序。履歷、同意、要求、連結、面試、評分、決定跟著應徵者一起刪
  select array_agg(x.id) into v_ids from (select id from iv.candidates where tenant_id = p_tenant order by id limit p_limit for update) x;
  if v_ids is not null then
    delete from iv.lines where id = any (array(select l.id from iv.interviews i join iv.lines l on l.interview_id = i.id where i.candidate_id = any (v_ids) limit v_left));
    get diagnostics v_n = row_count;
    v_left := v_left - v_n;
    if v_left <= 0 then return false; end if;
    delete from iv.candidates where id = any (v_ids);
    if exists (select 1 from iv.candidates where tenant_id = p_tenant) then return false; end if;
  end if;
  foreach t in array array['leave_exports', 'recorders', 'devices', 'ai_usage', 'closings', 'quota_ledger', 'skills', 'standards', 'notices', 'past_leads', 'job_members', 'jobs'] loop
    execute format('delete from iv.%1$I where ctid = any (array(select ctid from iv.%1$I where tenant_id = $1 limit $2))', t) using p_tenant, v_left;
    get diagnostics v_n = row_count;
    v_left := v_left - v_n;
    if v_left <= 0 then return false; end if;
  end loop;
  -- 付款與發票留著，拿掉下單的人、手機條碼，和營運紀錄裡的帳號與理由。做過的不再寫
  update iv.pay_orders o set created_by = null, barcode = null, closings = x.clean
    from (select p.id, coalesce((select jsonb_agg(case when u.c ->> 'result' like 'deleted\_%' then u.c else u.c - 'by' - 'reason' end order by u.i) from jsonb_array_elements(p.closings) with ordinality u (c, i)), '[]') as clean from iv.pay_orders p where p.tenant_id = p_tenant) x
    where o.id = x.id and (o.created_by is not null or o.barcode is not null or o.closings <> x.clean);
  delete from iv.leavings where tenant_id = p_tenant and canceled_at is not null;
  update iv.leavings set asked_by = null where tenant_id = p_tenant and asked_by is not null;
  -- 帳號可能也在別家公司：先鎖住再看，正在被別家加入的會先做完。還屬於任何一家的都留著
  select array_agg(x.account_id) into v_ids from (select account_id from iv.memberships where tenant_id = p_tenant order by account_id limit v_left) x;
  if v_ids is not null then
    delete from iv.memberships where tenant_id = p_tenant and account_id = any (v_ids);
    perform 1 from iv.accounts where id = any (v_ids) order by id for update;
    delete from iv.accounts a where a.id = any (v_ids) and not exists (select 1 from iv.memberships m where m.account_id = a.id);
    v_left := v_left - cardinality(v_ids);
    if v_left <= 0 then return false; end if;
  end if;
  -- 刪到一半才收到錢的那一筆稽核留著（只有訂單編號與欄位名，沒有人）
  delete from iv.audit where ctid = any (array(select ctid from iv.audit where tenant_id = p_tenant and not (action = 'pay_orders.update' and detail -> 'changed' ? 'gone_open') limit v_left));
  get diagnostics v_n = row_count;
  if v_n >= v_left then return false; end if;
  -- 全部刪完了才記刪完。這一步自己也會寫一筆稽核，一起刪掉，只留「這家公司刪完了」，沒有人
  update iv.leavings set done_at = clock_timestamp(), failed_at = null, failed_code = null where tenant_id = p_tenant;
  delete from iv.audit where tenant_id = p_tenant and not (action = 'pay_orders.update' and detail -> 'changed' ? 'gone_open');
  insert into iv.audit (tenant_id, action, target) values (p_tenant, 'tenants.purge', p_tenant::text);
  update iv.tenants set name = '已刪除的公司', tax_id = null, pay_checks = '{}', status = 'deleted' where id = p_tenant;
  return true;
end $$;
drop function iv.note_role(), iv.my_role_notices(), iv.see_role_notices(uuid[]), iv.role_told(), iv.role_mail_mine(integer), iv.role_mail_all(integer), iv.role_mail_sent(uuid[], uuid), iv.role_mail(uuid, uuid, integer), iv.role_visible(iv.role_notices);
drop table iv.role_notice_people, iv.role_notices;
reset role;
