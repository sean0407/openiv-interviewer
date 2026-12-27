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
| `quota_ledger` | 場次帳，只加不改：試用、購買、退回、使用。`interview_id` 唯一，確保只扣一次。線上付款的購買與退回帶 `order_id`（見「付款」）。網站身分不能自己加任何一種 |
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
- 系統寫入不走 `iv_app`：加場次走 `iv_pay`（見「付款」）；結案停用等到那幾項工作時由總控加新的資料庫檔與身分。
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
| `POST /api/desk/token` | `{code, verifier}` | `{token, expires_at}` |
| `GET /api/desk/interviews` | | 指派給我、還沒結束的面試 |
| `POST /api/desk/interviews/<id>/start` | `{mode}` | `{started_at}`；重送相同；沒同意回 409 `no_consent` |
| `POST /api/desk/interviews/<id>/lines` | `{lines: [{client_id, speaker, text, start_ms, end_ms}]}` 最多 50 筆 | `{saved: [client_id]}`；重送不重複，斷線後把沒收到回覆的再送一次即可 |
| `PATCH /api/desk/interviews/<id>/lines/<client_id>` | `{speaker}` | 改說話者 |
| `POST /api/desk/interviews/<id>/end` | | `{ended_at}`；重送相同 |

錯誤格式 `{"error": {"code", "message"}}`；沒有權限和不存在都回 404。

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

## 付款（`db/0006_pay.sql`）
綠界信用卡一次付清。20 場 NT$2,490、60 場 NT$5,990（含稅），價格與場數寫在 `iv.pay_plan`，網站送來的一律不看；改價要開新的 SQL 檔，`core/pay.ts` 的 `PLANS` 也要一起改。

- **編號與順序**：0006 用到 0005 的 `tenants.tax_id` 與 `iv.tax_id_ok`，一定在 0005 之後套用，不能先上；0005 已經合併，不能再改。回復檔放在 `db/rollback/`（放在 `db/` 會被當成要套用的檔），先回復 0006 才能回復 0005；有任何一張訂單就不能回復。先套用 SQL，再上新版網站。
- **身分**：`iv_pay` 只能執行下面的函式，沒有任何資料表的權限，不能登入。正式環境另開一個 `NOINHERIT`、只屬於 `iv_pay` 的登入帳號，放 `PAY_DATABASE_URL`；程式用 `core/db.ts` 的 `payDb()`，只用來記綠界的回覆與排程；下單、開始退款走 `as()`。網站的帳號切不成 `iv_pay`。`iv_ops` 是營運人員用的，一樣沒有資料表權限、不能登入，只能執行 `iv.pay_stuck` 與下面「人工處理」的四個函式；要用時另開只屬於 `iv_ops` 的登入帳號，一人一個（結案紀錄記的是登入帳號），網站與排程都不能拿到。
- `pay_orders`：一筆訂單。`trade_no` 由資料庫產生，就是綠界的 `MerchantTradeNo`；狀態 `pending`、`paid`、`failed`、`expired`、`refunding`、`refunded`。`pay_invoices`：一張訂單最多一張發票，`relate_no` 重試時不變；狀態 `todo`、`issued`、`void`、`allowance`、`none`。只有公司管理員讀得到自己公司的，網站寫不進任何一欄。`pay_state`：全站一列，排程上次跑完的時間與暫停到何時，不屬於公司，沒有 `tenant_id`、不寫稽核，誰都不能直接讀寫。訂單與發票都不能刪，下單內容、綠界編號、發票號碼存了就不能改；例外只有兩個：手機條碼用完清成空的、人工補的授權單號可以更正（要和紀錄一起改）。`auth_no` 不加唯一索引：綠界可能回重複的單號，付款照樣要記。不存卡號、銀行授權碼與金鑰。
- 帳本帶 `order_id` 的列由觸發器核對：購買一張訂單只有一筆，場數和訂單一樣；退回只能收回整筆，或把剛收回的整筆加回來，而且訂單狀態要相符；收回後不能少於進行中還沒扣的場數。

