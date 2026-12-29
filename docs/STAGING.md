# 測試環境：從零到可用（Vercel＋Neon）

狀態：只準備好，還沒有建立任何雲端資源。灰底的指令由 `node tests/staging-verify.ts` 在本機照走（本機 Postgres 代替 Neon、`next start` 代替 Vercel）；標了「雲端」的本機走不了。約定以 `CONTRACT.md`「測試環境」為準。

- 只放虛構資料，不接正式資料庫，不用正式的任何一把密鑰。不綁付費方案。
- 只新增三樣（另外有一個跑完測試就刪的 Neon 專案 `opensaid-verify`）：Neon 專案 `opensaid-staging`、Vercel 專案 `opensaid-staging`、一個 Google OAuth 用戶端。名稱已經有人用就停手，不覆蓋。
- 一律部署成 Vercel 的**預覽**（`VERCEL_ENV=preview`），不是 Production。所以：

| | 測試環境 | 正式 |
|---|---|---|
| 說明與條款 | 建置時換成虛構文字，畫面看得出是虛構的 | 只用核准過的，沒有就誰都不能用 |
| 寄信 | **不寄**。註冊頁說還沒開放，錯誤通知只記次數 | 設好才寄 |
| 公司 | 由指令開兩家虛構公司 | 自己註冊 |
| 付款 | 不設就是還沒開放；要測只能用綠界測試金鑰 | 只能用正式金鑰 |
| AI | 不設就是手動 | 設了才有，照用量付費 |

## 只有負責人能做的事

1. 同意開 Neon 與 Vercel 的專案，並說「可以部署到測試環境」：這是第一次放上網路。
2. 確認 Vercel 方案：免費的 Hobby 只限個人、非商業用途，公司的產品可能要 Pro（付費）。以當時的官方條款為準。
3. 在瀏覽器登入 Neon、Vercel、Google Cloud Console。
4. 決定誰能看：Vercel 的 Deployment Protection 開著時，只有專案成員看得到；應徵者連結給別人試時要另外放行。

## 步驟

先 `git status` 確認沒有改到一半的檔，`npm ci`（Node 24）。在自己電腦的 repo 根目錄、同一個視窗執行，第一行先打 `unset HISTFILE`，這個視窗打過的密碼才不會存進指令紀錄。`<…>` 換成自己的，外面的單引號要留著：連線字串裡的 `&` 沒有引號會把指令切斷。連線字串只放在這個視窗的環境變數，不貼到聊天、不寫進 `.env.local`。

### 1. Neon（雲端）

1. New Project：名稱 `opensaid-staging`、Postgres 16 以上、地區選新加坡。
2. Databases → New database：名稱 `opensaid_staging`，擁有者用預設的那一個。`setup` 只收名稱裡有 `staging` 的，貼錯成正式的會停手。
3. Connection string：選 `opensaid_staging`，**關掉** Connection pooling（主機第一段沒有 `-pooler`），帳號是資料庫擁有者。只複製到下面的環境變數。
4. 不要在後台或用 API 建角色：那樣建的會跳過公司隔離。全部由下面的指令用 SQL 建。

### 2. 套用資料庫檔案

第一行只列出會套用哪些；看過主機名再打第二行。照檔名順序，一個檔一個交易，中途失敗改好再打一次，從那一個接著做。

```sh 資料庫
export MIGRATE_DATABASE_URL='<測試資料庫的直接網址>'
node scripts/migrate.ts
node scripts/migrate.ts --yes <測試資料庫的主機名>
```

