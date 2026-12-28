# 0011、0014、0015、0016 併在一起

`iv.start_interview` 被 0014、0015、0016 各自整個重寫，後套的會蓋掉前面的規則而且不報錯。這份寫合併時每個檔要放什麼、照什麼順序套用與回復，以及其他會互相影響的地方。合併完這份就可以刪掉。

檢查：`tests/start-all.test.ts` 七項都要跑到，沒有略過。

## 順序

- 套用照編號：0011、0012、0013、0014、0015、0016。
- 回復反過來：0016、0015、0014。0011 不和這三個互相依賴，但已經有操作紀錄就不能回復（`ops_log_exist`）。
- 要單獨拿掉中間的一個，先把後面的都回復，拿掉之後再把後面的重新套用。
- 0014 不能在 0015、0016 之後單獨重套，0015 也不能在 0016 之後，會蓋掉後面的規則。重套了前面的，後面的也要照順序重套（0015 不能重複套用，要先回復）。
- 順序錯了要擋下來，不能默默蓋掉同意檢查。兩個回復檔各加一段：

`db/rollback/0015_leave.sql`，放在丟 `company_deleted` 那一行的下一行：

```sql
  -- 0016 還在就先回復 0016，不然下面會蓋掉線上會議的同意檢查
  if to_regprocedure('iv.invite_call(text)') is not null then raise exception 'later_first'; end if;
```

`db/rollback/0014_call.sql`，放在 `set local role iv_owner;` 下一行：

```sql
do $$ begin
  -- 0015、0016 還在就先回復它們，不然下面會蓋掉它們加的規則
  if to_regprocedure('iv.leaving(uuid)') is not null or to_regprocedure('iv.invite_call(text)') is not null then raise exception 'later_first'; end if;
end $$;
```

## `iv.start_interview`：每個檔放哪一版

| 檔 | 內容 |
|---|---|
| `db/0014_call.sql` | 不改 |
| `db/0015_leave.sql` | 乙（原本是 0002 加 0015，會蓋掉 0014） |
| `db/0016_call_consent.sql` | 甲 |
| `db/rollback/0016_call_consent.sql` | 乙 |
| `db/rollback/0015_leave.sql` | 丙（原本寫回 0002，會拿掉 0014） |
| `db/rollback/0014_call.sql` | 函式不改（寫回 0002） |

`tests/leave/0015_leave.sql`、`tests/leave/0015_leave.rollback.sql` 要和 `db/` 的一字不差，一起改。

### 甲：0014＋0015＋0016，最終版

```sql
create or replace function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if p_mode is null or p_mode not in ('room', 'call', 'manual') then raise exception 'bad_mode'; end if;
  if not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  select * into i from iv.interviews where id = p_id;
  -- 手動的也要先鎖公司（只是共用）：和要求刪除公司的人分出先後
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; else perform 1 from iv.tenants where id = i.tenant_id for share; end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  select * into i from iv.interviews where id = p_id for no key update;
  if not found or not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  if i.status = 'ended' then raise exception 'interview_ended'; end if;
  if i.status = 'live' then
    -- 換方式不能當成重送，不然可以先開再改成不扣場
    if i.mode <> p_mode and 'manual' in (i.mode, p_mode) then raise exception 'already_started'; end if;
    -- 線上會議用同一種方式重送也要查：撤回之後再按一次開始，不能當成重送就放行
    if i.mode <> p_mode or p_mode = 'call' then
      if v_status <> 'active' then raise exception 'candidate_closed'; end if;
      if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
      if p_mode = 'call' and not iv.consented(i.candidate_id, 'call') then raise exception 'no_call_consent'; end if;
    end if;
    if i.mode <> p_mode then update iv.interviews set mode = p_mode where id = p_id; end if;
    return i.started_at;
  end if;
  if iv.leaving(i.tenant_id) then raise exception 'company_leaving'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if p_mode = 'call' and not iv.consented(i.candidate_id, 'call') then raise exception 'no_call_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;
```

### 乙：0014＋0015