| 函式 | 誰用 | 做什麼 | 會丟的代碼 |
|---|---|---|---|
| `iv.pay_check(和 pay_start 一樣)` → 要檢核的統編 | 網站 | 下單前先叫，提交之後才去問綠界，見下面「下單前檢核」。內容的檢查和 `pay_start` 完全一樣，不合格就丟原因、不算次數。回空的是暫停中：不要問，照格式收 | 和 `pay_start` 一樣，最後加 `check_limit`（這家公司一小時內已經 10 次） |
| `iv.pay_start(plan, carrier, barcode, tax_id, buyer_name, now)` → 訂單 | 網站 | 下單。發票統編用公司登記的，沒有才用填的（不會寫回公司資料）；抬頭見下面「發票抬頭」 | 依檢查順序：`forbidden`、`bad_plan`、`bad_carrier`、`bad_tax_id`、`bad_buyer_name`、`buyer_email_too_long`（下單的人 Email 超過 80 字）、`too_many_orders`（一家公司最近 1 小時內下單的待付款最多 5 筆，最近 24 小時內下單而沒付成的，`pending`、`failed`、`expired` 合計最多 20 筆；更早的不算，兩種都回同一句，請人稍後再試）、`pay_stopped`（排程超過 60 分鐘沒跑完，或從來沒跑過） |
| `iv.pay_unfinished()` → 有沒有 | 網站 | 全站還有沒有待付款、退款中、發票沒處理完的。只回有沒有，沒有設定收款時排程用它決定 `done` | |
| `iv.pay_refund_block(id, now)` → 代碼或 `null` | 網站 | 現在為什麼不能退，`null` 是可以；畫面用 | |
| `iv.pay_refund(id, now)` → 訂單 | 網站 | 開始退款：鎖公司、重查、收回場次、狀態變 `refunding`。提交之後才能問綠界，記下回傳的 `tries`。回傳的 `tried_at` 是 `null` 時，綠界正要求暫停：不要送，直接回處理中，留給排程。回傳的 `closings` 一律是空的，營運的紀錄不給網站 | `forbidden`、`not_found`、`refund_state`、`refund_late`、`refund_used` |
| `iv.pay_paid(trade_no, 金額, ecpay_no, auth_no, paid_at)` → 是不是第一次 | 收款 | 付款成立：加場次、建立待開的發票。通知與查詢都用它；重複送回 `false`，但授權單號原本是空的就補上，補過不能再改。失敗或逾時之後才到的成功照算，退款後的不算 | `pay_mismatch` |
| `iv.pay_unpaid(trade_no, 'failed' 或 'expired', now)` | 收款 | 只動 `pending`；`expired` 要下單滿一天 | `pay_mismatch` |
| `iv.pay_next(now, 種類)` → 0 或 1 筆訂單 | 收款 | 領一筆該問綠界的，最久沒問的先。`refund`：退款中的，每 10 分鐘。`pending`：待付款的，下單一小時內每 10 分鐘、之後每小時。`late`：下單 7 天內的 `failed`、`expired`，每 12 小時，查到付款成功照樣用 `pay_paid`；按公司輪流，最久沒輪到的公司先，一家累積很多筆也不會讓別家等過 7 天。暫停中一律 0 筆。不回公司、抬頭、統編與手機條碼 | |
| `iv.pay_auth_bad(id, tries, now)` | 收款 | 退款時發現授權單號是別筆的：記下來，`pay_stuck` 馬上列出 | |
| `iv.pay_refund_seen(id, tries, now)` → 是否退完 | 收款 | 退款時明細顯示已取消或已退。單號是綠界給的：記成退完（同 `pay_refunded`），回 true。人工補的：不當成退完，記下來、`pay_stuck` 馬上列進 `auth`，回 false；不是最後一次的回報不記 | `refund_state`（不在退款中） |
| `iv.pay_refunded(id, now)` | 收款 | 綠界確定退完 | `refund_state` |
| `iv.pay_refund_failed(id, tries)` | 收款 | 確定一毛都沒退：場次加回來，回到 `paid`。`tries` 不是最後一次就回 `false`，什麼都不做 | |
| `iv.pay_invoice_next(now)` → 0 或 1 張 | 收款 | 領一張要開（`issue`）或要作廢、折讓（`cancel`）的，帶抬頭 `buyer_name` 與購買人的 Email。暫停中一律 0 張。`tries` 大於 1，或 `cancel` 但沒有號碼時，先用 `relate_no` 查綠界有沒有開過 | |
| `iv.pay_invoice_to_ecpay(id, tries, now)` | 收款 | 手機條碼開不成，改存綠界載具（`ecpay_at`），馬上可以再領；自訂編號不變 | |
| `iv.pay_invoice_done(id, tries, 狀態, 號碼, 開立時間)` | 收款 | 記結果。`cancel` 查到其實開過，先記 `issued`，下一次領到再作廢；查過確定沒開記 `none` | `pay_mismatch` |
| `iv.pay_swept(now)` → 無 | 收款 | 記下排程跑完了，見下面「排程」；順便清掉用完的手機條碼 | |
| `iv.pay_pause(now)` → 無 | 收款 | 綠界回 403 時呼叫：從 `now` 起 30 分鐘，`pay_next` 與 `pay_invoice_next` 都不給工作。每筆自己的重試時間不動；下單、通知、記結果照常 | |
| `iv.pay_pause_checks(now)`、`iv.pay_checks_paused(now)` | 收款 | 檢核統編、手機條碼收到 403：只停檢核 30 分鐘。每次檢核前先看有沒有在停（全部暫停時也算） | |
| `iv.pay_stuck(now)` → 每筆一列 `kind`（`refund`、`auth` 或 `invoice`）、`trade_no`、`since` | 收款、營運 | 唯讀，最久的在前。退款從按下退款算，要開的發票從付款算，要作廢的從退款完成算，超過 24 小時才列；`auth` 是授權單號有問題的退款：要不到滿 1 小時，或查到是別筆的、人工補的卻顯示已經退了的（馬上列） | |
| `iv.pay_close_refund(trade_no, 已退款, 理由, now)` → 無 | 營運 | 只結 `refunding` 的。`true`：變 `refunded`，發票照常作廢或不開。`false`：場次加回來，回到 `paid`。理由的規則見「人工處理」 | `pay_mismatch`（沒說退了沒）、`not_found`、`refund_state`（不在退款中，包括已經結過）、`refund_busy`（5 分鐘內剛領走或送出）、`bad_reason` |
| `iv.pay_set_auth(trade_no, 授權單號, 理由, now)` | 營運 | 補授權單號，或更正人工補錯的；排程接著退。前面的零去掉再比、再存 | `pay_mismatch`（不是 1 到 12 位數字）、`not_found`、`auth_state`（還沒付款、已經退完、和原本一樣，或原本是綠界給的）、`refund_busy`（正在用原本的單號退）、`auth_taken`（別張訂單已經有）、`bad_reason` |
| `iv.pay_invoice_ecpay(trade_no, 理由, now)` | 營運 | 手機條碼的發票改存綠界載具，由排程重開 | `not_found`、`invoice_busy`（5 分鐘內剛領走）、`bad_reason`、`invoice_state` |
| `iv.pay_invoice_by_hand(trade_no, 狀態, 號碼, 開立時間, 理由, now)` | 營運 | 已經在後台自己開好（`issued`）、作廢（`void`）或折讓（`allowance`，兩個都要訂單已退款），排程不再做 | `pay_mismatch`、`not_found`、`invoice_busy`、`invoice_state`、`bad_reason` |