- **已經有網站在跑、只是更新時：一定先套用，再部署新程式。** 目前到 `0023_role_notices.sql`。順序反了，新程式找不到新的函式：少了 0023，首頁、職缺頁、成員頁打不開；少了 0022，沒有人能註冊；少了 0021，剛登入的人整站打不開；少了 0020，AI 全部停用，在兩家同名公司的人也整站打不開。先套用沒關係，舊程式配新資料庫照常能登入、登出和使用，不會有人被登出。換好之後，舊的部署不能再公開連得到（Vercel 的部署保護要開著，或刪掉）：舊程式不知道誰已經登出，被複製走的登入在那裡還能用。
- **退回時相反：先換回舊程式，確認網站正常，再決定要不要執行回復檔。** 0020 到 0023 留著不影響舊程式，通常不用回復；真的要回復，編號大的先（先 `0023`，再 `0022`、`0021`、`0020`），各自一個交易，再拿掉 `public.migrations` 那一列。程式還是新版時不能回復，不然整站打不開（0022 是沒有人能註冊，0023 是首頁、職缺頁、成員頁打不開）。換回舊程式後不會有人被登出，但登出前被複製走的登入，到期（最久 12 小時）之前又能用。

### 2 之後、部署之前：在 Neon 上跑隔離與並行測試（雲端）

專案規定部署前一定要跑過。**要用另一個 Neon 專案**（例如 `opensaid-verify`），不能和測試環境或正式的同一個：它會在那台伺服器上開、刪資料庫與 `iv_*` 帳號。給它一個空的資料庫，用擁有者的直接網址。全過而且沒有略過才印 `VERIFY cases=N`；沒看到這一行就不要往下做。跑完把那個專案刪掉。

```sh 雲端
export TEST_DATABASE_URL='<另一個專案的直接網址>'
node tests/remote-verify.ts
```

### 3. 開登入帳號、虛構公司與設定檔

```sh 設定
export STAGING_DATABASE_URL='<測試資料庫的直接網址>'
export STAGING_SITE='<測試網站的網址>'
export STAGING_EMAILS='<測試用的 Google 帳號>'
node scripts/staging.ts setup --yes <測試資料庫的主機名> <設定檔>
```

- `STAGING_SITE` 是之後要用的固定網址，例如 `https://opensaid-staging.vercel.app`，結尾沒有斜線。
- `STAGING_EMAILS` 用逗號分開，最多四個，依序是甲公司的管理員（也能招募）、招募負責人、面試官、第二位面試官；第一個也是乙公司的管理員。不設也可以。沒給的用 `example.com` 的假信箱補上，那些人登入不了。只有自己的測試帳號，不要用同事或客戶的。
- 開四個只屬於一個群組的登入：網站 `iv_app`、收款 `iv_pay`、排程 `iv_job`、營運 `iv_ops`。密碼隨機，只寫進檔案，不顯示。
- 每家公司 20 場試用。
- 會寫兩個檔，只有自己讀得到：`<設定檔>` 給網站用；`<設定檔>.ops` 只有營運的連線，**不能放進網站**。檔名要是 `.env` 開頭，git 才不會收。
- 不見了就換一個檔名再打一次：密碼和密鑰全部換新，公司與成員照舊、不會重開，刪掉的也不會回來；換了 `STAGING_EMAILS` 也不會改原本的成員，要改就用管理員在成員頁加。舊的馬上失效，要再做第 4、6 步。
- 資料庫名稱裡沒有 `staging`，或有不是它開的公司，就停手。第 2 步的 `migrate.ts` 分不出測試與正式：主機名從 Neon 後台那個專案的頁面抄，不要從剛貼的網址抄。

### 4. Vercel（雲端）

1. `npx vercel link`：建新專案 `opensaid-staging`。**不要**連 GitHub，不然推到 `main` 會自動部署成 Production。
2. 專案設定：
   - Build Command 改成 `node scripts/staging.ts build`。它在 Production 會拒絕，所以不會把虛構的條款放上正式網站。
   - Node.js 24。Functions 的地區選新加坡，和 Neon 同一區。
   - Functions 最長時間要有 200 秒（`/pay/sweep`、`/leave/sweep` 自己寫了）；方案不給就先縮短再部署。
   - 打開「Automatically expose System Environment Variables」，不要自己填 `VERCEL_ENV`。
   - Deployment Protection 保持開著；在 Protection Bypass for Automation 產生一把，給第 7 步用。