```sql
create or replace function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare i iv.interviews; v_status text;
begin
  if p_mode is null or p_mode not in ('room', 'call', 'manual') then raise exception 'bad_mode'; end if;
  if not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  select * into i from iv.interviews where id = p_id;
  -- 手動的也要先鎖公司（只是共用）：和要求刪除公司的人分出先後
  if p_mode <> 'manual' then perform 1 from iv.tenants where id = i.tenant_id for no key update; else perform 1 from iv.tenants where id = i.tenant_id for share; end if;
  select status into v_status from iv.candidates where id = i.candidate_id for share;
  select * into i from iv.interviews where id = p_id for no key update;
  if not found or not (iv.leads_interview(p_id) or iv.assigned_interview(p_id)) then raise exception 'not_found'; end if;
  if i.status = 'ended' then raise exception 'interview_ended'; end if;
  if i.status = 'live' then
    -- 換方式不能當成重送，不然可以先開再改成不扣場
    if i.mode <> p_mode then
      if 'manual' in (i.mode, p_mode) then raise exception 'already_started'; end if;
      if v_status <> 'active' then raise exception 'candidate_closed'; end if;
      if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
      update iv.interviews set mode = p_mode where id = p_id;
    end if;
    return i.started_at;
  end if;
  if iv.leaving(i.tenant_id) then raise exception 'company_leaving'; end if;
  if v_status <> 'active' then raise exception 'candidate_closed'; end if;
  if p_mode <> 'manual' then
    if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
    if (select iv.balance(i.tenant_id) - iv.pending(i.tenant_id)) < 1 then raise exception 'no_interviews_left'; end if;
  end if;
  update iv.interviews set status = 'live', mode = p_mode, started_at = clock_timestamp() where id = p_id returning started_at into i.started_at;
  return i.started_at;
end $$;
```

### 丙：只有 0014

```sql
create or replace function iv.start_interview(p_id uuid, p_mode text) returns timestamptz language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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
    if i.mode <> p_mode then
      if 'manual' in (i.mode, p_mode) then raise exception 'already_started'; end if;
      if v_status <> 'active' then raise exception 'candidate_closed'; end if;
      if not iv.consented(i.candidate_id, 'transcript') then raise exception 'no_consent'; end if;
      update iv.interviews set mode = p_mode where id = p_id;
    end if;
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
```

## 0016 的回復檔

`check_line`、`set_speaker` 不寫回舊版：回復後留著 0016 的版本，繼續查 `call` 同意。不然舊網頁會收下離線補送的線上句子。做法是把回復檔裡這兩個 `create or replace function` 整段拿掉。留下來的內容：

```sql
create or replace function iv.check_line() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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
  -- 這一句是怎麼收的，不看現在的方式：換成面對面之後才補送的線上會議句子一樣要查。沒說的（舊版 App）照這一場的方式
  new.way := coalesce(new.way, i.mode);
  if new.way = 'call' and not iv.consented(i.candidate_id, 'call') then raise exception 'no_call_consent'; end if;
  return new;
end $$;
```

```sql
create or replace function iv.set_speaker(p_interview uuid, p_client uuid, p_speaker text) returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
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
  if not iv.consented(v_candidate, 'call') and exists (select 1 from iv.lines where interview_id = p_interview and client_id = p_client and way = 'call') then raise exception 'no_call_consent'; end if;
  update iv.lines set speaker = p_speaker, edited_by = iv.me() where interview_id = p_interview and client_id = p_client;
  if not found then raise exception 'not_found'; end if;
end $$;
```

**合併時要和 `swarm/I6` 最新的回復檔再對一次，以那邊審過的為準**，只把 `start_interview` 換成乙。寫這份時那邊還沒提交的版本留得更多：`consented`、`call_wording`、`consents_item_check` 也不退。兩種都驗過，套用、回復、再套用都一致。