- **退款**：綠界的付款時間起未滿 168 小時，而且那一筆買的場次完全沒用過，才能退，一律全額。用掉的（含進行中還沒扣的）先算贈送的，再照付款先後算買的。
- **綠界的回應以實測為準**：文件和測試環境不同的地方，照 2026-12-28 的實測（`docs/ecpay-stage.md`）。還沒實測的（已關帳的退刷、下午的授權時間、刷卡失敗）照文件，看不懂就停手。
- **退款前看明細**：一律用訂單編號查 `/1.0.0/CreditDetail/QueryTrade`（文件 /9088/，網域 `ecpayment`，用付款那一組金鑰加密）。文件把它放在站內付 2.0 底下，但全方位金流的 /2894/ 也請特店用它查，實測一般信用卡付款查得到。不再用 /2894/，也不需要商家檢查碼。`RtnMsg` 不是空字串就是查不到：還沒付成或沒有這張是 `10000185`（文件寫 `error_nopay`），不可當成已退。沒有關帳紀錄時 `CloseData` 是空物件 `{}`，當成空清單；其他形狀一律停手。
- **退款怎麼送**（文件 /2885/）：只認下面這些組合，字樣要完全一樣，每一筆都是全額，其他一律停手、記錄寫 `detail_missing`、`detail_unreadable` 或 `detail_unknown_state`。20:15 到 20:30 不送；`E` 要在授權隔天 06:00 之後（都是台灣時間；實測手動關帳的當天就能送，不能推翻文件，照舊等）。沒到時間就停在 `refunding`，由排程接手。

  | 交易狀態 | 關帳紀錄 | 做什麼 |
  |---|---|---|
  | `Authorized` | 沒有 | 送 `N` |
  | `To be captured` | 一筆正的 `To be captured` | 送 `E`，再看一次、送 `N` |
  | `Operation canceled` | 一筆正的 `Operation canceled` | 送 `N` |
  | `Captured` | 一筆正的 `Captured` | 送 `R` |
  | `Cancelled`（實測）、`Canceled`（文件） | 沒有 | 已經退了 |
  | `Captured` 或 `To be captured` | 一筆正的 `Captured`，再一筆負的 `To be captured` | 已經退了（結帳後的樣子還沒實測） |
  | `Captured` | 一筆正的、一筆負的，都是 `Captured` | 已經退了（還沒實測） |

  還沒關帳就被人在後台退刷，明細是一正一負兩筆 `To be captured`。我們不會這樣送，結帳後會變怎樣也還不知道，所以停手等人結案。
