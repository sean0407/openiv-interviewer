// 負責人與管理員的畫面（真瀏覽器）。應徵者自己的頁面在 candidates-visit.ts。
//
// 畫面的約定（其他文案、排版不限）：
//   /candidates            我看得到的應徵者名單，每位是連到 /candidates/<id> 的連結
//   /candidates/new        欄位「職缺」（下拉）「姓名」「Email」，按「新增…」後到 /candidates/<id>
//   /candidates/<id>       h1 是姓名
//     履歷                 欄位「履歷…」，按「儲存履歷」
//     追問點               一格一條，欄位名稱都以「追問」開頭，至少有一格空的可以手動寫；按「儲存追問…」
//     請 AI 整理           按「請 AI…」先看到遮蔽後的文字，再按「確認…」才送出；結果填進同樣的追問欄位，旁邊看得到原句，並說出拿掉幾條問私事的
//                          等待、取消、晚到都用 components/ask.tsx 的 useAsk 與 <AskNote>；value 是追問欄位現在的樣子
//     面試官               下拉「面試官」，按「指派」
//     連結                 按「產生…連結」後出現一次完整網址；會讓現有的同意失效時，按之前或按下後的確認要先說；每個有效的連結有「作廢…」
//     同意                 每一項是一個 group，名稱含「逐字稿」「AI」「留用」，裡面看得到狀態；有同意的才有「登記撤回」
//     要求                 每一筆有欄位「處理結果…」與「回覆…」按鈕
//   /candidates/notice     管理員與負責人看得到發布過的；只有管理員有欄位「告知內容」「備份保留天數」「聯絡 Email…」與「發布…」
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page, Request } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { ready as alive } from "../jobs-pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";

const RESUME = `林測試
lin.test@example.com
2019-2023 星河超商（虛構）店長，帶領 8 人團隊，把盤點誤差從 3% 降到 0.5%。
2023 年起在晨光賣場（虛構）擔任督導，負責 6 家店。`;
/** 問私事的：不能出現，也要讓負責人知道拿掉了。 */
const PRIVATE = { ask: "你最近有打算生小孩嗎？", quote: "帶領 8 人團隊" };
const REMOVED = "(?:拿掉|刪掉|刪除|刪去|移除|去掉|略過|濾掉|排除|沒有列)", ONE_GONE = new RegExp(`${REMOVED}[^。\\n]{0,30}1 ?條|1 ?條[^。\\n]{0,40}${REMOVED}`);
/** 新的連結會讓現有的同意失效。 */
const LOSES = /同意[^。]*(?:不算數|失效|不再有效|重新(?:選|同意|回答))|(?:不算數|失效)[^。]*同意/;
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

/**
 * 問 AI 的請求照常走到網站，回覆先扣在瀏覽器這邊，模擬 AI 很久才回。回傳的函式讓它回來，並等到真的交給畫面（或畫面已經不要了）。
 * 手動儲存是伺服器動作（有 next-action），不受影響。
 */
async function hold(page: Page) {
  let free = () => {}, done = () => {}, asked = 0;
  const gate = new Promise<void>((ok) => { free = ok; }), over = new Promise<void>((ok) => { done = ok; });
  const ours = (r: Request) => r.method() === "POST" && !r.headers()["next-action"] && (r.headers()["content-type"] ?? "").includes("json") && !new URL(r.url()).pathname.startsWith("/__next");
  await page.route("**/*", async (route) => {
    if (!ours(route.request())) return route.fallback();
    asked += 1;
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response }).catch(() => {}); // 取消了就交不出去
    done();
  });
  return async () => {
    assert.equal(asked, 1, "只問一次，而且是用 useAsk 問的");
    free();
    await over;
    await page.unroute("**/*");
  };
}
const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(what);
};
/**
 * 等資料庫真的是那個樣子，再等畫面收到結果（components/form.tsx 送出中會標 aria-busy，這時再按不算）。
 * 不看「已儲存」：上一次的可能還留在畫面上，作廢或處理完的那張表單也可能已經不見。
 */
async function saved(page: Page, what: string, ok: () => Promise<boolean>) {
  await until(what, ok);
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
}

