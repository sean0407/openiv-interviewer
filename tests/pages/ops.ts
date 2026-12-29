// 停止 AI、停止新公司登記時的畫面（真瀏覽器）。由 npm run test:pages 與 node tests/ops-verify.ts 執行。寫功能的人不能改這個檔。
// 畫面的約定：停止 AI 時，職缺頁、應徵者頁與評分頁（交分後）寫出「AI」「暫停」，沒有 AI 按鈕，手動的都照常；/signup 停止時寫「暫停註冊」，沒有表單，登入照常。
// 停止不必重新部署：開關直接改資料庫，下一次載入就要變。已經開著的頁面按下去也要說清楚，填的內容留著。每個入口都要按過，清單在 tests/ops-ai-kit.ts。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";
import { button, field, group, newJob, press, reply, save } from "../jobs-pages-kit.ts";
import { ENTRIES } from "../ops-ai-kit.ts";
import { strict } from "../pages-strict.ts";
import { reply as scored, scoreKit } from "../scores-kit.ts";
import { taxId } from "../signup-kit.ts";

type Who = { me: string; tenant: string };
async function ops(t: Pages) {
  const turn = (name: "ai" | "signup", stopped: boolean) => t.db("update iv.ops_switches set stopped = $2 where name = $1", [name, stopped]);
  const paused = /AI[^。]*暫停/, tag = randomUUID().slice(0, 8), f = fixtures(t.db);
  assert.ok((await t.db("select to_regclass('iv.ops_switches') as x"))[0]!.x, "還沒有 db/0011_ops.sql");
  const pressed: string[] = [];
  /** 停止前就打開的頁面，停止後才按：伺服器說暫停，畫面也說；不會怪用量。 */
  const old = async (url: string, page: Page, b: Locator) => {
    await b.waitFor();
    await turn("ai", true);
    const [r] = await Promise.all([page.waitForResponse((x) => new URL(x.url()).pathname === url), press(page, b)]), got = (await r.json()) as { ok?: string; error?: string; data?: unknown };
    assert.deepEqual([r.status(), got.ok, got.data], [200, undefined, undefined], url);
    assert.match(got.error!, paused, url);
    assert.match(got.error!, /手動/, url);
    assert.doesNotMatch(got.error!, /上限|下個月/, url);
    await page.getByRole("alert").filter({ hasText: got.error! }).first().waitFor();
    pressed.push(url);
  };
  try {
    // ---- 職缺頁：先開著一頁，再停止 ----
    const page = await t.as("lead@a.test");
    page.on("dialog", (d) => void d.accept());
    const url = await newJob(t, page, `停止 AI 時手動寫 ${tag}`), ai = button(page, "用 AI 產生");
    t.answer("standard", reply());
    await old("/jobs/ask", page, ai);
    assert.equal(await group(page, 1).count(), 0, "停止了還填進草稿");
    await page.reload();
    await page.getByText(paused).first().waitFor();
    assert.equal(await ai.count(), 0, "停止時還有 AI 按鈕");
    await button(page, "新增能力").click();
    await field(group(page, 1), "能力名稱").fill("停止時手動寫的");
    await field(group(page, 1), "題目 1").fill("請說一次實際經過");
    await save(t, page, url, "停止時手動寫的");
    await t.look(page, "ops-ai-job");

    // ---- 應徵者頁：有同意、有履歷，也不能請 AI；手動追問照常 ----
    const { tenant_id } = (await t.db("select tenant_id from iv.jobs where id = $1", [url.split("/").pop()]))[0]!;
    const id = await f.candidate(tenant_id, url.split("/").pop()!, `停止測試 ${tag}`), notice = await f.notice(tenant_id);
    await f.link(tenant_id, id, notice);
    await f.consent(tenant_id, id, notice, "ai_score");
    await f.resume(tenant_id, id, "虛構履歷：帶領 8 人團隊。");
    // 先開著一頁、看過遮蔽的內容，再停止
    await turn("ai", false);
    t.answer("resume", { follow_ups: [{ ask: "AI 寫的追問", quote: "帶領 8 人團隊" }] });
    await page.goto(`${t.base}/candidates/${id}`);
    const asked = page.getByLabel(/^追問/).first();
    await asked.fill("停止前就在寫的追問");
    await button(page, "請 AI").click();
    await old("/candidates/suggest", page, button(page, "確認"));
    assert.equal(await asked.inputValue(), "停止前就在寫的追問", "填的內容不見了");
    assert.ok(!(await page.locator("main").innerText()).includes("AI 草稿"));
    assert.ok(!JSON.stringify(await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id])).includes("AI 寫的追問"));
    await page.goto(`${t.base}/candidates/${id}`);
    await page.getByText(paused).first().waitFor();
    const ask = page.getByRole("button", { name: /^請 AI/ });
    if (await ask.count()) assert.ok(await ask.first().isDisabled() || (await ask.first().getAttribute("aria-disabled")) === "true", "停止時還能請 AI");
    await page.getByLabel(/^追問/).first().fill("停止時手動寫的追問");
    await button(page, "儲存追問").click();
    for (let i = 0; !JSON.stringify(await t.db("select follow_ups from iv.resumes where candidate_id = $1", [id])).includes("停止時手動寫的追問"); i++) { assert.ok(i < 100, "手動的追問沒有存到"); await page.waitForTimeout(100); }
    await t.look(page, "ops-ai-candidate");
    await turn("ai", false);
    await page.goto(url);
    await ai.waitFor();
    assert.equal(await page.getByText(paused).count(), 0);

    // ---- 評分頁：負責人先開著一頁再停止；面試官手動評分、存草稿、交分都照常 ----
    const site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = scoreKit(() => site), mail = (who: string) => `${who}@s${tag}.test`;
    const { tenant, ids } = await openCompany(site, `停止評分公司 ${tag}`, [{ email: mail("admin"), name: "管理員", admin: true }, { email: mail("lead"), name: "負責人", hire: true }, { email: mail("other"), name: "別的負責人", hire: true }, { email: mail("peer"), name: "另一位面試官" }, { email: mail("iv"), name: "面試官" }]);
    const [admin, lead, other, onJob, iv] = ids.map((me) => ({ me, tenant })) as [Who, Who, Who, Who, Who];
    const r = await k.interview(await k.company({ tenant, admin, lead, other, onJob, iv, job: await openJob(t, tenant, lead.me, "門市主管（停止 AI）"), job2: await openJob(t, tenant, other.me, "會計") })), sheet = `${t.base}/scores/${r.id}`;
    const boss = await t.as(mail("lead")), rater = await t.as(mail("iv")), machine = (at: Page) => at.getByRole("region", { name: /^AI 參考分數/ });
    const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 100, what); await rater.waitForTimeout(100); } };
    for (const p of [boss, rater]) p.on("dialog", (d) => void d.accept());
    t.answer("score", scored());
    await boss.goto(sheet);
    const please = button(boss, "請 AI");
    await old("/scores/ask", boss, please);
    assert.equal((await k.machine(r)).length, 0, "停止了還存 AI 分數");
    await until("按了被擋之後，按鈕要停用或拿掉，不用重新整理", async () => (await please.count()) === 0 || please.isDisabled());
    await machine(boss).getByText(paused).first().waitFor(); // 停用之後原因還看得到
    await boss.reload();
    await machine(boss).getByText(paused).first().waitFor();
    assert.equal(await please.count(), 0, "停止時還有 AI 按鈕");
    await t.look(boss, "ops-ai-scores");
    await rater.goto(sheet);
    assert.equal(await machine(rater).count(), 0, "還沒交分的不能看到 AI 那一區");
    const pick = (n: number) => group(rater, n).getByLabel(/^分數/);
    await pick(1).selectOption("4");
    await group(rater, 1).getByLabel(/^理由/).fill("停止時手動寫的理由");
    // 草稿存進資料庫了、回覆還沒到畫面：這時按交分要說得出原因，不能先問「確定交分？」，也不能替人排隊交出去
    let open = () => {};
    const gate = new Promise<void>((ok) => { open = ok; }), asks: string[] = [], wait = rater.getByRole("status").filter({ hasText: "上一次還在儲存，請等一下再按" });
    rater.on("dialog", (d) => asks.push(d.message()));
    const post = (x: URL) => x.pathname === `/scores/${r.id}`;
    await rater.route(post, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const got = await route.fetch();
      await gate;
      await route.fulfill({ response: got });
    });
    await button(rater, "存草稿").click();
    await until("停止時草稿沒有存到", async () => JSON.stringify(await k.plain(r, iv)).includes("停止時手動寫的理由"));
    for (const n of [2, 3, 4]) await pick(n).selectOption("3");
    try {
      await button(rater, "交分").click();
      await wait.waitFor({ timeout: 5000 });
      assert.deepEqual(asks, [], "還不能交就先問了確定交分");
      await t.look(rater, "ops-form-wait");
      // 用鍵盤也一樣
      await button(rater, "交分").press("Enter");
      assert.deepEqual(asks, []);
    } finally { open(); }
    const saved = rater.getByRole("status").filter({ hasText: /草稿/ }).first();
    await saved.waitFor();
    await rater.locator('form[aria-busy="true"]').waitFor({ state: "detached" });
    assert.equal(await wait.count(), 0, "存好了還說在儲存");
    await rater.unroute(post);
    await rater.waitForTimeout(500);
    assert.ok((await k.mine(r, iv)).every((y) => !y.submitted_at), "剛才那一下被排隊交出去了");
    await press(rater, button(rater, "交分"));
    assert.equal(asks.length, 1, "等一下再按，要照常問一次");
    await until("停止時交不出去", async () => { const x = await k.mine(r, iv); return x.length === 4 && x.every((y) => y.submitted_at); });
    await machine(rater).getByText(paused).first().waitFor();
    assert.equal(await button(rater, "請 AI").count(), 0);
    await turn("ai", false);
    await boss.reload();
    await please.click();
    await machine(boss).or(boss.getByRole("group", { name: /^AI 參考，/ })).getByText("理由1").first().waitFor();
    assert.equal((await k.machine(r)).length, 4, "恢復後要能用");
    assert.equal(await boss.getByText(paused).count(), 0);
    assert.deepEqual(pressed.sort(), Object.keys(ENTRIES).sort(), "有入口沒有從舊頁面按過");

    // ---- 註冊頁：先開著填好，再停止 ----
    const visitor = await (await t.browser.newContext({ viewport: { width: 375, height: 700 } })).newPage(), company = `虛構停止門市 ${tag}`;
    await visitor.goto(`${t.base}/signup`);
    await visitor.getByLabel("公司名稱").fill(company);
    await visitor.getByLabel(/^統一編號/).fill(taxId());
    await visitor.getByLabel("公司 Email").fill(`boss@c${tag}.test`);
    await visitor.getByLabel("你的姓名").fill("王測試");
    await turn("signup", true);
    await button(visitor, "寄驗證碼給我").click();
    await visitor.getByRole("alert").filter({ hasText: /暫停/ }).first().waitFor();
    assert.equal(await visitor.getByLabel("公司名稱").inputValue(), company, "填的內容不見了");
    assert.equal((await t.db("select 1 from iv.signups where email = $1", [`boss@c${tag}.test`])).length, 0);
    await visitor.reload();
    await visitor.getByText("暫停註冊").first().waitFor();
    assert.equal(await visitor.locator("form").count(), 0, "停止時還有表單");
    await t.look(visitor, "ops-signup");
    await visitor.getByRole("link", { name: "回到登入" }).click();
    await visitor.waitForURL(/\/login$/);
    await t.as("admin@a.test"); // 已經有的公司照常登入
    await turn("signup", false);
    await visitor.goto(`${t.base}/signup`);
    await visitor.getByLabel("公司名稱").waitFor();
  } finally {
    await turn("ai", false);
    await turn("signup", false);
  }
}

export default strict(ops);