- **授權單號**（`gwsr`）：下單帶 `NeedExtraPaidInfo=Y`，通知與查詢訂單都會回（實測），有回就存。沒有的話，退款看明細時補上 `TradeID`；先核對過金額與授權時間才補。查不到明細：照樣收下退款、停在 `refunding`，沒送過任何動作，排程每 10 分鐘再查一次；沒有單號的滿 1 小時列進 `auth`，有的滿 24 小時列進 `refund`。
- **明細和訂單對不上**：授權單號（`TradeID`，和存的比，前面的零去掉）、金額（交易與每一筆關帳紀錄）、授權時間（`AuthTime`，和付款時間差超過 1 天）只要一項不對，就不看狀態、不送任何動作、不當成退完，停在 `refunding` 並馬上列進 `auth` 通知人。記錄分別寫 `auth_no_differs`、`amount_differs`、`auth_time_differs`。`AuthTime` 文件與實測（早上）都是 24 小時制；下午的還沒實測，所以舊明細（/2894/）範例的「2016/5/12 下午 07:09:17」也認（月、日不補零；下午 12 點是中午、上午 12 點是凌晨），小時一位或兩位數都收。沒有或看不懂就不猜：不送任何動作，停在 `refunding`，記錄寫 `auth_time_unreadable`，滿 24 小時列進 `refund`。
- **人工補的授權單號**：改用訂單編號查明細後，查得到就會自己補，不必等人；查不到時人工補了也還是要等明細，錢已在後台退了就直接結案。這一套先留著：補錯（和明細的 `TradeID` 不同）照上一條停下，更正後排程接著退；補對了但明細顯示已經退了，照舊不自動當成退完，馬上列進 `auth`，記錄寫 `auth_by_hand`，由人到後台確認後用 `iv.pay_close_refund` 結案。我們自己送出、但沒收到回覆的也一樣。當下收到綠界回覆成功的，照常算退完。綠界自己給的單號：明細顯示已退就是退完。
- **下單前檢核**：先 `iv.pay_check`、提交，再問綠界。統編用 `GetCompanyNameByTaxID`（文件 /32089/，登記的也問），`RtnCode` 是 `1200125`（檢查碼錯）才擋，代碼 `tax_id_unknown`；`7`（查無資料）、`9000001`（財政部維護）照收，`2027000`（不是 8 碼）不會發生，前面已經驗過。統編連不上、看不懂、暫停中，照格式收下。手機條碼用 `CheckBarcode`（文件 /7886/），一定要檢核過才放行：不存在的條碼，綠界照樣開得成發票（2026-12-28 實測），之後就擋不住了。`RtnCode` 是 1 而且 `IsExist` 是 `Y` 才收；是 `N` 擋，代碼 `barcode_unknown`；連不上、看不懂、暫停中也不收，代碼 `barcode_unchecked`，請他稍後再試或改選綠界載具。被擋的不成立訂單，填的內容留著。
- **檢核的上限**：每家公司任意 1 小時最多 10 次（一次下單算一次，統編與條碼合計；內容不對、暫停中的不算），超過是 `check_limit`，說明稍後再試。選綠界載具時，超過次數就不問綠界、照格式收下統編（和連不上時一樣），下單本身的限制照舊；手機條碼超過次數照擋。收到 403 只停檢核 30 分鐘，退款與發票照送。
- **手機條碼發票開不成**：不存在的條碼不會被拒（實測只有格式錯會，`5000032`），這是萬一遇到時的退路。第 3 次以後還是被明確拒絕，就再驗證一次條碼：確定存在代表是別的原因（例如字軌用完），不換、等人處理；不存在或問不到，改存綠界載具重開，頁面在那張訂單寫明已改存、寄到購買人的 Email（`orders()` 的 `moved`）。只是連不上不算被拒。
- **折讓**：每次先查發票，送出後 `RtnCode` 是 1 才算做成。沒收到回覆再送時，綠界回 `2000035`（可折讓的金額已經是 0），而且先查到的剩餘可折讓金額明確是 0，才當成已經折讓；沒折讓過的剩餘是全額。其他代碼、查不到剩餘多少，都不算，下次再試。
- **手機條碼用完就清**：發票開好而且付款滿 7 天，或退款與作廢／折讓都處理完，下一次排程就清掉；還沒處理完的留到處理完。沒付成的（`failed`、`expired`）下單滿 30 天清掉。統編與抬頭是公司作帳資料，保留；訂單沒有 Email 副本。
- **發票抬頭**：公司有登記統編時就是公司名稱，不看填的。沒有登記統編時，統編與抬頭都要填。登記的公司名稱超過 60 字（綠界的上限）或有控制字元時，抬頭改成必填，由買的人自己決定怎麼縮短，程式不截斷；畫面要在這時顯示抬頭欄位。抬頭存進訂單後不能改，之後公司改名也不影響。
- **排程**：`/pay/sweep` 照順序做退款 → 發票 → 待付款 → 失敗與逾時，各有自己的份：約 12、12、10、4 個綠界要求，最多 20、20、15、5 秒（做到一半的那筆做完）。所以待付款再多、或查待付款一直被 403，退款與發票都輪得到；綠界每次都拖到快 10 秒，整次也不超過 170 秒（`maxDuration` 是 180）。剩下的下次再做，也算跑完；個別訂單問不到綠界、金額對不起來、遇到 403 或暫停中也算。中間沒有資料庫錯誤才呼叫 `iv.pay_swept`。最後用 `iv.pay_stuck` 回報筆數與訂單編號。
- **人工處理**：營運人員先用 `select * from iv.pay_stuck(now())` 看清單，到綠界後台確認那一筆，再執行下面其中一個；一定要在後台看到結果才動手。`now` 一律填資料庫的 `now()`，5 分鐘內剛送出的不能動。理由 1 到 500 字，連同時間 `at`、資料庫自己的時間 `db_at`、登入帳號、做了什麼（授權單號另記新的與原本的）加進訂單的 `closings`，只加不改，網站讀不到。`at` 和 `db_at` 差很多時要查。

