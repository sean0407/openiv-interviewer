-- 提案：企業付款的資料表（之後是 db/0006_pay.sql，由總控決定要不要照用）。這個檔不會被任何程式套用。
-- 只有表、限制與權限；函式由寫功能的人補（需要哪些，見最下面）。欄位名稱請照這裡：頁面檢查會直接放假訂單。
--
-- 為什麼多一個身分 iv_pay：加場次不能讓網站身分（iv_app）做得到，不然網站任何一個漏洞都能替自己加場次。
-- iv_pay 只能執行函式，沒有任何一張表的權限，看不到應徵者。正式環境用另一個登入帳號（只屬於 iv_pay），core/db.ts 現在只收 iv_app，要總控加。
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'iv_pay') then create role iv_pay nologin; end if;
end $$;
set local role iv_owner;

create table iv.pay_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references iv.tenants,
  -- 送給綠界的 MerchantTradeNo：英數字、最多 20 碼、永遠不重複（官方文件 2862）
  trade_no text not null unique check (trade_no ~ '^[A-Za-z0-9]{1,20}$'),
  plan text not null check (plan in ('pack20', 'pack60')),
  -- 下單當時的場數與金額，之後改價也不影響舊訂單
  credits integer not null check (credits > 0),
  amount integer not null check (amount > 0),
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'expired', 'refunding', 'refunded')),
  tax_id text not null check (iv.tax_id_ok(tax_id)),
  carrier text not null check (carrier in ('ecpay', 'mobile')),
  barcode text check (barcode ~ '^/[0-9A-Z+.-]{7}$'),
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  -- 綠界的交易編號與授權單號；卡號（含末四碼）收到就丟，不存
  ecpay_no text unique,
  auth_no text,
  -- 綠界說的付款時間，不是收到通知的時間；7 天退款期限從這裡算
  paid_at timestamptz,
  refunded_at timestamptz,
  -- 上一次向綠界查詢或送退款的時間：排程靠它隔開，也避免同一筆同時送兩次
  tried_at timestamptz,
  check ((carrier = 'mobile') = (barcode is not null)),
  check (status not in ('paid', 'refunding', 'refunded') or (ecpay_no is not null and paid_at is not null)),
  unique (tenant_id, id),
  foreign key (tenant_id, created_by) references iv.memberships (tenant_id, account_id)
);
create index on iv.pay_orders (tenant_id, created_at desc);
create index on iv.pay_orders (status, tried_at);

-- 一張訂單最多一張發票。付款成立時同一個交易建立，狀態是 todo；開票是之後的事，失敗不影響付款
create table iv.pay_invoices (
  order_id uuid primary key,
  tenant_id uuid not null,
  -- 送給綠界的 RelateNumber：不重複、不分大小寫（官方文件 7896）。重試一定用同一個，才不會重開
  relate_no text not null check (relate_no ~ '^[A-Za-z0-9]{1,50}$'),
  -- none：退款時還沒開過，所以不用開
  status text not null default 'todo' check (status in ('todo', 'issued', 'void', 'allowance', 'none')),
  number text unique check (number ~ '^[A-Z]{2}[0-9]{8}$'),
  issued_at timestamptz,
  tries integer not null default 0,
  tried_at timestamptz,
  check ((status in ('issued', 'void', 'allowance')) = (number is not null and issued_at is not null)),
  foreign key (tenant_id, order_id) references iv.pay_orders (tenant_id, id)
);
create unique index on iv.pay_invoices (lower(relate_no));
create index on iv.pay_invoices (tenant_id);

-- 帳本連到訂單；舊的帳沒有訂單，所以可以是空的。同一張訂單只加得了一次
alter table iv.quota_ledger add column order_id uuid;
alter table iv.quota_ledger add foreign key (tenant_id, order_id) references iv.pay_orders (tenant_id, id);
alter table iv.quota_ledger add check (order_id is null or kind in ('purchase', 'refund'));
create unique index quota_ledger_one_purchase on iv.quota_ledger (order_id) where kind = 'purchase';

create trigger log_change after insert or update or delete on iv.pay_orders for each row execute function iv.log_change();
create trigger log_change after insert or update or delete on iv.pay_invoices for each row execute function iv.log_change();
alter table iv.pay_orders enable row level security;
alter table iv.pay_invoices enable row level security;
grant select on iv.pay_orders, iv.pay_invoices to iv_app;
create policy see on iv.pay_orders for select to iv_app using (tenant_id = iv.tenant() and iv.is_admin());
create policy see on iv.pay_invoices for select to iv_app using (tenant_id = iv.tenant() and iv.is_admin());
grant usage on schema iv to iv_pay;
reset role;

-- 函式（security definer，search_path 照舊）。上鎖順序：公司 → 訂單 → 發票，都用 for no key update。
--   給 iv_app：下單、開始退款。後者先鎖公司，再查管理員身分、訂單狀態、付款後未滿 168 小時、付款後沒有扣過場、
--             「餘額減進行中還沒扣的」不少於這一筆的場數；都對才先扣掉場次
--   只給 iv_pay：付款成立、付款失敗或逾時、退款完成、退款被拒（場次加回來）、列出排程要處理的、記發票結果
-- 要一起改的既有檔案：core/errors.ts（新代碼的句子）、tests/isolation.test.ts（新表的假資料與權限清單）、core/db.ts（iv_pay 的連線）
--
-- 回復方式（還沒有真的訂單時才能用；有訂單之後只能往前改，不能刪）：
--   set local role iv_owner;
--   alter table iv.quota_ledger drop column order_id;
--   drop table iv.pay_invoices, iv.pay_orders;
--   （再刪掉這次加的函式）
--   revoke usage on schema iv from iv_pay; reset role; drop role iv_pay;
