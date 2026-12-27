// 付款、評分、結案和桌面收音合起來的畫面。App 用 live.ts 的假外殼；規則在 tests/company-join.test.ts。
//   主選單  管理員又負責職缺的人看得到全部七項；320 寬自動換行，每一項都是一行字，不橫向捲動
//   App 裡  /pay 只說請在瀏覽器操作；/closing/<id> 不能下載，其他照舊
//   App 的「確定嗎？」  在頁面裡問，按了確定才做；confirm() 在 App 裡跳不出來
//   收音中被結案  說是結案、刪了幾句，不說應徵者撤回；還沒刪的說不會再存
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

const ALL = ["職缺", "應徵者", "面試", "評分", "成員", "購買場次", "告知頁"];

async function companyJoin(t: Pages) {
  const tag = randomUUID().slice(0, 8), mail = `boss.${tag}@join.test`, f = fixtures(t.db);
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `子公司名稱特別長的零售股份有限公司 ${tag}`, [{ email: mail, name: "子管理員兼負責人", admin: true, hire: true }]);
  const me = ids[0]!, own = { tenant_id: tenant }, job = await openJob(t, tenant, me, `合併 ${tag}`);
  const standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  await f.add("quota_ledger", { ...own, kind: "trial", amount: 3 });
  const notice = await f.notice(tenant), candidate = await f.candidate(tenant, job, "收音中的應徵者");
  await f.link(tenant, candidate, notice);
  await f.consent(tenant, candidate, notice, "transcript");
  await f.add("assignments", { ...own, candidate_id: candidate, account_id: me });
  const room = (await f.add("interviews", { ...own, candidate_id: candidate, standard_id: standard, mode: "room", status: "live", started_at: new Date() })).id as string;

  const token = randomBytes(32).toString("base64url");
  await f.add("devices", { ...own, account_id: me, token_hash: createHash("sha256").update(token).digest("hex") });
  const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200);
  const ctx = await t.browser.newContext();
  await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);
  const app = await ctx.newPage();
  app.setDefaultTimeout(8000);
  await app.addInitScript(BRIDGE);
  const push = (m: object) => app.evaluate((x) => (window as unknown as { app: { push: (m: object) => void } }).app.push(x), m);
  const web = await t.as(mail);

  /** 每個連結的文字只佔一行，也沒有被擠窄。 */
  const menu = async (page: Page) => {
    const links = page.getByRole("navigation", { name: "主選單" }).getByRole("link");
    assert.deepEqual(await links.allTextContents(), ALL);
    for (const width of [320, 375, 521, 640, 761]) {
      await page.setViewportSize({ width, height: 700 });
      for (const { text, lines, right } of await links.evaluateAll((all) => all.map((a) => { const s = document.createRange(); s.selectNodeContents(a); return { text: a.textContent, lines: new Set([...s.getClientRects()].map((x) => Math.round(x.top))).size, right: a.getBoundingClientRect().right }; }))) {
        assert.equal(lines, 1, `${width} 寬時「${text}」折成好幾行`);
        assert.ok(right <= width, `${width} 寬時「${text}」超出畫面`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} 寬可以橫向捲動`);
      assert.ok((await page.locator("header .brand").boundingBox())!.width >= 60, `${width} 寬時公司名稱被擠到看不見`);
    }
  };
  await web.goto(t.base);
  await menu(web);
  await t.look(web, "join-menu");

  await app.goto(`${t.base}/pay`);
  await app.locator("main").getByText(/請在瀏覽器操作/).waitFor();
  assert.deepEqual([await app.locator("main form").count(), await app.locator("main").getByRole("button").count(), await app.getByText("購買紀錄").count()], [0, 0, 0]);
  await menu(app);
  await t.look(app, "join-pay-app");
  await web.goto(`${t.base}/pay`);
  await web.getByRole("heading", { name: /購買紀錄/ }).waitFor();
  assert.equal(await web.getByText(/請在瀏覽器操作/).count(), 0);

  // 結案前：說明正在收音的電腦會怎樣
  await app.goto(`${t.base}/closing/${candidate}`);
  await app.getByText(/正在收音的電腦也會停下來.*沒存到公司.*刪掉/).waitFor();
  assert.equal(await app.getByRole("button", { name: /下載/ }).count(), 0);
  await app.getByText(/App 裡不能下載/).waitFor();
  await t.look(app, "join-closing-app");
  // App 的視窗不會跳出 confirm()：「確定嗎？」要在頁面裡問。先不要、按 Esc 都不會結案
  const close = app.getByRole("button", { name: "結案", exact: true }), sure = app.getByRole("dialog");
  let popped = 0;
  app.on("dialog", (d) => { popped++; void d.dismiss(); });
  await close.click();
  await sure.getByText(/確定結案？1 場正在進行的面試會馬上結束/).waitFor();
  await t.look(app, "join-sure-app");
  await sure.getByRole("button", { name: "先不要" }).click();
  await close.click();
  await app.keyboard.press("Escape");
  assert.equal(await sure.count(), 0);
  assert.deepEqual(await t.db("select 1 from iv.closings where candidate_id = $1", [candidate]), []);
  // 確定了就真的做：另一位應徵者從頭到尾都在 App 裡結案
  const other = await f.candidate(tenant, job, "在App裡結案的應徵者");
  await app.goto(`${t.base}/closing/${other}`);
  await close.click();
  await sure.getByRole("button", { name: "確定" }).click();
  await app.getByRole("heading", { name: "目前狀態" }).waitFor();
  assert.equal((await t.db("select 1 from iv.closings where candidate_id = $1", [other])).length, 1);
  assert.equal(popped, 0, "App 裡還在用 confirm()");
  await web.goto(`${t.base}/closing/${candidate}`);
  assert.equal(await web.getByRole("button", { name: "下載給應徵者的副本" }).count(), 1);

  // 收音中，負責人在別的地方結案
  await app.goto(`${t.base}/interviews/${room}`);
  const said = ["結案前就存好的一句", "還沒存的第一句", "還沒存的第二句"].map((text, i) => ({ client_id: randomUUID(), speaker: "candidate", text, start_ms: i * 2000, end_ms: i * 2000 + 900, saved: i === 0 }));
  await push({ interview: room, phase: "listening", waiting: 2, lines: said });
  await app.getByRole("button", { name: "停止收音" }).waitFor();
  web.once("dialog", (d) => void d.accept());
  await web.getByRole("button", { name: "結案", exact: true }).click();
  await web.getByRole("heading", { name: "目前狀態" }).waitFor();
  const alert = app.locator('main [role="alert"]');
  // 送字時先知道，再查的那一次還沒問到（例如斷線）：字還在這台電腦
  await push({ phase: "idle", problem: "candidate_closed" });
  await app.getByText(/還沒存的 2 句不會再存.*連上網路.*刪掉/).waitFor();
  assert.equal(await app.getByText(/10 分鐘/).count(), 0, "App 會馬上再查，不用等 10 分鐘");
  assert.equal(await app.getByText(/正在存|自動補送/).count(), 0);
  await t.look(app, "join-closed-waiting");
  // 查詢時知道：已經刪了
  await push({ problem: "no_consent", dropped: 2, waiting: 0, gone: said.slice(1).map((l) => l.client_id) });
  await alert.getByText(/已經結案.*2 句已經刪掉/).waitFor();
  assert.doesNotMatch(await alert.innerText(), /撤回|重新同意/);
  await app.getByText("結案前就存好的一句").waitFor();
  await t.look(app, "join-closed");

  await web.goto(`${t.base}/closing/${candidate}`);
  await web.getByText(/面試官的電腦裡如果還有沒存到公司的句子/).waitFor();
  await t.look(web, "join-wipe");
  await ctx.close();
}
export default strict(companyJoin);
