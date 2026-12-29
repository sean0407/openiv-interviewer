-- 回復 0020_ai_running.sql，要人手動執行，在單一交易裡。程式要先換回舊版，不然 AI 一次都送不出去。要比 0011 先回復。
-- 正在跑的紀錄會不見，已經送出的照樣跑完、記費用。
-- 操作紀錄只能新增，已經記下的 ai_running 會留著；讀取規則換回去之後，公司管理員看得到這些列（誰、什麼時候送出過 AI，沒有內容），再套用 0020 就又看不到。
-- 最後把 public.migrations 裡 0020_ai_running.sql 那一列拿掉。
set local role iv_owner;
set local lock_timeout = '5s';
drop function iv.ai_start(uuid), iv.ai_done(uuid), iv.my_tax_ids();
drop table iv.ai_running;
-- 換回 0002 的樣子
alter policy see on iv.audit using (tenant_id = iv.tenant() and iv.is_admin()
  and case split_part(action, '.', 1) when 'ai_usage' then false
    when 'scores' then not iv.blind(split_part(target, ':', 1)::uuid) when 'ai_scores' then not iv.blind(split_part(target, ':', 1)::uuid) else true end);
reset role;