| 情況 | 執行 |
|---|---|
| `auth`：後台查得到授權單號 | `iv.pay_set_auth('<訂單編號>', '<授權單號>', '<理由>', now())`，排程接著退 |
| `auth`：人工補的單號填錯，還沒退成 | 再執行一次 `iv.pay_set_auth`，填對的單號與理由。綠界自己給的單號不能改，到後台退好再結案 |
| `auth`、`refund`：錢已經在後台退了，或確定一毛都沒退（人工補的單號顯示已退時，先用訂單編號確認退的是這一筆） | `iv.pay_close_refund('<訂單編號>', <true 已退｜false 沒退>, '<理由>', now())` |
| `invoice`：手機條碼有問題 | `iv.pay_invoice_ecpay('<訂單編號>', '<理由>', now())`；先通知購買人 |
| `invoice`：字軌用完 | 到後台補字軌，不用執行什麼，排程會再開 |
| `invoice`：已經在後台自己開好 | `iv.pay_invoice_by_hand('<訂單編號>', 'issued', '<發票號碼>', '<開立時間>', '<理由>', now())` |
| `invoice`：退款後自己作廢或折讓了 | 同上，狀態是 `'void'` 或 `'allowance'`，號碼與時間填 `null`。自己開的發票自訂編號不同，排程找不到，一定要由人作廢 |

