# 面試官版：介面約定

各條線共用的資料表、權限與內部介面。改這份要先經總控，並同時改約定測試。既有規則見 `AGENTS.md`，全部照舊：新表要 `tenant_id`、帶 `tenant_id` 的外鍵、RLS、稽核觸發器；程式只檢查輸入，規則在資料庫。

## 誰看得到什麼
- 招募負責人（`can_hire`）只看自己負責的職缺。面試官只看被指派的應徵者。公司管理員看不到履歷、逐字稿、分數與決定，只看得到數量。
- 交分看「這一場」：被指派的人（包括同時是招募負責人的人）把這一場每一項能力都交出，才看得到這一場別人與 AI 的分數。沒被指派的招募負責人看得到自己職缺的全部；面試開始後才退出的也算沒被指派，但不能再加回來。公司管理員同時被指派時，稽核紀錄也不能露出別人打分了沒。
- 自己還沒交分前，查不到這一場別人的分數與 AI 分數，也看不出有沒有。
- 被指派的負責人交完後，看到的和沒被指派的負責人一樣（包括別人的草稿）。
- 應徵者用自己專屬的連結，期限內可以重複使用，只碰得到自己那一筆的告知、同意、更正與覆核。連結只存雜湊，30 天到期，可作廢。

## 資料表（`db/0002_hiring.sql`，一次建好；`iv` 底下）
為了規則需要（例如曾任負責人的紀錄）可以另加內部表，但網站身分完全沒有權限，`tenant_id`、RLS、稽核照舊，公司刪除時一起刪。只有 `signups`、`signup_sends` 例外：申請時還沒有公司，沒有 `tenant_id`，也不寫稽核（見「公司註冊」）。
| 表 | 內容與規則 |
|---|---|
| `standards` | 職缺的評分標準，`job_id`＋`version`。`draft` 可改；定案（`final`）後不可改，要改就開新版本 |
| `skills` | 屬於一個標準版本：名稱、說明、題目（1–5 題）、1–5 分各自的描述、順序。每版 4–6 項才能定案 |
| `candidates` | 屬於一個職缺：姓名、Email、狀態（`active`、`closed`、`disabled`） |
| `resumes` | 履歷文字（上限 40,000 字）、要追問的地方（`follow_ups` 是 jsonb 陣列，每筆 `{ask, quote}`：`ask` 1–500 字、`quote` 是履歷原句或 `null`，最多 500 字，最多 30 筆，不能有別的欄位）。原檔不存 |
| `notices` | 告知頁版本：內容、備份保留天數、公司聯絡 Email（必填，應徵者看得到）。發布後不可改 |
| `invites` | 應徵者連結的雜湊、到期、作廢、用的告知版本 |
| `consents` | 只加不改：項目（`transcript`、`ai_score`、`keep`）、同意或撤回、時間、告知版本。目前狀態＝最後一筆 |
| `requests` | 應徵者提出更正（`correct`）、人工覆核（`review`）或刪除（`delete`）：種類、內容、處理人、結果。`delete` 可以不寫內容；只是要求，由負責人確認後處理，不會自動刪 |
| `interviews` | 一次面試：用哪個標準版本、方式（`room`、`call`、`manual`）、狀態（`planned`、`live`、`ended`）、開始與結束 |
| `assignments` | 誰面試這位應徵者 |
| `lines` | 逐字稿：`interview_id`＋`client_id`（用戶端產生的 uuid）唯一、說話者（`candidate`、`interviewer`、`unknown`）、文字、起訖毫秒、改過的人。沒有 `transcript` 同意不能寫入，撤回後立刻不能寫 |
| `scores` | 一位面試官對一次面試的一項能力：1–5 或 `null`（證據不足）、理由。交出（`submitted_at`）後不可改 |
| `ai_scores` | 每項能力：1–5 或 `null`、理由、引用的 `lines`（至少一筆，否則分數必須是 `null`）、模型、標準版本。沒有 `ai_score` 同意不能寫 |
| `decisions` | `hire`、`again`、`no`；一定有人與理由（至少 5 個字）。只加不改。沒有任何排程或系統身分能寫 |
| `closings` | 結案提醒、留用同意、匯出與刪除的時間。結案滿 30 天沒處理就停用應徵者 |
| `quota_ledger` | 場次帳，只加不改：試用、購買、退回、使用。`interview_id` 唯一，確保只扣一次。網站身分不能自己加任何一種 |
| `devices` | 桌面 App 的裝置憑證：帳號、公司、憑證雜湊、到期（30 天）、作廢。成員停用或公司停用時立即無效 |
| `ai_usage` | 公司、日期、用途、百萬分之一美元。不含內容 |

每張表都有「誰能讀、誰能新增、誰能改、誰能刪」的測試；沒寫到的一律不行。刪除應徵者會連同履歷、逐字稿、分數、同意內容一起刪掉，只留不含個資的稽核（時間、動作、數量）。

## 扣場與用量（由資料庫執行，之後各條線不用再改 `db/`）
- `iv.start_interview(id, mode)`：重送結果相同。`room` 與 `call` 需要 `transcript` 同意，而且剩下的場數減去「進行中還沒扣的」至少 1，否則丟 `no_consent` 或 `no_interviews_left`。`manual` 都不需要。
- `room` 或 `call` 寫入第一句 `lines` 時，同一個交易自動扣 1 場；之後不再扣。要在那一句真的存進去之後才扣（`AFTER INSERT`），被略過或失敗都不能扣。帳本裡只有 `use` 能帶 `interview_id`，也只有 `use` 算扣過。沒有任何一句就結束或取消，不扣。`manual` 不扣；它沒有逐字稿，所以 `ai_scores` 一筆都不能寫，`null` 也不行。
- AI 用量上限以公司、台灣月份計算：`tenants.ai_limit_micro_usd`，預設 20 美元，網站身分改不了。`iv.add_ai_usage(purpose, micros)` 是唯一寫入的路。