- 建議用 `swarm/I6` 那一版：`consented` 留著，說明改版後舊的同意才不會又算數。
- 上面的 `later_first` 要看 `iv.invite_call(text)`，不能看 `iv.call_wording()`：後者回復後還在，會讓 0015、0014 永遠不能回復。那邊之後若連 `iv.invite_call` 也留著，要換一個回復後一定不在的。
- 還要確認：回復檔拿掉網站寫 `lines.way` 的權限，舊網頁也不會說這一句是怎麼收的，`check_line` 就照這一場現在的方式。所以線上會議換成面對面之後才補送的線上句子，仍然會當成面對面收下。
- 還要確認：回復後 `iv.invite_call_consent` 不在了，`iv.withdraw_for` 也不收 `call`，應徵者不能單獨撤回這一項，只能撤回逐字稿同意。

回復後和從來沒有套用過 0016 相比，剩下這些不同，都是刻意留的：`consents.wording`、`lines.way` 兩欄和它們的檢查、`consents_item_check`、`check_line`、`set_speaker`；用 `swarm/I6` 那一版再加 `consented`、`call_wording`。

## 其他互相影響的地方

### 1. 0011：營運函式碰到刪除中、刪完的公司

照原樣合併會有四個問題，都改在 0011（還沒有一起上線，不必另開編號）：

| 函式 | 原樣會怎樣 | 改法 |
|---|---|---|
| `iv.ops_refund` | 碰到「刪了才收到的錢」不會退（場次帳的規則擋得住），但原因不對：刪到一半時說付款資料不符，刪完之後說場次已經用掉 | `iv.pay_refund_why` 先看公司狀態，回 `refund_state` |
| `iv.ops_settle_refund` | `refunded-kept` 會把這種錢記成退款完成，但 `gone_open` 還在，`stuck` 一直列 | 是 `gone_open`，或 `closings` 有 `deleted_kept`（收下過），就丟 `refund_state` |
| `iv.ops_orders` | 用 `join` 找下單的人；公司刪完後那個人是空的，所以整張訂單查不到，留下來的付款紀錄等於看不見 | 改成 `left join` |
| `iv.ops_begin` | 沒有「處理刪了才收到的錢」這個動作，營運叫 `iv.pay_close_deleted` 不會留操作紀錄 | 動作加 `close-deleted` |
| `iv.ops_set_company` | 不能把刪除中、刪完的公司改回來，丟 `company_deleted`。這是對的，不用改 | |

`iv.pay_refund_why` 整個換成：

```sql
create function iv.pay_refund_why(p_order uuid, p_now timestamptz) returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare o iv.pay_orders; v_pending bigint; v_used bigint; v_before bigint;
begin
  select * into o from iv.pay_orders where id = p_order;
  if not found then return 'not_found'; end if;
  -- 公司開始刪之後不再自動退：場次帳正在刪或已經沒有了。錢由人到綠界後台處理
  if o.status <> 'paid' or exists (select 1 from iv.tenants where id = o.tenant_id and status in ('deleting', 'deleted')) then return 'refund_state'; end if;
  if (p_now < o.paid_at + interval '168 hours') is not true then return 'refund_late'; end if;
  v_pending := iv.pending(o.tenant_id);
  select v_pending - coalesce(sum(l.amount) filter (where l.kind = 'use'), 0),
      coalesce(sum(l.amount) filter (where l.kind <> 'use' and (l.order_id is null or (p.paid_at, p.id) < (o.paid_at, o.id))), 0)
    into v_used, v_before from iv.quota_ledger l left join iv.pay_orders p on p.id = l.order_id where l.tenant_id = o.tenant_id;
  if v_used > v_before or iv.balance(o.tenant_id) - v_pending < o.credits then return 'refund_used'; end if;
  return null;
end $$;
```

`iv.ops_settle_refund`，在 `v_paid := o.status = 'paid';` 前面加：

```sql
  -- 公司刪了才收到的錢（0015）只能用 close-deleted 結：這裡會記成退款完成，卻一直留在 stuck。收下過的也一樣，這裡不會作廢發票。0015 還沒套用時沒有這一欄，是空的
  if (to_jsonb(o) ->> 'gone_open')::boolean or o.closings @> '[{"result": "deleted_kept"}]' then raise exception 'refund_state'; end if;
```

