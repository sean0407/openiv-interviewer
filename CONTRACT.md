# 面試官版：介面約定

各條線共用的資料表、權限與內部介面。改這份要先經總控，並同時改約定測試。既有規則見 `AGENTS.md`，全部照舊：新表要 `tenant_id`、帶 `tenant_id` 的外鍵、RLS、稽核觸發器；程式只檢查輸入，規則在資料庫。

## 誰看得到什麼
- 招募負責人（`can_hire`）只看自己負責的職缺。面試官只看被指派的應徵者。公司管理員看不到履歷、逐字稿、分數與決定，只看得到數量。
- 交分看「這一場」：被指派的人（包括同時是招募負責人的人）把這一場每一項能力都交出，才看得到這一場別人與 AI 的分數。沒被指派的招募負責人看得到自己職缺的全部；面試開始後才退出的也算沒被指派，但不能再加回來。公司管理員同時被指派時，稽核紀錄也不能露出別人打分了沒。
- 自己還沒交分前，查不到這一場別人的分數與 AI 分數，也看不出有沒有。
- 被指派的負責人交完後，看到的和沒被指派的負責人一樣。別人還沒交的分數與理由，負責人與管理員都看不到，只看得到「還沒交分」：資料庫規則仍讓負責人讀得到草稿，所以由 `core/scores.ts` 不回傳，不是只在畫面藏。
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
| `decisions` | `hire`、`again`、`no`；一定有人與理由（至少 5 個字）。只加不改。沒有任何排程或系統身分能寫。見「比較與決定」 |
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
- AI 評分只在面試結束後能用（`interview_not_ended`）：分數不能重打，逐字稿要先完整。
- 應徵者說到自己私事（年齡、性別、婚育、健康、宗教、政治、籍貫、性傾向、身心障礙、照顧家人等）的句子，整句（一筆 `lines`）不送給 AI，寧可誤擋；工作內容（健康食品門市、帶小孩客群的產品）照送。只認得常見說法，可能會漏；也會誤擋分不清的工作內容，例如「我的太太客人比較多」會當成在說自己的太太。說話者「不確定」的句子提到私人事項，也整句不送。其他句子的行號不變。畫面寫「有 n 句提到私人事項，沒有送給 AI」，n 只數應徵者與不確定的句子。
- 面試官的句子問到應徵者的私人事項（「你懷孕了嗎？」）時，那個問題，以及它之後到下一個面試官句子之前的所有句子都不送，也不能當引用。面試官的短應和（「嗯。」「了解」：去掉標點不到 6 個字，而且不是問句）不算下一句，不會解除；短問句（「為什麼？」）算。問工作的（「你們門市怎麼服務帶小孩的客人？」）與回答照送。已知限制：下一個面試官句子若是追問同一件事、但字面上看不出來（「幾個月了？」），那一句和它的回答仍會送出；所以請 AI 評分的按鈕旁要一直寫著「程式可能會漏」。
- 沒有任何應徵者的話可以送（包括全被擋掉）就不送 AI，伺服器端丟 `no_candidate_words`；說話者改正後可以再請。
- AI 的引用要在送出去的那一句裡找得到，至少 6 個字（空白、標點、遮蔽標記不算）；那一句本身不到 6 個字就要整句相同。引用的片段與它所在的整句都要過私人事項的檢查。畫面只顯示引用的片段，不顯示整句。
- AI 理由裡替人決定的句子整句刪掉：建議、應該、值得、適合或不予錄用、聘用、僱用、任用、錄取、淘汰，讓人進複試或下一關，或推薦的對象是人。只認得常見說法，可能會漏。工作內容不刪（推薦產品、淘汰滯銷品、縮短錄取流程）。沒有有效引用、或刪完沒有理由的項目不給分。所有項目都沒有有效引用就是 `AiOff('failed')`，什麼都不存，可以再試。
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

## 比較與決定（`db/0008_decisions.sql`）
AI 不替人決定：不排名、不算總分或平均、不預選、不寫「建議錄取」這類字，說明文字也不寫。

**權限**
- 看比較、看決定、做決定都只有這個職缺的負責人。面試官、管理員、別的職缺的負責人一律 `not_found`（頁面 404）。
- 負責人自己被指派、還有開始過的面試沒交分時：這位應徵者每一場的分數（交過的那場也一樣）、有沒有決定都看不到，也不能決定（`own_scores_first`）。決定的理由會透露別人的意見，所以由資料庫擋。
- 結案或停用的應徵者不進比較、不能再決定（`candidate_closed`），紀錄還看得到。