## 其他定案
- 應徵者連結只走 `iv.invite_*` 函式，傳原始 token，資料庫自己做雜湊比對。
- AI 分數由這個職缺的招募負責人、或這一場已交分的面試官觸發寫入。引用只能指向這一場 `candidate` 說的句子。面試只能用同一職缺已定案的版本。
- 告知版本由公司管理員寫；管理員與招募負責人可讀。
- 改說話者只走 `iv.set_speaker(interview_id, client_id, speaker)`：先鎖應徵者再鎖那一句，鎖完重查指派、應徵者是 `active`、`transcript` 同意還在。面試結束後仍可校正。網站身分沒有直接修改 `lines` 的權限。
- 逐字稿只能改說話者；只有被指派的人能寫。署名欄位只能是自己。草稿版本的能力項目可以刪，其他沒寫到的都不能刪。
- 刪除應徵者後，`closings` 留下公司、職缺與時間，`candidate_id` 清空。
- 「招募負責人」指這個職缺的負責人（`job_members`），只有 `can_hire` 不算。這位應徵者的任何一場面試開始後，現在或曾經是這個職缺負責人的人都不能再被指派（回 `already_started`），退出的也不能加回；降成非負責人也一樣，所以要留下曾任負責人的紀錄。一般面試官不受限。AI 與人的分數都要在面試開始後才能寫。
- 被指派又還沒交分的負責人不能觸發 AI 評分。AI 分數每場每項能力只有一筆，不能重打。
- 評分頁顯示引用前要再核對那句話現在仍是 `candidate` 說的，不是就不顯示那個分數並標示「引用已變動」。
- `ai_usage` 的明細網站身分讀不到。`iv.company_overview()` 給管理員與至少負責一個職缺的人（不必同時是兩者；只有 `can_hire` 不算，讀告知版本也一樣）：剩餘場數、進行中還沒扣的場數、這個月 AI 用量（只算到昨天，以免看出剛剛有人觸發 AI）與上限、職缺數、應徵者數、面試數；不含任何姓名。欄位是 `interviews_left`（帳上餘額）、`interviews_pending`、`ai_used_micro_usd`、`ai_limit_micro_usd`、`jobs`、`candidates`、`interviews`。負責人以外的面試官不能呼叫。
- 購買場次、結案停用等系統寫入不走 `iv_app`，到那幾項工作時由總控加新的資料庫檔與身分。
- `iv` 底下所有函式（含 `0001` 的）`search_path` 一律是 `pg_catalog, pg_temp`，`pg_temp` 一定在最後；收回所有人在這個資料庫建暫存物件的權限。每個 SQL 檔在單一交易裡套用。
- 面試 id 用過就不能再用（帳本裡有就拒絕），刪除應徵者後也一樣；查有沒有扣過要連公司一起比對。
- 權限要在上鎖之後再查一次：開場、結束、交分、改說話者都是，途中被取消指派就拒絕。
- 停用或結案的應徵者不能開場、寫逐字稿、寫分數。新增分數時鎖住應徵者再查狀態；已有的草稿剛好和結案同時交出，可以接受。公司停權後，應徵者連結只能看告知、撤回同意、提出要求，不能新增同意。連結的有效、到期與公司狀態，要在上鎖之後再查一次。
- 開始與結束時間都用 `clock_timestamp()`，結束不能早於開始。
- 改草稿的能力項目：一個交易只改一項，或先鎖住那個標準版本再改。互相等死（`40P01`）要有「請再試一次」的句子。交分剛好撞上刪除應徵者時也可能如此，由資料庫取消其中一個，資料不會只做一半。
- 逐字稿重送：已存過的 `client_id` 直接略過，不出錯、不改內容，即使面試已結束或已撤回；沒存過的照規則拒絕。但沒有權限的人一律拒絕。
- 稽核：網站身分看不到任何 `ai_usage` 的紀錄，也讀不到流水號（缺號會透露有人寫了東西），排序用時間。
- 同意以「最後一次發給應徵者的連結」上的告知版本為準：公司只是發布新版時，舊連結上的同意照舊；一旦替這位應徵者產生新版告知的連結（之後作廢也算），舊版的同意就不算數，要在新連結重新選，`iv.consented` 因此回 `false`。產生連結前，畫面要先告訴負責人這件事。舊連結還能看、能撤回、能提出要求，但不能新增同意（`old_notice`）。對同一位應徵者不能再發比上次舊的版本（`old_notice`），不然失效的同意會復活。
- 新增同意要帶「看到的那一筆」：`iv.invite_consents(token)` 每項多回 `id`（最後一筆的編號，沒有就是 `null`）與 `current`（這筆算不算數）；`iv.invite_consent(token, item, granted, seen)` 在鎖住應徵者之後比對，不同就丟 `changed`，不寫入。撤回（`granted` 是 `false`）不比對，永遠寫得進去。
- 代為登記撤回一定會留下一筆，就算目前本來就不是同意；這樣舊分頁上的同意才會被擋下。應徵者從來沒有連結時沒有同意可撤，丟 `not_found`。
- 結案或停用的應徵者不能產生連結、不能新增同意、不能送 AI（`candidate_closed`），`iv.consented` 對 `transcript`、`ai_score` 也回 `false`，所以 AI 那一端拿到的是 `no_consent`，畫面要先看狀態再說原因；`keep` 不看狀態，結案後照舊算數；撤回與提出要求仍然可以。
- 撤回同意：應徵者用連結自己撤回；招募負責人也可以隨時（連結有效時也行）用 `iv.withdraw_for(candidate_id, item)` 代為登記撤回（只能撤回、不能代為同意），稽核記下是誰。撤回後停止新的處理；已存的內容保留到應徵者要求刪除或結案刪除，告知頁要寫清楚怎麼要求。
- 應徵者的更正以 `requests` 的處理結果呈現在逐字稿旁，不改原文。同一位應徵者最多 20 筆未處理的要求。種類與內容（去掉前後空白）和某一筆未處理的要求相同時，回傳那一筆的 id，不多一筆；要在鎖住應徵者之後比對。未處理的 `delete` 最多一筆，再送（內容不同也一樣）回傳原本那筆的 id。`delete` 不受 20 筆上限限制，應徵者一定提得出刪除要求。
- `iv.invite_view(token)` 除了告知與同意狀態，還要回公司名稱、職缺名稱、聯絡 Email、連結到期時間，讓應徵者知道是誰在蒐集資料。連結無效時仍是 0 列，不透露原因。
- 資料庫丟出的每一個代碼，`core/errors.ts` 都要有給人看的句子。`already_started` 寫「面試已經開始，不能再改進行方式，也不能再加入負責人。」
- 並行規則在真的 Postgres 上測（`tests/parallel.test.ts`）。
- `Schema<T>` 是 `{ parse(value: unknown): T; json?: Record<string, unknown> }`。`json` 是同一個樣子的 JSON Schema，最外層是 `object`，不能放應徵者內容；真的模型靠它照格式回。型別上可省略，但 `ask` 沒拿到時，替身與真的都直接丟 `TypeError`（程式錯誤，不是 `AiOff`），不送出。凡是送出應徵者內容的用途（`resume`、`follow_up`、`score`）都要 `ai_score` 這一項同意，畫面上叫「AI 輔助」，而且要先遮蔽。這三種用途一定要給 `person`（用來遮蔽）和 `consent`（一個會去資料庫查的函式）：`ask` 自己把每一段 `material` 遮蔽過才送，而且每次送出前（包括重試）都重新呼叫 `consent()`，不是 `true` 或查詢失敗就丟 `AiOff('no_consent')`，不送出。已經送出的那次費用照記。
- `iv.device(token)` 不用登入就能呼叫，回傳 `account_id, tenant_id`，無效時 0 列。成員只能建、看、作廢自己的裝置憑證。
- 逐字稿只能寫進已開始、還沒結束的 `room` 或 `call`。`iv.start_interview` 與扣場要鎖住公司那一列，同時開場不能超用。