`swarm/G2-company` 的 0011 已經有自己的寫法，只擋了 `gone_open`，還要擋收下過的。那一行改成：

```sql
  if v_paid and ((to_jsonb(o) ->> 'gone_open')::boolean is true or o.closings @> '[{"result": "deleted_kept"}]' or (p_how = 'refunded' and not v_own)) then raise exception 'refund_state'; end if;
```

`iv.ops_orders`：

```sql
    from iv.pay_orders o join iv.tenants t on t.id = o.tenant_id left join iv.memberships m on m.tenant_id = o.tenant_id and m.account_id = o.created_by left join iv.pay_invoices v on v.order_id = o.id
```

`iv.ops_log` 的 `action` 檢查，和 `iv.ops_orders` 裡 `iv.ops_use` 的動作清單，都在 `'settle-refund'` 後面加 `'close-deleted'`。

`scripts/ops.ts` 加指令（和 `invoice-hand` 同一種寫法，`hand()` 會把理由接在最後）：

```ts
    case "close-deleted": {
      const at = moment(v);
      if (!ORDER.test(x) || !(y === "refunded" ? n === 2 : y === "kept" && n === 4 && /^[A-Z]{2}\d{8}$/.test(z) && at)) return null;
      return hand("close-deleted", y === "refunded" ? "退款完成（你已經在綠界後台確認錢退了；之前收下過的，那張發票也已經作廢）；沒有給過場次，所以不扣" : `收下這筆錢，發票 ${z}，${when(at!)}；不給場次`,
        "pay_close_deleted($1, $2, $3, $4, $5, now())", y === "refunded" ? [true, null, null] : [false, z, at]);
    }
```

收下（`kept`）之後才退款的，同一張訂單再執行一次 `refunded`：訂單變退款、發票變作廢，兩筆紀錄都留著；退過的再執行是 `refund_state`。它不會列在 `stuck`，要由人記得做。

同一個檔：說明文字加這一行；`STATUS` 加 `deleting: "刪除中"`、`deleted: "已刪除"`。`core/alert.ts` 的 `pay_stuck` 改成「退款或發票卡住，或公司刪除後才收到錢，要人處理」。

0011 之後如果也重寫 `iv.pay_note`（多記 `refund` 時間），和 0015 不衝突：0015 只叫它，沒有重寫。

### 2. 0015：匯出整家公司少了線上說明的版本

0016 讓一般的匯出多寫「第幾版線上面試說明」，`iv.leave_person` 沒有這一欄。`consents` 那一段改成下面這樣，0016 還沒套用、或回復之後都不會壞：

```sql
jsonb_build_object('item', x.item, 'granted', x.granted, 'at', iv.leave_time(x.at), 'version', n.version, 'wording', to_jsonb(x) -> 'wording')
```

### 3. 還原備份後，刪掉的公司會回來（要 G2 處理，這裡沒有改）

- `iv_restore.facts()` 的公司只記 `suspended`，不記 `deleting`、`deleted`。還原到刪除之前的備份，整家公司的個資會回來，而且沒有人知道要再刪一次。要加一種「公司已刪除」，補做時改回 `deleting`、補上 `leavings` 那一列，再由每天的排程刪完。補做好之前不能開放。
- 刪除公司會刪掉它的稽核。`facts()` 有幾種是從稽核算的，`iv_restore.known()` 也靠稽核的編號認資料庫，要確認剛好碰到被刪的那幾筆時不會誤判。

`swarm/G2-company` 的 `scripts/restore.ts` 的 `gone()` 還要改：現在一筆訂單只補「退了」或「收下」其中一個，而且補過一個就跳過。收下之後才退款的，會少一筆收下的紀錄與作廢的發票；備份停在收下之後、退款之前時，退款整個不會補。`restore.sql` 不用改，兩種紀錄都已經有。`read()` 分開回兩個欄位，再照順序補還沒有的：

