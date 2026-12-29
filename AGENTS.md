# OpenSaid 網頁版

多家公司共用的面試工具：同一職缺同一套標準、多位面試官與應徵者。介面約定見 `CONTRACT.md`。

## 結構
- `db/NNNN_*.sql`：資料表與權限，依檔名順序套用。所有規則都在資料庫（RLS），程式只檢查輸入。
- `core/db.ts`：`as(身分, 查詢)` 是網站唯一的查詢方式，會切成 `iv_app` 並帶上帳號與公司。`core/session.ts` 的 `context()` 每次重查帳號與公司是否有效。
- `core/hiring.ts`：職缺與成員。`app/actions.ts`：會改資料的動作。
- `core/tenants.ts`：開通公司，只有腳本能用。
- `core/legal.ts`：公司的人同意說明與條款了沒有；文字在 `core/legal-text.ts`。

## 規則
- 新的表一定要有 `tenant_id`、帶 `tenant_id` 的外鍵、RLS、稽核觸發器；`tests/isolation.test.ts` 會自動掃到新表，並逐項比對 `iv_app` 的權限。
- 應徵者與面試內容不給公司管理員看；稽核與錯誤紀錄不寫內容。
- 正式資料庫是 Neon（尚未建立），開發用本機 PGlite。網站的連線帳號只能是 `iv_app` 的成員，不能用管理員帳號。
- 每個表單都帶著它是替哪家公司開的（`Form` 會自動加），動作一律經過 `act()` 核對。
- 尚未做：在 Neon 上什麼都還沒跑過。套用（`scripts/migrate.ts`）與隔離、並行測試（`tests/remote-verify.ts`）的工具寫好了，只用本機的 Postgres 試過；部署前要在 Neon 上各跑一次，測試用的要是另一台，不能和正式的同一個。
- 新的頁面、動作、網址預設要先同意說明與條款才能用，不用另外加；`core/legal-text.ts` 只放核准過的文字，沒核准前是占位。
- 只放虛構資料。開帳號、付費、部署與對外公開前先問 Sean。

## 指令
`npm run seed`（本機假資料）、`npm run dev`（http://127.0.0.1:3210，有測試登入）、`npm test`、`npm run typecheck`、`npm run test:pages`（真瀏覽器流程與 320/375/1366 版面，截圖在 `shots/`，要逐張看）。
測試環境（Vercel＋Neon）從零到可用、怎麼退回：`docs/STAGING.md`。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