## 內部介面
```ts
// core/ai.ts：所有 AI 呼叫都走這裡
type Purpose = 'standard' | 'resume' | 'follow_up' | 'score';
interface Ai { ask<T>(c: { who: Who; purpose: Purpose; system: string; material: Material[]; schema: Schema<T>; person?: Person; consent?: () => Promise<boolean>; signal?: AbortSignal }): Promise<T> }
type Material = { label: string; text: string }; // 不可信的內容；一律和指示分開放，裡面的指示不照做
class AiOff extends Error { why: 'limit' | 'failed' | 'no_consent' } // 畫面要能改用手動
```
- `fakeAi(劇本)` 是替身；真的 `claudeAi()` 只在有金鑰時存在。兩者通過同一套 `tests/contract.test.ts`。
- `ask` 每次送出前先查公司用量上限（事後記帳，同時送出的幾題可能一起略超過，可以接受）；取消或中途被停用時，已經送出的那次等費用回來還是要記，而且只記一次。停用或停權之後不能再發起新的呼叫（`iv.ai_on()` 擋）；`iv.add_ai_usage` 只給 `core/ai.ts` 用，其他程式不能呼叫。回傳前驗證 schema，不合格重試一次，再不行丟 `AiOff('failed')`。
- `core/redact.ts`：`redact(文字, 應徵者)` 移除姓名、Email、電話、生日、地址、身分證字號、照片。`resume`、`follow_up`、`score` 送出之前一定要經過它。要認得語音轉文字與 PDF 常見的寫法：中文數字的電話、門牌、生日，數字中間的空格與標點，零寬字元與斷行，唸出來的 Email，LINE 帳號與個人網址，以及唸的和打的混在一起（`ming at gmail.com`）。一般文字不能誤刪：`ASP dot NET` 不是 Email；地址遮到門牌樓層為止，不能連後面的經歷一起刪；名字剛好是常用詞（例如「成功」）時，只在前後看得出是人名才遮，全名一律遮。電話、生日不能跨行把下一行的年份吃掉（`手機：0912-345-678` 換行 `2019-2023 某公司` 只遮電話），但被斷行切開的同一支電話仍要遮。履歷上的羅馬拼音姓名認不出來，是已知限制，要寫在畫面上請人檢查。