```ts
    const read = async () => (await q("select status, gone_open, closings @> '[{\"result\": \"deleted_kept\"}]' as kept, closings @> '[{\"result\": \"deleted_refunded\"}]' as refunded from iv.pay_orders where trade_no = $1 for no key update", [no]))[0];
    // …中間記成收到那一段不變；原本從 if (o?.handled) 到這個迴圈結束換成：
    if (o?.refunded) continue;
    if (!o?.gone_open && !o?.kept) { problems.push({ code: "gone_by_hand", id: no }); continue; }
    const back = mine("gone_refunded").find((y) => y.id === no), kept = mine("gone_kept").find((y) => y.id.startsWith(`${no}:`));
    if (kept && !o.kept) {
      await q("select iv.pay_close_deleted($1, false, $2, timestamptz 'epoch' + $3::text::bigint * interval '1 microsecond', $4, $5::text::timestamptz)", [no, ...kept.id.split(":").slice(1), WHY, kept.at]);
      done.gone_kept = (done.gone_kept ?? 0) + 1;
    }
    if (back) {
      await q("select iv.pay_close_deleted($1, true, null, null, $2, $3::text::timestamptz)", [no, WHY, back.at]);
      done.gone_refunded = (done.gone_refunded ?? 0) + 1;
    }
```

這一段只對過程式，還沒有跑過；合併時要補一條「收下之後才退款」的還原檢查。

### 4. 網站的檔（不是資料庫）

- `app/leave/sweep/route.ts` 的 `maxDuration` 已經是 200（做 150 秒，加最後一批 25 秒與寄通知 15 秒）。`app/pay/sweep/route.ts` 在營運工具那邊也改成 200；合併前 `tests/leave.test.ts` 比兩邊的那一項會失敗，合併後就會過。
- `app/leave/sweep/route.ts` 有公司刪不動時只印在伺服器紀錄，沒有進錯誤通知。要叫 `core/alert.ts` 的 `tell("other")`（`sweep_stopped` 的說明是付款排程，不能借用），結束時和另外兩個排程一樣 `await flush()`。
- 合併時會衝突的檔：`core/errors.ts`（兩邊的句子都留）、`app/candidates/[id]/page.tsx`（匯入兩邊都留，含 `aiStopped`）、`tests/isolation.test.ts`（函式清單合併）、`.env.example`、`CONTRACT.md`。
- 營運工具那邊如果還留著 `tests/ops/0011_ops.sql`（還沒套用的提案），檢查會先用它：上面 0011 的改動兩份都要有，或套用後把提案拿掉。
- `tests/ops-db.test.ts` 與 `tests/isolation.test.ts` 的 `iv_ops` 函式清單要加 `pay_close_deleted`。

## 比對過、沒有衝突的

- 重寫的函式：除了 `start_interview`，這四個檔沒有兩個檔重寫同一個函式。`iv.keep_payment`、`iv.pay_paid`、`iv.pay_stuck`、`iv.check_standard`、`iv.check_skill`、`iv.check_notice`、`iv.keep_lead` 只有 0015 重寫；`iv.consented`、`iv.withdraw_for`、`iv.check_line`、`iv.set_speaker` 只有 0016；`iv.ai_on`、`iv.pay_refund_block`、`iv.pay_refund` 只有 0011。
- `iv.log_change`：最後一版在 0002，這四個檔都只使用、沒有重寫。資料庫裡沒有 `iv.requests_due`、`iv.can_decide` 這兩個函式。
- `iv.signup_open`：0015 拿掉 `(text)`，換成 `(text, text)`，舊的叫法照樣能用；回復時換回來，權限一樣。0011 停止註冊是另外的觸發器，兩版都擋得住。
- 觸發器：`iv.tenants` 上 0011 的 `check_signup_switch`（新增）、0013 的 `revoke_devices`（改狀態）、0015 的 `keep_deleted`（刪除中之後）各管各的。`iv.consents` 的 `note_call` 只管新增，刪公司時不會叫到。
- 刪除公司：0011 的三張表沒有 `tenant_id`，不會跟著刪。`ops_log` 會留著公司代號與帳號代號，沒有姓名、Email 或統編。