- **結案選「沒退」**代表一毛都沒退，而且這筆仍會請款；結錯會同時給錢又給場次。綠界後台若顯示已取消請款（取消關帳做完、放棄授權沒做），先在後台重新關帳再選「沒退」，或放棄授權後選「已退」。結案後訂單若回到 `paid` 又再次退款、再次卡住，可以再結一次，紀錄會多一筆。
- **記錄**：付款相關的記錄只要有對應的訂單，就帶我方訂單編號（`trade_no`）；領不到工作、記不了完成時間的那兩行沒有訂單，寫原因。找不到訂單或資料對不上時寫「沒有這張訂單，或資料對不上」（收款身分分不出是哪一種），不能照抄外面送來的編號。不能有 Email、公司名稱、抬頭、統編、手機條碼、卡號、金鑰或綠界的原文。
- 不能在資料庫交易裡等綠界：領一筆、提交、問綠界、再開新的交易記結果。沒有明確結果就不記，留給下一次。綠界回「待確認」的代碼不算成功也不算失敗，照沒有明確結果處理。每天 20:15 到 20:30 不送退款，那段時間的退款留到之後再做。
- `now` 由程式傳入，只能用伺服器的時鐘，不能來自瀏覽器。
- 上鎖順序是公司、訂單、發票。
- 停用的管理員、停權的公司：已經付的錢照樣加場次。
- 設定（`.env.example`）：正式網站不能用 `test`，正式一定要有收款公司的名稱與統編、`PAY_DATABASE_URL` 與 `CRON_SECRET`。
  - `PAY_SALES`：沒寫或 `on` 照賣；`off` 只停止下單（代碼 `sales_off`，頁面寫「暫停購買」，沒有「前往付款」），看紀錄、退款、通知、發票、排程照常。寫成別的先當作 `off`，也算寫錯，排程照做但 `done` 是 false。
  - 沒有任何 `ECPAY_`：還沒開放購買。還有待付款、退款中、發票沒處理完的，排程回 `done: false`；要停賣請用 `PAY_SALES=off`，不要拿掉金鑰。
  - 缺一部分、寫錯或混用：只關掉付款，網站照常啟動。啟動時與每次排程記一行 `[pay]` 與變數名稱（不含值），排程回 `done: false`。`paySetup(env)` 不丟錯，回 `{config, sales, wrong}`；`site()` 與 `checkPay()` 都用它。