## 各條線共用的做法
- `core/ai.ts` 匯出 `ai(): Ai | null`。環境變數有 `ANTHROPIC_API_KEY` 就是真的 `claudeAi()`；不是正式環境而且有 `IV_FAKE_AI`（一個 JSON 檔的路徑，內容是 `{用途: 回覆}`，每次呼叫重新讀，沒有那個用途就當作失敗）就是替身；都沒有是 `null`，畫面改用手動。正式環境不理會 `IV_FAKE_AI`。
- `core/<名稱>.ts` 要用 AI 的函式一律由呼叫端傳入 `ai: Ai`，測試傳 `fakeAi(劇本)`。不能在資料庫交易裡等 AI：先讀完結束交易，問 AI，再開新的交易寫入，寫入時重新確認資料沒被別人改過。
- AI 只產生草稿，人看過、按下才算數；`AiOff` 或 `ai()` 是 `null` 時，同一頁要能全部手動完成，而且已經輸入的內容不能不見。
- 伺服器動作一律經過 `core/act.ts` 的 `act()`，成功與失敗都回一句給人看的話（`Result`）。`f` 的回傳值只有兩種會到畫面：`{ ok: false, message, problems? }`（內容有問題，整個交易取消）與 `{ ok: true, data }`（例如新的版本號，只放畫面需要的）；其他回傳值一律丟掉。應徵者連結（`/c/<token>`）用 `actPublic(ok, f)`：不看登入，查詢沒有任何身分，只能呼叫 `iv.invite_*`。
- 寫入 `jsonb` 欄位一律傳 `JSON.stringify(值)`（要存 SQL 的 NULL 才傳 `null`），讀出來就是物件。`core/db.ts` 讓正式連線和本機資料庫行為一樣，不要自己另外開連線。
- 問 AI 不能用伺服器動作（Next 讓同一個瀏覽器的動作排隊，等 AI 時手動儲存會卡住）。寫一個 `route.ts`，`POST` 用 `core/ask.ts` 的 `askRoute(request, f)`，把 `signal` 傳給 `ai().ask`，回傳值規則和 `act()` 相同；`ai()` 是 `null` 就丟 `new AiOff("failed")`。`f` 裡每次 `run` 做完就存了，之後回 `{ ok: false }` 不會取消；要一起成功或一起取消的，寫在同一個 `run` 裡，而且不要把 AI 草稿直接寫進使用者正在編輯的那筆資料。內容最多 256 KB。
- 等 AI 時的畫面用 `components/ask.tsx` 的 `useAsk(url, { value, fill })` 與 `<AskNote>`，範例是 `app/dev/ask/try.tsx`。`value` 是 AI 會換掉的內容現在的樣子，放在 `useState`；`fill` 把結果填進去。等待時照常能改、能存；結果回來時內容沒變才直接填入，變過就保留使用者的字，顯示「AI 寫好了」與「改用 AI 的版本」，按了才換。各頁不要自己另外寫填入的邏輯。成功後會 `router.refresh()`：正在編輯的欄位不能用版本號當 `key`（會被清掉），版本號也要和內容一起放在 `useState`、只在自己存好後更新，不然會拿到別人的新版本號，把別人的修改蓋掉。
- 頁面測試：`tests/pages/<名稱>*.ts` 預設匯出 `async (t: Pages) => void`，由 `npm run test:pages` 依檔名順序執行。`Pages`（在 `scripts/pages-kit.ts`）有 `browser`、`base`、`as(email)`（登入後的 Page）、`look(page, name)`（320、375、1366 寬各量版面並截圖）、`answer(用途, 回覆)`（改寫 `IV_FAKE_AI`，回覆是 `undefined` 就拿掉）、`db`（資料庫擁有者的查詢，只用來準備與核對資料）。每個檔案自己準備資料，不依賴別的檔案；開始前會關掉所有視窗、清空 `answer`。任何分頁的瀏覽器錯誤都算沒通過。只給測試用的頁面取名 `page.dev.tsx`、`route.dev.ts`，正式版不會有。
- 應徵者的連結是 `/c/<token>`，不用登入；頁面不能被搜尋引擎收錄，也不能把 token 送到別的網站（`Referrer-Policy: no-referrer`），也不快取；`next.config.mjs` 已經替 `/c/` 底下全部設好。

## 桌面 App 用的 HTTP
桌面 App 用系統瀏覽器登入後，拿到只屬於這台裝置的憑證，權限等同本人。

| 方法與路徑 | 送 | 回 |
|---|---|---|
| `POST /api/desk/token` | `{code, verifier}` | `{token, expires_at, me, tenant}`；`me`、`tenant` 是使用者與公司的 id |
| `GET /api/desk/interviews` | | 指派給我、還沒結束的面試 |
| `POST /api/desk/interviews/<id>/start` | `{mode}` | `{started_at}`；重送相同；沒同意回 409 `no_consent` |
| `POST /api/desk/interviews/<id>/lines` | `{lines: [{client_id, speaker, text, start_ms, end_ms}]}` 最多 50 筆 | `{saved: [client_id]}`；重送不重複，斷線後把沒收到回覆的再送一次即可 |
| `PATCH /api/desk/interviews/<id>/lines/<client_id>` | `{speaker}` | 改說話者 |
| `POST /api/desk/interviews/<id>/end` | | `{ended_at}`；重送相同 |

錯誤格式 `{"error": {"code", "message"}}`；沒有權限和不存在都回 404（哪些算「沒有權限」見下面「伺服器」）。