**資料表**：`decisions` 加 `previous_id`，指向改之前的那一筆，第一筆是 `null`。
- 改決定就是再加一筆，舊的不動。資料庫先鎖應徵者、重查權限與狀態，再確認 `previous_id` 是最後一筆，不是就丟 `changed`；所以同時送出只有一個成功。時間由資料庫給。
- 只收網站身分（`iv_app`）而且是負責人本人的寫入。擁有者連線（排程、匯入、腳本）填了負責人的帳號也不行。

**介面**（`core/decisions.ts`；細節在 `tests/decisions-kit.ts` 開頭）
- `compare(q, 職缺, 應徵者ids?)`：同一職缺最多 10 位進行中的人，照加入的先後。超過 10 位先拒絕，不查分數；`ids` 是空陣列就只回名單，也不查分數。每一場標明標準版本，不同版本的能力分開列。欄位只有姓名、狀態、分數、理由、引用與最後的決定，沒有個人資料。
- `compare` 的 `stopped`：結案或停用的人，只有 `{ id, name, status, locked }`。有決定紀錄才列；我還欠分的（`locked`）一律列，不管有沒有紀錄，才不會洩漏有沒有決定。
- `history(q, 應徵者)`：全部的決定，新的在前。
- `decide(q, who, { candidate, decision, reason, seen })`：一次一位。`seen` 是畫面上看到的最後一筆 id，沒有是 `null`（表單送空字串）。`seen` 是最後一筆的前一筆、同一人、內容相同，才是重送，回原本那筆；看過最後一筆再送同樣內容是新的一筆。
- 只有 `app/compare/actions.ts` 的 `decide` 這一個動作能呼叫它。這條線的程式都不引用 AI，也沒有 `route.ts`。

| 新代碼 | 意思 |
|---|---|
| `own_scores_first` | 要先交出自己的評分 |
| `bad_decision` | 沒有選決定 |
| `bad_reason` | 理由去掉空白與標點後不到 5 個字，或超過 4,000 字 |
| `too_many_compared` | 一次超過 10 位 |

**畫面**（檢查在 `tests/pages/compare.ts`）
- 入口是職缺頁給負責人的連結「比較應徵者」，不加主選單項目。`/compare/<職缺>` 是比較，`/compare/<職缺>/<應徵者>` 是決定與紀錄。
- 每一版標準一區；每項能力一張表，一列一位應徵者，姓名和分數左右並排，手機也一樣，不用橫向捲動。用到不只一版時寫明「評分標準版本不同」。
- 「不再進行的應徵者」一區列 `stopped`：姓名和紀錄連結，欠分的寫「先交出你自己的評分」；不寫分數，也不寫決定。沒有人可列就不出現。
- 沒有可以比較的人時寫「沒有進行中的應徵者」，不寫「還沒有應徵者」。選超過 10 位時用空陣列拿名單，不查分數。
- 分數欄的標題寫明「1 到 5 分」。分數連結單獨聽也要懂：名稱有應徵者、能力、誰給的、幾分。
- 分數都是連結：人的連到 `/scores/<面試>#talk`；AI 的連到引用那一句 `/scores/<面試>#line-<句子 id>`，所以評分頁的每一句要加上這個 `id`。人的分數沒有存引用，只能連到整份逐字稿。
- 「還沒交分」「證據不足」「引用已變動」用字寫出來，不能是 0 或空白。
- 決定的下拉一開始是空的；按「送出決定」要再確認一次；寫到一半離開要先問；失敗時打的字還在。理由旁提醒不要寫年齡、婚育、健康等私人事項。

## 範圍
`db/`、`core/db.ts`、`core/session.ts`、`core/ai.ts`、`core/claude.ts`、`core/act.ts`、`core/ask.ts`、`core/redact.ts`、`core/contract.ts`、`scripts/`、`components/`、`next.config.mjs`、`app/dev/`、`app/c/dev/`、`app/layout.tsx`、`app/globals.css`、`package*.json`、`tests/contract.test.ts` 只由總控改。
`ivw:jobs`→`app/jobs/`、`core/standards.ts`；`ivw:candidates`→`app/candidates/`、`app/c/`、`core/candidates.ts`；`ivw:live`→`app/api/desk/`、`app/interviews/`、`core/live.ts`；`ivw:desktop`→`desktop/`；`ivw:score`→`app/scores/`、`core/scores.ts`；`ivw:decide`→`app/compare/`、`core/decisions.ts`；`ivw:quota`→`core/quota.ts`；`ivw:pay`→`app/pay/`、`core/pay.ts`；`ivw:signup`→`app/signup/`、`core/signup.ts`；`ivw:ops`→`app/ops/`、`core/ops.ts`。各自的測試是 `tests/<名稱>*.test.ts` 與 `tests/pages/<名稱>*.ts`，伺服器動作放在各自資料夾的 `actions.ts`。