3. Environment Variables 用 Import `.env` 匯入 `<設定檔>`，**只勾 Preview**，不勾 Production 與 Development。匯入後把 `<設定檔>` 留到第 7 步驗完再刪。

### 5. 建置

本機先建一次，過了才部署：

```sh 建置
node scripts/staging.ts build
```

### 6. 部署（雲端）

```sh 雲端
npx vercel deploy --target=preview
npx vercel alias set <剛部署的網址> <測試網站的主機名>
```

- **第一次很可能失敗，說 `not_preview`**：新專案的第一次部署，Vercel 一律算 Production，加了 `--target=preview` 也一樣。那時什麼都沒放上去。同一行再打一次，看它寫 Preview；第二次還是 Production 就停手，不要改 Build Command 繞過。
- 部署好之後，到 Vercel 那次部署的 Source 頁看一次：不能有任何 `.env` 開頭的檔。有的話刪掉那次部署，再跑一次第 3 步換掉全部密碼。
- 設 alias 說名稱已經被用掉：換一個網址，用新的 `STAGING_SITE` 重做第 3 步（換檔名）與匯入。
- **馬上用無痕視窗打開固定網址**：應該先看到 Vercel 的登入，看不到內容。直接看得到登入頁，代表 Protection 沒有蓋到這個網址，所有人都打得開：先 `npx vercel alias rm <測試網站的主機名>`，由負責人決定要不要公開。

Google Cloud Console（要測登入才做；沒有它，誰都登入不了）：
1. Google Auth Platform → Audience 維持 Testing，把 `STAGING_EMAILS` 的帳號加進 Test users。
2. Clients → Create client → Web application，名稱 `opensaid-staging`。
3. Authorized redirect URIs 填 `<測試網站的網址>/api/google/callback`。
4. 用 `npx vercel env add AUTH_GOOGLE_CLIENT_ID preview`、`npx vercel env add AUTH_GOOGLE_CLIENT_SECRET preview`，出現提示時貼上。再部署一次、再設一次 alias。

### 7. 驗

Deployment Protection 開著時，先設 `STAGING_BYPASS`（第 4 步那一把）；這一行不要貼到別的地方。

```sh 驗
node scripts/staging.ts check <設定檔>
```

它查：登入頁打得開、有安全規則的標頭；條款是虛構的那一份；註冊說還沒開放；四個排程用對的密鑰是 200、用別的是 401。全過才印 `STAGING ok`。再用眼睛做一遍：

1. 用管理員登入 → 同意虛構條款 → 看到甲公司的職缺。登出，用招募負責人登入，開職缺、定案標準、加虛構應徵者、發連結。
2. 無痕視窗打開應徵者連結（Protection 開著時先放行那個網址），同意、撤回。
3. 面試、兩人評分、比較、結案。乙公司看不到甲公司的任何東西。
4. 用甲公司管理員要求刪除公司，再取消。

營運工具：

```sh 營運
export OPS_DATABASE_URL='<設定檔.ops 裡的網址>'
node scripts/ops.ts status
```

### 8. 收尾

把 `<設定檔>`、`<設定檔>.ops` 移到垃圾桶，關掉這個視窗。`git status` 要是乾淨的：`core/legal-text.ts` 有變就 `git checkout core/legal-text.ts`，虛構的條款留著，下次從這裡部署正式網站就會用到它。

## 設定名稱

`setup` 寫進設定檔的：`AUTH_SECRET`、`DATABASE_URL`、`PAY_DATABASE_URL`、`JOB_DATABASE_URL`、`PUBLIC_BASE_URL`、`CRON_SECRET`、`JOB_CRON_SECRET`、`SIGNUP_CRON_SECRET`、`LEAVE_CRON_SECRET`、`LEAVE_MARK_KEY`。每一把密鑰都不同。