async function candidates(t: Pages) {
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
  await alive(admin);
  await admin.getByLabel("告知內容").fill(`告知 ${tag}`);
  await admin.getByLabel("備份保留天數").fill("23");
  await admin.getByLabel(/聯絡 ?Email/).fill("hr@example.com");
  await admin.getByRole("button", { name: /^發布/ }).dblclick();
  await saved(admin, "沒有發布", async () => (await t.db("select 1 from iv.notices where tenant_id = $1 and body = $2 and published_at is not null", [boss.tenant_id, `告知 ${tag}`])).length > 0);
  await admin.reload();
  await admin.getByText(`告知 ${tag}`).first().waitFor();
  const published = await t.db("select backup_days, contact_email from iv.notices where tenant_id = $1 and body = $2 and published_at is not null", [boss.tenant_id, `告知 ${tag}`]);
  assert.deepEqual(published.map((r) => [r.backup_days, r.contact_email]), [[23, "hr@example.com"]], "連點只發布一次");
  await t.look(admin, "candidates-notice");

  // ---- 負責人新增、貼履歷 ----
  const lead = await t.as("lead@a.test");
  assert.equal((await lead.goto(`${t.base}/candidates/notice`))!.status(), 200);
  await lead.getByText(`告知 ${tag}`).first().waitFor();
  assert.equal(await lead.locator("main").locator("form, input, textarea").count(), 0, "負責人只能看，不能發布");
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
  await saved(lead, "履歷沒有存", async () => (await t.db("select 1 from iv.resumes where candidate_id = $1 and body like '%星河超商%'", [id])).length > 0);

  assert.equal((await admin.goto(url))!.status(), 404, "管理員看不到應徵者");
  await admin.goto(`${t.base}/candidates`);
  assert.equal(await admin.locator(`a[href$="${id}"]`).count(), 0);
  const inter = await t.as("iv@a.test");
  assert.equal((await inter.goto(url))!.status(), 404, "還沒指派的面試官看不到");
  assert.equal((await inter.goto(`${t.base}/candidates/notice`))!.status(), 404);

  const stored = async () => JSON.stringify((await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id]))[0]!.follow_ups);

  // ---- 沒有同意 AI：不能送出，同一欄手動寫 ----
  const asks = lead.getByRole("textbox", { name: /^追問/ });
  const askAi = lead.getByRole("button", { name: /^請 ?AI/ });
  t.answer("resume", { follow_ups: [GOOD, PRIVATE] });
  await lead.reload();
  assert.ok(!(await askAi.count()) || await askAi.isDisabled(), "沒同意時不能按");
  await asks.first().fill("手動寫的追問");
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await saved(lead, "手動寫的沒有存", async () => (await stored()).includes("手動寫的追問"));
  await lead.reload();
  assert.equal(await asks.first().inputValue(), "手動寫的追問");

  // ---- 同意後：先看遮蔽後的文字，確認才送出，結果只是草稿 ----
  const notice = (await t.db("select id from iv.notices where tenant_id = $1 and body = $2", [boss.tenant_id, `告知 ${tag}`]))[0]!.id as string;
  await f.consent(boss.tenant_id, id, notice, "ai_score");
  const drafts = async () => Promise.all((await asks.all()).map((a) => a.inputValue()));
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
  assert.ok(!(await drafts()).includes(PRIVATE.ask));
  assert.match(await lead.locator("main").innerText(), ONE_GONE, "負責人知道拿掉了幾條");
  assert.ok(!(await stored()).includes(GOOD.ask), "還沒按儲存就不存");
  await asks.nth((await drafts()).indexOf(GOOD.ask)).fill("改過的 AI 追問");
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await saved(lead, "改過的草稿沒有存", async () => (await stored()).includes("改過的 AI 追問"));
  await lead.reload();
  assert.ok((await drafts()).includes("改過的 AI 追問"));

  // ---- 等 AI 的時候：手動改、手動存都不用等；晚到的結果不蓋掉，按了才換 ----
  const LATE = { ask: "督導六家店時，怎麼安排巡店？", quote: "負責 6 家店" };
  const waiting = lead.getByText("AI 正在寫"), ready = lead.getByText("AI 寫好了");
  const send = async () => { await askAi.click(); await confirm.click(); await waiting.waitFor(); };
  const store = lead.getByRole("button", { name: /^儲存追問/ });
  t.answer("resume", { follow_ups: [LATE] });
  for (const choose of ["保留我的", "改用 AI 的版本"]) {
    await lead.reload();
    const back = await hold(lead), mine = `等的時候寫的，之後${choose}`;
    await send();
    await asks.first().fill(mine);
    await store.click();
    await saved(lead, "等 AI 的時候存不進去", async () => (await stored()).includes(mine));
    assert.ok(await waiting.isVisible(), "存好時 AI 還沒回來");
    await back();
    await ready.waitFor();
    assert.ok((await drafts()).includes(mine), "不蓋掉");
    assert.ok(!(await drafts()).includes(LATE.ask));
    if (choose === "保留我的") await t.look(lead, "candidates-late");
    await lead.getByRole("button", { name: choose }).click();
    await ready.waitFor({ state: "detached" });
    assert.equal((await drafts()).includes(LATE.ask), choose !== "保留我的");
    assert.ok(!(await stored()).includes(LATE.ask), "換上去也還是草稿");
    // 前面自己存過一次，現在要能接著存，不會說成被別人改過
    const more = `${choose}之後再加的`;
    await asks.last().fill(more);
    await store.click();
    await saved(lead, "接著存不進去", async () => (await stored()).includes(more));
    assert.equal((await stored()).includes(LATE.ask) || (await stored()).includes(mine), true);
  }

  // ---- 取消：馬上能繼續寫，晚到的結果不出現，也不算錯誤 ----
  await lead.reload();
  const late = await hold(lead), old = await drafts();
  t.answer("resume", { follow_ups: [{ ask: "取消之後才到的", quote: GOOD.quote }] });
  await send();
  await lead.getByRole("button", { name: "取消" }).click();
  await waiting.waitFor({ state: "detached" });
  await late();
  await lead.waitForTimeout(500);
  assert.deepEqual(await drafts(), old);
  assert.deepEqual([await ready.count(), await lead.locator("main").getByRole("alert").filter({ hasText: /\S/ }).count()], [0, 0]);

  // ---- 全部是私事被拿掉、AI 失敗：看得到各自的原因，正在寫的字還在，照樣能存 ----
  const alert = lead.locator("main").getByRole("alert").filter({ hasText: /\S/ }).first(), why: string[] = [];
  await asks.first().fill("失敗前正在寫的");
  for (const reply of [{ follow_ups: [PRIVATE] }, undefined]) {
    t.answer("resume", reply);
    await askAi.click();
    await confirm.click();
    await until("沒有說原因", async () => (await alert.count()) > 0 && (await alert.innerText()) !== why[0]);
    why.push(await alert.innerText());
    assert.equal(await asks.first().inputValue(), "失敗前正在寫的");
  }
  await lead.getByRole("button", { name: /^儲存追問/ }).click();
  await saved(lead, "AI 失敗後存不進去", async () => (await stored()).includes("失敗前正在寫的"));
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
  await saved(lead, "沒有作廢", async () => (await t.db("select 1 from iv.invites where candidate_id = $1 and revoked_at is not null", [id])).length > 0);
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
  await saved(lead, "沒有回覆", async () => (await t.db("select 1 from iv.requests where candidate_id = $1 and kind = 'review' and result is not null", [id])).length > 0);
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
  await saved(lead, "沒有回覆刪除要求", async () => (await t.db("select 1 from iv.requests where candidate_id = $1 and kind = 'delete' and result is not null", [id])).length > 0);
  assert.equal((await t.db("select result from iv.requests where candidate_id = $1 and kind = 'delete'", [id]))[0]!.result, "將在 7 天內刪除");
  assert.equal((await t.db("select 1 from iv.candidates where id = $1", [id])).length, 1);

  // ---- 指派：面試官看得到內容，沒有任何可以改的 ----
  await lead.getByLabel("面試官").selectOption({ value: iv.account_id });
  await lead.getByRole("button", { name: "指派" }).click();
  await saved(lead, "沒有指派", async () => (await t.db("select 1 from iv.assignments where candidate_id = $1 and account_id = $2", [id, iv.account_id])).length > 0);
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

  // ---- 新版告知的連結會讓現有的同意失效：產生之前先說；沒有這回事就不說 ----
  const agreed = await f.candidate(boss.tenant_id, job, "陳範例", "chen@example.com"), asked: string[] = [];
  await f.consent(boss.tenant_id, agreed, notice, "keep");
  lead.on("dialog", (d) => { asked.push(d.message()); });
  await lead.goto(`${t.base}/candidates/${agreed}`);
  assert.doesNotMatch(await lead.locator("main").innerText(), LOSES);
  await f.notice(boss.tenant_id, `新版告知 ${tag}`);
  await lead.reload();
  const told = await lead.locator("main").innerText();
  await lead.getByRole("button", { name: /產生.*連結/ }).click();
  await until("沒有產生連結", async () => (await linkOn(lead)) !== null);
  assert.match([told, ...asked].join("\n"), LOSES);

  // ---- 結案後：不能再產生連結，也不能請 AI ----
  await t.db("update iv.candidates set status = 'closed' where id = $1", [agreed]);
  await lead.reload();
  for (const b of [lead.getByRole("button", { name: /產生.*連結/ }), askAi]) assert.ok(!(await b.count()) || await b.isDisabled());
  await visitor.context().close();
}
export default strict(candidates);