- `next.config.mjs` 只替 `/pay` 這一頁放行一個綠界網址（依 `ECPAY_MODE`，建置時決定）。進 `/pay` 的連結要用一般的 `<a href="/pay">`，用 `<Link>` 會沿用上一頁的規則，表單送不出去。
- 主選單的「購買場次」（`/pay`）只有公司管理員看得到，排在「成員」後面。

**上線要做**
1. 先套用 0005、0006，再上新版網站。
2. 開只屬於 `iv_pay` 的登入帳號，放 `PAY_DATABASE_URL`；營運人員的 `iv_ops` 帳號不放進任何網站環境。
3. 設 `CRON_SECRET` 與排程：每 10 分鐘用 `Authorization: Bearer <CRON_SECRET>` 呼叫 `GET /pay/sweep`，間隔不能超過 30 分鐘。沒有排程就不能下單（`pay_stopped`）；上線後先跑一次，確認能下單。
4. 有人看 `/pay/sweep`：不能只看狀態碼，回覆的 `stuck` 有東西、或記錄出現 `[pay]` 錯誤就要處理。綠界整個連不上時排程仍算跑完、照收新訂單，只有記錄看得出來。排程停了也要有人知道。
5. 在綠界測試環境用含括號、`.`、`,` 的公司名稱開一張發票，確認收得下；被拒就先改抬頭規則再上線。
6. 在綠界測試環境核對還沒驗到的（已驗的見 `docs/ecpay-stage.md`）：已關帳的退刷，明細的交易狀態與多出來那一筆長什麼樣子、再送一次會怎樣；還沒關帳就退刷的，結帳後變怎樣；下午付款的 `AuthTime` 是不是 24 小時制；刷卡失敗與取消 3D 驗證的查詢代碼；自動關帳的訂單當天能不能送 `E`；伺服器通知。
7. 用正式金鑰小額實付、實退一次，看到發票開立與作廢，再公開。
8. 預覽網站與本機不可以接正式資料庫：`DATABASE_URL`、`PAY_DATABASE_URL` 的正式值只放在正式環境。測試收款接到正式資料庫，會用假的錢加真的場次。

## 範圍
`db/`、`core/db.ts`、`core/session.ts`、`core/ai.ts`、`core/claude.ts`、`core/act.ts`、`core/ask.ts`、`core/redact.ts`、`core/contract.ts`、`scripts/`、`components/`、`next.config.mjs`、`app/dev/`、`app/c/dev/`、`app/layout.tsx`、`app/globals.css`、`package*.json`、`tests/contract.test.ts` 只由總控改。
`ivw:jobs`→`app/jobs/`、`core/standards.ts`；`ivw:candidates`→`app/candidates/`、`app/c/`、`core/candidates.ts`；`ivw:live`→`app/api/desk/`、`app/interviews/`、`core/live.ts`；`ivw:desktop`→`desktop/`；`ivw:score`→`app/scores/`、`core/scores.ts`；`ivw:decide`→`app/compare/`、`core/decisions.ts`；`ivw:quota`→`core/quota.ts`；`ivw:pay`→`app/pay/`、`core/pay.ts`；`ivw:signup`→`app/signup/`、`core/signup.ts`；`ivw:ops`→`app/ops/`、`core/ops.ts`。各自的測試是 `tests/<名稱>*.test.ts` 與 `tests/pages/<名稱>*.ts`，伺服器動作放在各自資料夾的 `actions.ts`。