| 自己加的 | 什麼時候 |
|---|---|
| `AUTH_GOOGLE_CLIENT_ID`、`AUTH_GOOGLE_CLIENT_SECRET` | 要登入就要（第 6 步） |
| `ECPAY_MODE=test` 與其他 `ECPAY_…` | 要測付款才加，只能用綠界公開的測試商店，見 `docs/ecpay-stage.md`。綠界的通知要進得來，`/pay/notify` 得放行 Protection |
| `PAY_SALES=off` | 付款測到一半要停賣 |
| `OPENSAID_CALL=on` | 核定線上會議的說明之後才開 |
| `ANTHROPIC_API_KEY` | 照用量付費，負責人同意才放 |
| `LEAVE_KEEP_YEARS` | 要測刪除付款紀錄才設；空白就一筆都不刪 |

不設：`DEV_LOGIN`、`IV_FAKE_AI`、`IV_FAKE_LEGAL`（正式建置不理會）、`MAIL_KEY`、`MAIL_FROM`、`ALERT_TO`、`CLAIM_EMAIL`（預覽不寄信）、`VERCEL_ENV`（平台給）、`MIGRATE_`、`STAGING_`、`OPS_`、`RESTORE_`、`JOURNAL_DATABASE_URL`（只在自己電腦）。每一個的意思見 `.env.example`。

## 排程

測試環境不接自動排程，要試時手動叫：第 7 步的 `check` 每個都會叫一次。`/pay/sweep` 超過 60 分鐘沒叫就不能下單，測付款前先 `check` 一次。要長期開著時，照 `CONTRACT.md`「上線要做：排程」的四列接排程服務；每 10 分鐘叫一次會讓 Neon 一直醒著，先看免費額度。

## 寄信

預覽一定不寄，也不要為了試信把它改成 Production：那會連帶要求正式的付款金鑰與核准過的條款。寄信與錯誤通知在正式網站開放前，照 `CONTRACT.md`「寄信服務」的「上線要做」試。

## 出錯怎麼退回

| 哪裡 | 怎麼看出來 | 怎麼退 |
|---|---|---|
| 第 2 步 | `沒有做（代碼）` | 那一個檔已經自己取消，前面的留著。改好再打一次；還沒放資料時，直接刪掉 Neon 專案重來最快 |
| 第 2 步 | 說另一個人正在套用，但沒有別人在跑 | 上次跑到一半電腦睡眠或換了網路，舊的連線還佔著。等約 5 分鐘再打一次；還是一樣，就到 Neon 後台重新啟動那個運算節點（重新啟動這個做法還沒試過） |
| 第 3 步 | `沒有做（代碼）` | 整個取消、不留檔案。照說明改好再打 |
| 建置 | `next build` 失敗，或說 `not_preview` | 什麼都沒部署。`not_preview` 是部署到 Production 了，見第 6 步 |
| 部署後網站壞了 | `check` 沒過、頁面 500 | `npx vercel alias set <上一個好的網址> <測試網站的主機名>`，馬上換回去 |
| 設定錯 | 平台記錄有 `[db]`、`[pay]`、`[legal]`、`[leave]`、`[closing]`、`[signup]` 加變數名稱 | 改那一個變數，再部署、再設 alias。改設定不會影響已經部署的 |
| 新的 SQL 檔套壞了 | 網站 500，新的檔已經套用 | 先換回舊網站，再由資料庫擁有者執行 `db/rollback/` 同名的檔，並拿掉 `public.migrations` 那一列；或在 Neon 還原到套用之前。只有虛構資料，也可以整個重來 |

## 全部拆掉

1. Vercel 刪掉 `opensaid-staging` 專案。2. Neon 刪掉 `opensaid-staging` 專案。3. Google Cloud Console 刪掉 `opensaid-staging` 用戶端。都只有虛構資料，救不回來；刪之前核對名稱，由負責人做或明確同意後才做。
