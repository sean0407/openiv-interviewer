// 負責人與管理員的畫面（真瀏覽器）。應徵者自己的頁面在 candidates-visit.ts。
//
// 畫面的約定（其他文案、排版不限）：
//   /candidates            我看得到的應徵者名單，每位是連到 /candidates/<id> 的連結
//   /candidates/new        欄位「職缺」（下拉）「姓名」「Email」，按「新增…」後到 /candidates/<id>
//   /candidates/<id>       h1 是姓名
//     履歷                 欄位「履歷…」，按「儲存履歷」
//     追問點               一格一條，欄位名稱都以「追問」開頭，至少有一格空的可以手動寫；按「儲存追問…」
//     請 AI 整理           按「請 AI…」先看到遮蔽後的文字，再按「確認…」才送出；結果填進同樣的追問欄位，旁邊看得到原句
//     面試官               下拉「面試官」，按「指派」
//     連結                 按「產生…連結」後出現一次完整網址；每個有效的連結有「作廢…」
//     同意                 每一項是一個 group，名稱含「逐字稿」「AI」「留用」，裡面看得到狀態；有同意的才有「登記撤回」
//     要求                 每一筆有欄位「處理結果…」與「回覆…」按鈕
//   /candidates/notice     只有管理員：欄位「告知內容」「備份保留天數」「聯絡 Email…」，按「發布…」
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { fixtures, type Pages } from "../candidates-kit.ts";
import { openCompany } from "../../core/tenants.ts";

const RESUME = `林測試
lin.test@example.com
2019-2023 星河超商（虛構）店長，帶領 8 人團隊，把盤點誤差從 3% 降到 0.5%。
2023 年起在晨光賣場（虛構）擔任督導，負責 6 家店。`;
const GOOD = { ask: "盤點誤差是用什麼做法降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" };