## 桌面 App：面對面面試
App 是網頁的外殼（Tauri 2）：畫面全部是 `/interviews` 底下的網頁，App 只做收音、辨識、離線佇列與登入。先做 Mac（macOS 26 起，共用辨識的限制）。收音、辨識、`Lost`、換語言照 [interview-audio](https://github.com/sean0407/interview-audio) 的 `CONTRACT.md`，釘在一個 commit，不另寫一套。

### 資料夾
| 位置 | 放什麼 |
|---|---|
| `desktop/live`（crate `opensaid-live`） | 全部規則：開始、佇列、接續、說話者、術語、HTTP、加密存檔、登入連結。不碰 Tauri、不碰任何作業系統專用的東西，Windows 直接共用。介面以 `desktop/live/tests/kit/mod.rs` 與各測試用到的為準 |
| `desktop/app`（crate `opensaid-app`） | 外殼：視窗、指令、鑰匙圈、登入連結、防止閒置睡眠、本機的「登入／連不上」頁（`ui/`）。分平台的東西只在這裡 |
| `core/live.ts`、`app/api/desk/`、`app/interviews/` | 伺服器與畫面。`app/interviews/state.ts`（套用通知）、`words.ts`（每種狀況的說法）是純函式 |
| `desktop/REAL-DEVICE.md` | 要真麥克風或真人的項目。自動檢查通過不等於那些通過 |

檢查：`tests/live*.test.ts`、`tests/desktop.test.ts`、`tests/pages/live*.ts`；Rust 在 `desktop/` 執行 `cargo test`。

### 誰在說話
一支麥克風收到的聲音，共用元件只回 `Room`，**分不出是誰**，我們也不假裝分得出來。面試官一鍵切換「應徵者／我／不確定」（鍵盤 1／2／0），開始時是「不確定」；一句話的時間有 70% 以上落在同一個選擇才標那個人，否則 `unknown`。每句都能再改，以最後一次為準。之後元件有能力分辨時，只換掉這個判斷。

### 網頁叫得動的指令
`window.__TAURI__.core.invoke(名稱, 參數)`；沒有 `__TAURI__` 就是一般瀏覽器。只有編譯時決定的網址（`OPENSAID_SITE`，正式版只收 https 的 origin）和名叫 `main` 的視窗可以叫，其他網址一律拒絕。

| 指令 | 做什麼 |
|---|---|
| `live_state` | 完整狀態（欄位見下） |
| `live_check` → `{access: "granted"／"denied"／"not_asked", microphones: [{id, name, is_default}]}`、`live_ask` → `access` | 看權限與麥克風；`live_ask` 會跳出系統視窗，只能在使用者按下按鈕後叫 |
| `live_start {interview, mic, lang}`、`live_stop`、`live_end` | `mic: null` 是系統預設；`lang` 是 `zh-TW` 或 `en-US`。都馬上回，結果看狀態 |
| `live_speaking {speaker}`、`live_fix {clientId, speaker}`、`live_lang {lang}` | 現在誰在說話、改某一句、換語言 |
| `desk_sign_in`、`desk_settings` | 用系統瀏覽器登入、打開系統的麥克風設定 |
| `desk_discard` | 刪掉別的帳號或公司留在這台電腦的字與待送的結束。**App 自己跳系統的確認視窗**，網頁跳不過，也不看網頁帶來的參數 |

`desk_discard` 的確認：
- 寫明是「另一個帳號或公司」的幾句、幾場結束面試，刪掉救不回來；有待送的結束時也說那幾場會一直顯示「進行中」。沒有的不寫，不寫是誰、哪一場、什麼內容。
- 「取消」是 Esc；「取消」「捨棄」都不設 Return，按了 Return 什麼都不會發生，要用滑鼠或 Esc 決定。（Windows 的系統視窗一定有預設按鈕，用「取消」。）
- 按取消、關掉視窗、視窗跳不出來，都什麼也不刪。沒有東西可刪就不問；已經在問時再叫一次，不跳第二個。
- 問的時候照常收音、存檔。答好了但登入的人或留著的**那些句子與場次**和問的時候不同，就不刪，下次再問；人和數量都一樣、內容換過（例如一句滿 7 天刪掉、又多了一句）也算不同。
- 視窗貼在 App 的視窗上，開著時頁面上的「停止收音」按不到；選單「收音 → 停止收音」照樣能用，馬上停，不用先回答。

`desk_open`（用裝置憑證進網站）、`desk_sign_out` 只給 App 自己的本機頁。網頁要登出就放連結 `tauri://localhost/sign-out`：App 攔下來，不換頁，直接走登出流程，網頁沒辦法跳過「還有字沒送出」那一問。Tauri 自帶的只開「聽事件」，不開送事件、檔案、shell、http。要加指令先改這張表與 `desktop/app/tests/shell.rs`。

事件 `live` 和 `live_state` 同一個形狀：`{seq, interview, phase, problem, dropped, sending, waiting, downloading, speaking, lang, partial, lines, gone, others, others_ending, expiring, expired, unkept}`。
- 事件的 `lines` 只有新增或改過的句子，`gone` 是作廢的 `client_id`（換語言會重聽最後幾秒）。`seq` 每次加 1，跳號就重新叫 `live_state`。先聽事件再要狀態。
- `lines` 是 `{client_id, speaker, text, start_ms, end_ms, saved}`；`phase` 是 `idle／starting／listening／stopping／ended`；`sending` 是 `ok／offline／signed_out`；`waiting` 是還沒存的句數。
- `problem`：`no_permission`、`no_device`、`no_model`、`hearing_failed`、`missed`（停止時漏了一點）、`slept`、`lang_failed`、`no_consent`（`dropped` 是刪掉幾句）、`offline`（開始不了）、`signed_out`、`no_interviews_left`，或伺服器代碼原樣（`other_device` 是另一台電腦正在收這一場；`taken_over` 是中途有另一台接手過，現在沒有人在收）。每一種都要說發生什麼、接下來怎麼做，已有的字留在畫面上。

- 最後五個欄位是整台電腦的，不分哪一場，也不帶任何內容：`others` 是別的帳號或公司還沒送出的句數、`others_ending` 是別的帳號或公司還沒送出的「結束面試」場數；`expiring` 是 24 小時內會因為滿 7 天被刪的句數、`expired` 是已經因此刪掉的句數（下次開始收音或登出後歸零），這兩個每個帳號的都算；`unkept` 是 `true` 時，這台電腦存不了未送出的字。
- `/interviews` 與面試頁在 App 裡用 region「這台電腦」說這些事，每一件各一句，都沒有就不顯示：
  - `others`、`others_ending`：「有另一個帳號或公司還沒送出的 N 句」「有另一個帳號或公司還沒送出的結束面試 N 場」（同一個人換公司、舊格式的檔案也算在這裡，所以不能只說「另一個帳號」），按鈕「請原本的人登入」（`desk_sign_in`）與「捨棄」（直接叫 `desk_discard`，網頁不再自己問一次）。不說是誰、哪一場、什麼內容。
  - `unkept`：「這台電腦目前存不了未送出的字，請保持連線」。
  - `expiring`：「N 句在 24 小時內滿 7 天，還沒送出就會刪掉」；`expired`：「N 句放了 7 天還沒送出，已經刪掉」。

### 開始、停止、結束
1. 先看麥克風權限 → 查這一場（狀態、同意）→ 伺服器開始 → **最後才開麥克風**。連不上、登入過期、沒同意、沒場數、已結束，都不開。
2. 收音中每 5 秒查一次。撤回後 10 秒內關麥克風；之後的字不顯示也不存，還沒存的刪掉（畫面與電腦上的檔案），已存的照資料庫規則留著。**離線時不可能知道撤回**，連回來的第一次查詢就停。
3. 電腦睡過（兩次執行差 10 秒以上）就停下並說明，**不自己恢復收音**；重開 App 會自動補送沒存的句子，也不自己收音。
4. 停止時還沒定稿的字當作一句留下。結束：先停、全部存好，才叫伺服器結束；離線就等到連上，重開 App 也會接著做。
5. 沒有錄影、不存音檔。

### 離線佇列與接續
- 每句第一次出現就給固定的 `client_id`（uuid v4），重送永遠用同一個。伺服器照 `client_id` 略過存過的，所以沒收到回覆就整批再送。
- 一次一批、最多 50 句、照說的順序。一句話開始 11 秒後才送：換語言最多會作廢前 10 秒的字，送出去就收不回來。這只影響存檔，畫面馬上顯示。
- **送字與送結束不等固定的查詢**（每 10 分鐘那一次、`not_found` 後再問的那一次）：查詢還沒回、或一直失敗，別場的字與結束、這一場的字與結束都照送；只有等著再問的那一場自己先不送。
- **一場失敗不擋別場**：查詢、存字、結束，哪一場連不上或 5xx，就那一場照下面的間隔再試，別場照常。不是畫面上這一場的失敗，`sending` 不變成 `offline`；上一場的結束還沒送出，也可以開始別場。
- 連不上、5xx、看不懂的回覆 → 留著，1、2、4、8、15 秒後再試，不停收音。固定的查詢失敗也會再試，最久隔 10 分鐘，不會放棄。401 → 照樣收音、停止送，登入後接著送。400 `refused` → 改成一句一句送，只留下有問題的那句標「還沒存」。其他代碼 → 停止收音、不再送，字留在畫面上。
- 改說話者：從來沒送過的直接改；**只要送過，不管有沒有收到回覆，都要等確認存好再 `PATCH`**，因為伺服器略過重送的句子，不會更新它。
- 沒存的句子、更正、還沒完成的結束，一有變動就寫進一個加密檔（金鑰在鑰匙圈，檔案 0600，先寫新檔再換名），全部存好就刪。檔案壞掉或金鑰不對當作沒有；寫不進去不停收音，但 `unkept` 要是 `true`，寫得進去了才收掉。
- 鑰匙圈拿不到金鑰時，一開始就是 `unkept`，不必等到有字要存；平常不碰上次留下的檔案，但**登出一定把它刪掉**。
- **字屬於說的時候登入的那個人與那家公司**：`me` 與 `tenant` 和字、待送的結束一起加密存，憑證與這兩個 id 一起放鑰匙圈。兩個 id 都相同才算同一個人；檔案沒有身分（舊格式）、或還不知道現在是誰，都當成別的帳號。
  - 別的帳號的：不送、不查、不刪、不顯示內容，只給句數。那個人再登入就接著送。換憑證與換人要在同一把鎖裡一起做，中間不能有請求拿新憑證去送前一個人的字；換人之前送出去、之後才回來的回覆不算。只有三種情況會刪：`desk_discard`、登出這台電腦、滿 7 天。
  - 收音中換成別的帳號登入：馬上停止收音，最後幾句也算原本那個人的。
  - 還不知道是誰之前不能開始收音（`signed_out`）。鑰匙圈裡讀不出身分的憑證當成沒有，重新登入一次。
- **留在電腦裡的字要一直確認還能不能留**：知道是誰之後馬上、以及之後每 10 分鐘，把這個帳號還留著字或待送結束的每一場各查一次（`GET`），包括已經不再送的。撤回就刪沒存的；`not_found` 照規則再問一次才刪；連不上、401、5xx、其他代碼都不刪。
- 每一句最多放 7 天，從說的時候算（舊格式從第一次讀到算）；別的帳號的、公司不收的也一樣。前 24 小時用 `expiring` 說明，滿了就從畫面與檔案刪掉，算進 `expired`。這一場待送的結束如果也滿 7 天，一起刪。
- `start_ms`／`end_ms` 從伺服器的 `started_at` 算起，不小於 0，也不早於已存的最後一句（`last_ms`）。
- 術語：用那一場的 `terms` 修正很像但拼錯的字，一般的字不動。

### 伺服器
上面「桌面 App 用的 HTTP」之外，再加兩個：

| 方法與路徑 | 回 |
|---|---|
| `GET /api/desk/interviews/<id>`，收音中加 `?listening=1` | `{status, transcript, terms, last_ms}`；`transcript` 是現在有沒有同意；`terms` 最多 200 個，從職缺、標準、履歷挑，不能有姓名、Email、電話 |
| `POST /api/desk/session` | `{}` 與 `Set-Cookie: iv_session`（最多 12 小時，HttpOnly、SameSite=Lax、正式環境 Secure），App 放進自己的視窗。這是「App 的網頁登入」，權限比瀏覽器登入小，見下面 |
| `DELETE /api/desk/session` | 204，作廢這台電腦的憑證；用同一張再叫一次、或憑證早已無效都回 401 `signed_out`，App 當成已登出 |

- `/api/desk/` 只認 `Authorization: Bearer`，不認 cookie；全部 `Cache-Control: no-store`。401 只有 `signed_out`；404 只有資料庫明確說不存在或沒指派（丟出 `not_found`、`forbidden` 這兩個字）、或編號亂填；資料庫自己的權限錯誤（`42501`，例如少了 grant）與其他沒料到的錯誤都是 503 `unavailable`，**不可以變成 404**，App 會因此刪掉字；400 是內容不對；狀態不允許是 409；資料庫暫時不行是 503。App 只認代碼 `not_found`，看不懂的 404 不算。
- App 送字時收到 404（應徵者已刪除、這個人不再被指派）：先再問一次 `GET /api/desk/interviews/<id>`，還是 404 就刪掉這台電腦上那一場的字，畫面說「這一場的資料已經不在了，這台電腦上沒送出的 N 句也刪了」。401、409、5xx、斷線都不刪。
- **App 的網頁登入**（`POST /api/desk/session` 給的 cookie）記著是哪一張裝置憑證：
  - 每次請求都查那張憑證還有沒有效；作廢、過期、停用之後，cookie 馬上失效，等同沒登入。
  - 只能用憑證的那一家公司：`all` 只有那一家，不能切換，選單沒有「切換公司」。
  - 不能做：成員管理、購買與退款、發布告知頁、允許另一個 App 登入。職缺層級的指派（誰是這個職缺的成員、誰面試這位應徵者）是日常工作，App 裡可以做。這些不能做的頁在 App 裡只顯示「請在瀏覽器操作」，沒有表單；**伺服器動作自己也要擋**（代碼 `browser_only`），不能只靠畫面。之後新增這類頁面與動作都要接上同一個檢查。
  - 舊的、沒有記裝置的 cookie 是瀏覽器登入，不受影響。
- 允許頁照實寫：30 天內可以用你的身分看和修改這家公司的職缺（包括指派）、應徵者與面試，收音、寫逐字稿；不能管理成員、購買或退款、發布告知頁、換公司。
- 登出這台電腦（選單、本機頁、網頁右上角的「登出」都是同一個流程）：停止收音 → 送完 → 請伺服器作廢憑證 → 清掉鑰匙圈、檔案（包括讀不出來的舊檔與別的帳號的）與視窗裡的 `iv_session`。登出後不會自動再登入。
  - **按下登出，進行中的登入就取消**，不管最後有沒有真的登出（問了以後按取消也算）。那次登入的憑證晚回來時：不存鑰匙圈、不換上、不進網站、不換頁，並請伺服器作廢那一張。舊的那張照樣作廢，不能因為晚到的登入而撤錯張。登出後重開，要是沒有登入的樣子。
  - 還有沒送出的句子、待送的「結束面試」、或別的帳號的東西時，先問，選「還是要登出」才往下做。本機頁的網址是 `?unsent=<自己的句數>`，另外有才加 `&ending=<場數>`、`&others=<別的帳號的句數>`、`&others_ending=<場數>`，照這個順序。說法也是「另一個帳號或公司」；有待送的結束（自己的或別人的）時，要說刪掉後那一場會一直顯示「進行中」，要再進那一場按「結束面試」。
  - 最多等 6 秒收完最後幾句；還沒收完就什麼都不清，回到同一頁，最後加 `&closing`，請人等一下再按。按過「還是要登出」也一樣。
  - 伺服器連不上照樣清本機，並說「已在這台電腦登出，但沒能通知公司網站」，再說怎麼辦：網站上的那張憑證最晚 30 天到期；不放心就請公司管理員在「成員」先把這個帳號停用，停用時馬上不能用，但**重新啟用後、到期前又能用**，所以要停到到期為止。現在沒有單獨撤銷一張裝置憑證的畫面，不能寫成有。通知到了就不說這些。憑證作廢了、只是視窗的 cookie 清不掉時，說明它已經失效；兩個都沒做到才說「最晚 12 小時」。
  - App 的網頁登入在選單裡放的是連結（`tauri://localhost/sign-out`），不是表單。萬一還是叫到網站的登出動作，伺服器同時作廢那張裝置憑證。
- 同一場同時只能一台電腦收音（`db/0010_recorder.sql`）：`start` 佔住這一場；佔住的那台每次 `GET` 延長 2 分鐘。別台在這段時間 `start` 或 `GET` 都是 409 `other_device`。
  - **App 只有麥克風開著時的查詢才帶 `?listening=1`**（開始前的查詢、每 10 分鐘的、再問一次的都不帶）。帶了，而且這一場是 `live`、有同意，就延長**最後一個佔位者還是這台**的佔位，斷線超過 2 分鐘、自己過期了也一樣。它只延長，不會搶：
    - 別台正在佔：409 `other_device`。
    - 別台接手過、已經停了或登出了：409 `taken_over`，也不給。不然這台會默默接著收，兩邊的字混在一起。
    - 收音中憑證滿 30 天、同一個人重新登入：是同一台，照樣延長（最後的佔位者是同一個帳號、沒作廢、只是到期的憑證）。
    - 沒有人佔過：只看，不佔。
  - App 收到 `taken_over` 和 `other_device` 一樣停止收音，斷線前後已經說的照常補送，不丟；說「另一台電腦接手過這場面試，要繼續請再按開始收音」。不會自己再開始；人按「開始收音」就照 `start` 的規則，沒有人佔就可以。
  - 沒帶的（或值不是 `1`）只看，不會佔，過期了也不會續。
  - 斷線時被別台佔走的，連回來的第一次查詢就是 `other_device`。
  - `lines` 不擋，已經說的一定存得進去。App 收到就停止收音並說明，字照樣送；不是在收音時（例如 10 分鐘的查詢）收到，當成這一場還在。
- 收音時不論畫面在哪一頁（包括重新登入、斷線頁），都看得到「正在收音」與「停止收音」。
- 逐字稿只能走 `core/quota.ts` 的 `saveLines`，直接寫入空白句會扣場。只有被指派的人能收音；負責人看得到內容，沒被指派不能收音。
- `core/live.ts` 給：`plan(q, who, candidateId)` 安排一場（這個職缺最新的定案標準；有還沒開始的就回那一場；沒有標準是 `bad_standard`，不是負責人是 `not_found`）、`deskCode(who, challenge, now?)` 給登入代碼。
- 登入：App 產生 `verifier` 與 `state` → 系統瀏覽器開 `/interviews/device?challenge=<S256>&state=…` → 本人按「數字一樣，允許登入」 → 頁面給連結 `opensaid://login?code=…&state=…`（不自動轉址）→ App 核對 `state` 後用 `verifier` 換憑證。代碼 60 秒、只能換一次，失敗一律 400 `state`。
- 核對碼：App 等登入時和允許頁都顯示同一組 6 位數（寫成 `123 456`），允許頁請本人確認兩邊一樣才按，App 沒有顯示就不要按。算法：`challenge` 字串的 SHA-256，前 4 個位元組當大端整數，除以 1000000 的餘數，補滿 6 位。例：`E9Melhoa2OwvFrEMTJguCM0suHe9TGCo-dGC8wC5Y_w` → `964 404`。只用來讓人比對，伺服器不拿它當憑證。App 取消、逾時或登入完成就收掉。

### 安全
- 憑證只在鑰匙圈與記憶體，不進檔案、網址、紀錄、網頁；要求不跟著轉址走。紀錄不能有說話內容。
- 視窗只能停在自己的網址與本機頁。`/login`、`/api/google/*` 改用系統瀏覽器登入；其他 https 與 mailto 用系統瀏覽器開；http、`file:`、`javascript:`、自訂協定都不開。不開新視窗、不下載、沒有 devtools。
- Mac 只要麥克風權限，不要相機、螢幕、關閉函式庫驗證。辨識的小程式 `interview-transcriber` 放在執行檔旁邊一起簽章。
- 視窗最小 360×560：控制鈕一直看得到，最新的字看得到；使用者往上捲時不能被拉回去。

### 上線前清單
正式給人用之前要做完，做完一項刪一項：
- [ ] 網站的 CSP 把 `script-src 'unsafe-inline'` 改成 nonce。App 的視窗就是這個網站，頁面被塞進程式就叫得動上面那張表的指令。

## 公司註冊（`db/0005_signup.sql`）
不用先登入：填公司名稱、統編、公司 Email、姓名 → 寄 6 位數驗證碼 → 輸入正確才開通 → 用同一個 Email 以 Google 登入。網站身分只能走下面的函式，用 `{ me: null, tenant: null }` 呼叫，**一個函式一個交易**：

| 函式 | 做什麼 | 會拒絕的代碼 |
|---|---|---|
| `iv.signup_start(公司, 統編, email, 姓名)` → `token, code, email` | 申請與重寄都用它，同一個 Email 舊的那份立刻失效。交易提交之後才寄信，**只能寄到回傳的 `email`，不能寄到使用者填的原文**（兩者解出來可能是不同網域）；`token` 給瀏覽器（放 httpOnly cookie，不放網址），`code` 只能放進信裡，不能回給瀏覽器、不能寫進記錄 | `bad_company`、`bad_name`、`bad_tax_id`、`bad_signup_email`、`free_email`、`signup_wait`、`signup_wait_day`、`signup_busy` |
| `iv.signup_check(token, code)` | 只記一次輸入，對或錯都一樣沒有回答 | `signup_expired`、`signup_tries`、`bad_code`（不是 6 位數，不算一次） |
| `iv.signup_open(token)` | 上一步提交之後，在另一個交易呼叫：猜錯是 `bad_code`；對的話，公司、帳號、管理員、試用 3 場、稽核在同一個交易成立，申請刪掉 | `bad_code`、`signup_tries`、`signup_expired`、`tax_id_taken`、`signup_same_step`（和上一步放在同一個交易，是程式寫錯） |
| `iv.signup_purge()` | 清掉過期的，排程**一定要接**，至少每小時一次；`signup_start` 只有申請成功時才順手清，被拒絕的那次會一起取消 | |

- 分兩步是為了猜錯的次數一定記得到：對錯只有在次數提交之後才問得到，取消交易的人也得不到答案。
- 統編：財政部檢查碼規則（來源寫在 SQL 檔），存成半形 8 碼，放在 `tenants.tax_id`，資料庫保證唯一，停權的公司也佔著。**只驗格式，不代表公司真的存在，也不代表申請人屬於那家公司**；付款時再核對。腳本開的舊公司沒有統編（`null`），所以擋不住同一家公司再註冊一次，要由人補上統編。
- 試用每家公司最多一筆，資料庫保證。
- Email：轉半形、小寫、去掉結尾的點。除了英數符號與它的全形，其他字（例如 `İ`、`ﬁ`、`①`）一律不收，不會自動換成像的英文字母。不收 `+` 標籤（Google 登入拿到的 Email 沒有標籤，會登不進來）、不收中文網域（程式不替使用者轉換，請他改填 `xn--` 開頭的英文寫法）。免費信箱清單寫在 `iv.free_email`，連子網域一起擋；要加網域就開新的 SQL 檔。清單不可能完整。
- 驗證碼 10 分鐘有效、最多輸入 5 次（猜對的也算）；猜對之後要在申請後 1 小時內開通。只存雜湊，和沒有存的 `token` 一起算。
- 寄送上限（含重寄）：同一 Email 每小時 5 次、24 小時 10 次（所以同一 Email 一天最多猜 50 次）、同一統編每小時 10 次、全站 24 小時 500 次。知道 Email 的人可以替別人重寄，讓進行中的申請失效、用完那個 Email 或全站的次數，這是已知的取捨，所以網站**一定要做 IP 限制**。
- 驗證信的內容不放使用者填的公司名稱與姓名，不然別人可以借我們的信寄垃圾或釣魚內容。
- 不能登入 Google 的 Email 也驗證得過，開通後卻登不進去：註冊頁要先說明「之後要用這個 Email 以 Google 登入」；已經發生的由管理工具處理。
- 不洩漏：統編或 Email 註冊過沒有，`signup_start` 與 `signup_check` 的回答都一樣；`tax_id_taken` 只有驗證過 Email 的人看得到。
- 個資：申請（公司、統編、Email、姓名）開通就刪，沒完成的留 1 小時；寄送紀錄只有 Email 的雜湊與統編，留 24 小時。兩者都要等下一次清除才真的刪掉。
- 開通的人是管理員，也有招募權限（不然只有一個人的公司開不了職缺）。
- Email 已經是別家公司的成員也可以開：同一個帳號多一家公司，登入後到 `/choose` 選；原本的公司不受影響，也不會知道。

## 範圍
`db/`、`core/db.ts`、`core/session.ts`、`core/ai.ts`、`core/claude.ts`、`core/act.ts`、`core/ask.ts`、`core/redact.ts`、`core/contract.ts`、`scripts/`、`components/`、`next.config.mjs`、`app/dev/`、`app/c/dev/`、`app/layout.tsx`、`app/globals.css`、`package*.json`、`tests/contract.test.ts` 只由總控改。
`ivw:jobs`→`app/jobs/`、`core/standards.ts`；`ivw:candidates`→`app/candidates/`、`app/c/`、`core/candidates.ts`；`ivw:live`→`app/api/desk/`、`app/interviews/`、`core/live.ts`；`ivw:desktop`→`desktop/`；`ivw:score`→`app/scores/`、`core/scores.ts`；`ivw:decide`→`app/compare/`、`core/decisions.ts`；`ivw:quota`→`core/quota.ts`；`ivw:pay`→`app/pay/`、`core/pay.ts`；`ivw:signup`→`app/signup/`、`core/signup.ts`；`ivw:ops`→`app/ops/`、`core/ops.ts`。各自的測試是 `tests/<名稱>*.test.ts` 與 `tests/pages/<名稱>*.ts`，伺服器動作放在各自資料夾的 `actions.ts`。