/** 畫面上的完整連結，不管是寫成文字、連結還是唯讀欄位。 */
export const linkOn = (page: Page) => page.evaluate(() => {
  const all = [document.body.innerText, ...[...document.querySelectorAll("input, textarea")].map((e) => (e as HTMLInputElement).value), ...[...document.querySelectorAll("a")].map((a) => a.href)].join("\n");
  return all.match(/https?:\/\/[^\s"']+\/c\/[\w-]{20,}/)?.[0] ?? null;
});
/** 開一個職缺，負責人是 lead。觸發器要知道是誰開的，所以和 insert 放在同一句。 */
export async function openJob(t: Pages, tenant: string, lead: string, title: string) {
  const id = randomUUID();
  await t.db(`insert into iv.jobs (id, tenant_id, title, created_by) select $1::uuid, $2::uuid, $3, $4::uuid
    where set_config('app.me', $5, true) is not null and set_config('app.tenant', $6, true) is not null`, [id, tenant, title, lead, lead, tenant]);
  return id;
}
export const member = async (t: Pages, email: string) =>
  (await t.db("select tenant_id, account_id, name from iv.memberships where email = $1 order by created_at limit 1", [email]))[0] as { tenant_id: string; account_id: string; name: string };

const said = (page: Page) => page.getByRole("status").filter({ hasText: /\S/ }).first().waitFor();

export default async function candidates(t: Pages) {
  const f = fixtures(t.db);
  const tag = randomUUID().slice(0, 8);
  const boss = await member(t, "lead@a.test"), iv = await member(t, "iv@a.test");
  const title = `應徵者測試 ${tag}`;
  const job = await openJob(t, boss.tenant_id, boss.account_id, title);

  // ---- 沒發布過告知的公司：說得出原因，沒有連結 ----
  const fresh = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `丙公司 ${tag}`, [{ email: "both@x.test", name: "兼任顧問", admin: true, hire: true }]);
  const freshJob = await openJob(t, fresh.tenant, fresh.ids[0]!, title);
  const nobody = await f.candidate(fresh.tenant, freshJob, "陳範例", "chen@example.com");
  const both = await t.as("both@x.test");
  await both.getByRole("button", { name: `丙公司 ${tag}` }).click();
  await both.waitForURL(`${t.base}/`);
  await both.goto(`${t.base}/candidates/${nobody}`);
  const make = both.getByRole("button", { name: /產生.*連結/ });
  if (await make.count() && await make.isEnabled()) await make.click();
  await both.getByText(/告知.*(?:還沒|尚未|沒有).*發布|先發布.*告知/).first().waitFor();
  assert.equal(await linkOn(both), null);
  assert.equal((await t.db("select 1 from iv.invites where candidate_id = $1", [nobody])).length, 0);

  // ---- 管理員發布告知；看不到應徵者 ----
  const admin = await t.as("admin@a.test");
  await admin.goto(`${t.base}/candidates/notice`);
  await admin.getByLabel("告知內容").fill(`告知 ${tag}`);
  await admin.getByLabel("備份保留天數").fill("23");
  await admin.getByLabel(/聯絡 ?Email/).fill("hr@example.com");
  await admin.getByRole("button", { name: /^發布/ }).dblclick();
  await said(admin);
  await admin.reload();
  await admin.getByText(`告知 ${tag}`).first().waitFor();
  const published = await t.db("select backup_days, contact_email from iv.notices where tenant_id = $1 and body = $2 and published_at is not null", [boss.tenant_id, `告知 ${tag}`]);
  assert.deepEqual(published.map((r) => [r.backup_days, r.contact_email]), [[23, "hr@example.com"]], "連點只發布一次");
  await t.look(admin, "candidates-notice");

  // ---- 負責人新增、貼履歷 ----
  const lead = await t.as("lead@a.test");
  assert.equal((await lead.goto(`${t.base}/candidates/notice`))!.status(), 404);
  await lead.goto(`${t.base}/candidates/new`);
  await t.look(lead, "candidates-new");
  await lead.getByLabel("職缺").selectOption({ label: title });
  await lead.getByLabel("姓名").fill("林測試");
  await lead.getByLabel("Email").fill("lin.test@example.com");
  await lead.getByRole("button", { name: /^新增/ }).click();
  await lead.waitForURL(/\/candidates\/[0-9a-f-]{36}$/);
  const url = lead.url(), id = url.split("/").at(-1)!;
  assert.equal((await lead.locator("h1").innerText()).trim(), "林測試");
  await lead.getByRole("textbox", { name: /^履歷/ }).fill(RESUME);
  await lead.getByRole("button", { name: "儲存履歷" }).click();
  await said(lead);

  assert.equal((await admin.goto(url))!.status(), 404, "管理員看不到應徵者");
  await admin.goto(`${t.base}/candidates`);
  assert.equal(await admin.locator(`a[href$="${id}"]`).count(), 0);
  const inter = await t.as("iv@a.test");
  assert.equal((await inter.goto(url))!.status(), 404, "還沒指派的面試官看不到");

  // ---- 沒有同意 AI：不能送出，同一欄手動寫 ----
  const asks = lead.getByRole("textbox", { name: /^追問/ });
  const askAi = lead.getByRole("button", { name: /^請 ?AI/ });
  await t.answer("resume", { follow_ups: [GOOD] });
  await lead.reload();
  assert.ok(!(await askAi.count()) || await askAi.isDisabled(), "沒同意時不能按");
  await asks.first().fill("手動寫的追問");
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await said(lead);
  await lead.reload();
  assert.equal(await asks.first().inputValue(), "手動寫的追問");

  // ---- 同意後：先看遮蔽後的文字，確認才送出，結果只是草稿 ----
  const notice = (await t.db("select id from iv.notices where tenant_id = $1 and body = $2", [boss.tenant_id, `告知 ${tag}`]))[0]!.id as string;
  await f.consent(boss.tenant_id, id, notice, "ai_score");
  const drafts = async () => Promise.all((await asks.all()).map((a) => a.inputValue()));
  const stored = async () => JSON.stringify((await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id]))[0]!.follow_ups);
  await lead.reload();
  await askAi.click();
  const confirm = lead.getByRole("button", { name: /^確認/ });
  await confirm.waitFor();
  await lead.getByText(/\[姓名\]/).first().waitFor();
  await t.look(lead, "candidates-preview");
  assert.ok(!(await drafts()).includes(GOOD.ask), "還沒確認就不能有結果");
  await confirm.click();
  await lead.waitForFunction((ask) => [...document.querySelectorAll("textarea, input")].some((e) => (e as HTMLInputElement).value === ask), GOOD.ask);
  assert.ok((await lead.locator("main").innerText()).includes(GOOD.quote), "旁邊看得到原句");
  assert.ok(!(await stored()).includes(GOOD.ask), "還沒按儲存就不存");
  await asks.nth((await drafts()).indexOf(GOOD.ask)).fill("改過的 AI 追問");
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await said(lead);
  await lead.reload();
  assert.ok((await drafts()).includes("改過的 AI 追問"));

  // ---- AI 失敗：看得到原因，正在寫的字還在，照樣能存 ----
  await t.answer("resume", undefined);
  await asks.first().fill("失敗前正在寫的");
  await askAi.click();
  await confirm.click();
  await lead.getByRole("alert").filter({ hasText: /\S/ }).first().waitFor();
  assert.equal(await asks.first().inputValue(), "失敗前正在寫的");
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await said(lead);
  await lead.reload();
  assert.ok((await drafts()).includes("失敗前正在寫的"));

  // ---- 連結只出現一次，可以作廢 ----
  await lead.getByRole("button", { name: /產生.*連結/ }).click();
  await lead.waitForFunction(() => /\/c\/[\w-]{20,}/.test([document.body.innerText, ...[...document.querySelectorAll("input")].map((e) => e.value)].join("\n")));
  const link = (await linkOn(lead))!;
  assert.equal(new URL(link).origin, t.base);
  await t.look(lead, "candidates-link");
  await lead.reload();
  assert.ok(!(await lead.content()).includes(link.split("/").at(-1)!), "重新整理後就看不到");
  const visitor = await (await t.browser.newContext()).newPage();
  await visitor.goto(link);
  assert.equal(await visitor.locator("input[type=checkbox][name=transcript]").count(), 1);
  lead.on("dialog", (d) => void d.accept());
  await lead.getByRole("button", { name: /^作廢/ }).first().click();
  await said(lead);
  await visitor.reload();
  assert.equal(await visitor.locator("input[type=checkbox]").count(), 0);

  // ---- 代為登記撤回；沒有代為同意；處理要求 ----
  const ai = lead.getByRole("group", { name: /AI/ });
  assert.equal(await lead.getByRole("button", { name: /代.*同意|登記同意/ }).count(), 0);
  await ai.getByRole("button", { name: /登記撤回/ }).click();
  await lead.waitForFunction(() => ![...document.querySelectorAll("button")].some((b) => /登記撤回/.test(b.innerText)));
  await f.add("requests", { tenant_id: boss.tenant_id, candidate_id: id, kind: "review", body: `請人工覆核 ${tag}` });
  await lead.reload();
  assert.ok(!(await askAi.count()) || await askAi.isDisabled(), "撤回後不能再請 AI");
  await lead.getByText(`請人工覆核 ${tag}`).waitFor();
  await lead.getByRole("textbox", { name: /^處理結果/ }).fill("已由人覆核");
  await lead.getByRole("button", { name: /^回覆/ }).click();
  await said(lead);
  assert.deepEqual((await t.db("select result, handled_by from iv.requests where candidate_id = $1", [id]))[0], { result: "已由人覆核", handled_by: boss.account_id });

  // ---- 應徵者要求刪除：看得到、寫得了結果；資料不會因此自己不見 ----
  await f.add("requests", { tenant_id: boss.tenant_id, candidate_id: id, kind: "delete", body: "" });
  await lead.reload();
  await lead.getByText(/(?:要求|請求|申請)[^\n]{0,10}刪除|刪除[^\n]{0,10}(?:要求|請求|申請)/).first().waitFor();
  await lead.getByRole("button", { name: /^回覆/ }).first().waitFor();
  const open = lead.getByRole("textbox", { name: /^處理結果/ });
  // 已經回覆過的那一筆可能也有欄位，找還空著的
  for (const box of await open.all()) if (!(await box.inputValue())) await box.fill("將在 7 天內刪除");
  await lead.getByRole("button", { name: /^回覆/ }).nth((await Promise.all((await open.all()).map((b) => b.inputValue()))).indexOf("將在 7 天內刪除")).click();
  await said(lead);
  assert.equal((await t.db("select result from iv.requests where candidate_id = $1 and kind = 'delete'", [id]))[0]!.result, "將在 7 天內刪除");
  assert.equal((await t.db("select 1 from iv.candidates where id = $1", [id])).length, 1);

  // ---- 指派：面試官看得到內容，沒有任何可以改的 ----
  await lead.reload(); // 上一個動作的「已儲存」不能算在這一次
  await lead.getByLabel("面試官").selectOption({ value: iv.account_id });
  await lead.getByRole("button", { name: "指派" }).click();
  await said(lead);
  await inter.goto(url);
  await inter.getByText("星河超商").first().waitFor();
  assert.equal(await inter.locator("main form, main textarea").count(), 0);
  assert.ok(!(await inter.locator("main").innerText()).includes(tag), "應徵者的要求只給負責人");
  await t.look(inter, "candidates-interviewer");

  // ---- 很多、很長的資料也不破版 ----
  const long = "歐陽測試名字特別長的應徵者".repeat(4);
  for (let i = 0; i < 25; i++) await f.candidate(boss.tenant_id, job, `${long}${i}`, `very.long.address.${i}.${"x".repeat(60)}@subsidiary.example.com`);
  await t.db("update iv.resumes set body = $2 where candidate_id = $1", [id, `${RESUME}\nhttps://example.com/${"a".repeat(300)}\n${"負責門市營運、排班與庫存。".repeat(200)}`]);
  for (let i = 0; i < 6; i++) await f.add("requests", { tenant_id: boss.tenant_id, candidate_id: id, kind: "correct", body: `第 ${i} 項 ${"說明".repeat(200)}` });
  for (let i = 0; i < 6; i++) await f.link(boss.tenant_id, id, notice);
  await lead.goto(`${t.base}/candidates`);
  await lead.locator(`a[href$="${id}"]`).waitFor();
  await t.look(lead, "candidates");
  await lead.goto(url);
  await t.look(lead, "candidates-one");
  await visitor.context().close();
}
