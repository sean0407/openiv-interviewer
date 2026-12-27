// 比較與決定的畫面（真瀏覽器）。由 npm run test:pages 執行。寫功能的人不能改這個檔。
//
// 畫面的約定（其他文案、排版不限）：
//   /jobs/<職缺>             負責人有連結「比較應徵者」；其他人沒有
//   /compare/<職缺>          h1「比較應徵者」，寫出職缺名稱。不是負責人是 404。網址可以帶 ?c=<應徵者 id>，重複帶就是好幾位
//     每一版標準            region「第 n 版評分標準」；用到兩版以上時，頁面寫「評分標準版本不同」
//     每項能力              table「能力 1：…」；一位應徵者一列，姓名是 rowheader，分數在它右邊
//     分數                  連結，名稱是「<面試官> 3 分」「AI 參考 4 分」「<面試官> 證據不足」。沒有分數的只寫字：「<面試官> 還沒交分」「引用已變動」「先交出你自己的評分」
//     region「決定」        一位應徵者一個 listitem：姓名、現在的決定或「還沒決定」、連到決定頁的連結
//     選人                  超過 10 位時，group「選擇應徵者」裡每人一個 checkbox 與按鈕「比較」（可以收在 <details> 裡）；選太多時說明最多 10 位
//   /compare/<職缺>/<應徵者>  h1 是姓名。下拉「決定」（值是空字串、hire、again、no，一開始是空的）、欄位「理由」、按鈕「送出決定」；
//                           按了要再確認：瀏覽器的 confirm，或 <dialog> 裡「確定」開頭的按鈕。region「決定紀錄」列出每一筆：誰、何時、決定、理由
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { DECIDES, decisionKit, WHY } from "../decisions-kit.ts";
import { QUOTES, SKILLS, TALK } from "../scores-kit.ts";
import { openJob } from "./candidates.ts";

const LONG = "，並且說明當時的情況、負責的範圍、採取的做法與取捨，以及最後的結果";
const NAME = "歐陽測試名字特別長的應徵者歐陽測試名字特別長的應徵者";
const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
const region = (page: Page, name: string | RegExp) => page.getByRole("region", { name });
const table = (at: Page | Locator, n: number) => at.getByRole("table", { name: new RegExp(`^能力 ${n}(?!\\d)`) });
const row = (at: Locator, name: string) => at.getByRole("row").filter({ has: at.page().getByRole("rowheader", { name, exact: true }) });
const text = (page: Page) => page.locator("main").innerText();
const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(what);
};

export default async function compare(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const k = decisionKit(() => site);
  const { tenant, ids } = await openCompany(site, "比較測試公司", [
    { email: "admin@compare.test", name: "管理員", admin: true }, { email: "lead@compare.test", name: "負責人", hire: true }, { email: "second@compare.test", name: "第二位負責人", hire: true },
    { email: "peer@compare.test", name: "另一位面試官" }, { email: "iv@compare.test", name: "面試官甲" },
    ...Array.from({ length: 6 }, (_, i) => ({ email: `more${i}@compare.test`, name: `名字也很長的面試官第${i + 1}位` }))
  ]);
  const people = ids.map((me): Staff => ({ me, tenant })), [admin, lead, second, onJob, iv] = people as [Staff, Staff, Staff, Staff, Staff], more = people.slice(5);
  const title = "門市主管（比較測試）", job = await openJob(t, tenant, lead.me, title), job2 = await openJob(t, tenant, second.me, "會計（比較測試）"), plain = await openJob(t, tenant, lead.me, "店員（一般情況）");
  const join = (at: string, who: Staff, by: Staff) => t.db(`insert into iv.job_members (tenant_id, job_id, account_id, lead) select $1::uuid, $2::uuid, $3::uuid, true
    where set_config('app.me', $4, true) is not null and set_config('app.tenant', $5, true) is not null`, [tenant, at, who.me, by.me, tenant]);
  await join(job, second, lead);
  const base = { tenant, admin, lead, other: second, onJob, iv, job2 };
  const url = `${t.base}/compare/${job}`;
  const open = async (email: string) => {
    const page = await t.as(email);
    page.on("dialog", (d) => void d.accept());
    return page;
  };
  /** 每一列的姓名和分數左右並排；回傳最高的那張表。 */
  const beside = async (page: Page, width: number) => {
    await page.setViewportSize({ width, height: 700 });
    return page.getByRole("table").evaluateAll((tables, width) => {
      let high = 0;
      for (const table of tables) {
        high = Math.max(high, table.getBoundingClientRect().height);
        for (const head of table.querySelectorAll("tbody th, tbody [role=rowheader]")) {
          const a = head.getBoundingClientRect(), b = head.nextElementSibling!.getBoundingClientRect();
          if (b.left < a.right - 1 || b.top >= a.bottom) throw new Error(`${width}：${head.textContent} 的分數不在旁邊`);
        }
      }
      return high;
    }, width);
  };

  // ---- 一般情況：10 位、每人兩位面試官加 AI ----
  const p = await k.company({ ...base, job: plain }), normal: string[] = [];
  for (let i = 0; i < 10; i++) {
    const r = await k.interview(p, { name: `王小明${i}`, team: [iv, onJob], talk: TALK.slice(0, 8) });
    await k.put(r, iv, [1 + (i % 5), 3, null, 5]);
    await k.put(r, onJob, [3, 3, 3, 3]);
    await k.quoted(r);
    normal.push(r.candidate);
  }
  await k.joined(normal);
  const boss = await open("lead@compare.test");
  await boss.goto(`${t.base}/jobs/${plain}`);
  await boss.getByRole("link", { name: "比較應徵者" }).click();
  await boss.waitForURL(`${t.base}/compare/${plain}`);
  assert.equal(await boss.locator("h1").innerText(), "比較應徵者");
  assert.match(await text(boss), /店員（一般情況）/);
  assert.equal(await table(boss, 1).getByRole("rowheader").count(), 10);
  assert.deepEqual(await table(boss, 1).getByRole("rowheader").allInnerTexts(), Array.from({ length: 10 }, (_, i) => `王小明${i}`));
  assert.ok(!(await text(boss)).includes("版本不同"));
  assert.equal(await boss.getByRole("group", { name: "選擇應徵者" }).count(), 0, "10 位以內不用選");
  // 手機上兩個畫面以內看完 10 位的同一項能力
  assert.ok((await beside(boss, 320)) <= 1400, "一項能力的表太長，手機上沒辦法比較");
  await t.look(boss, "compare-plain");

  // ---- 很擠的情況：長名字、八位面試官、兩版標準、沒交、證據不足、引用變了、我自己還沒交 ----
  const c = await k.company({ ...base, job }, LONG), v2 = await k.version(c, 2, [...SKILLS.slice(0, 3), "數字分析"]);
  const many = await k.interview(c, { name: NAME, team: [iv, onJob, ...more] }), far = `${t.base}/compare/${job}/${many.candidate}`;
  await k.put(many, iv, [3, null, 2, 5]);
  await k.put(many, onJob, [1, 1, 1, 1], false, "祕密草稿");
  for (const who of more.slice(1)) await k.put(many, who, [4, 4, 4, 4]);
  await k.quoted(many);
  await k.speaker(many, 4, "interviewer"); // 第二項的引用
  const newer = await k.interview(v2, { name: "新版標準的人", team: [iv] });
  await k.put(newer, iv, [5, 4, 3, 2]);
  const mine = await k.interview(c, { name: "我也有面試的人", team: [lead, iv] });
  await k.put(mine, iv, [1, 2, 1, 2], true, "同事的祕密理由");
  await k.f.candidate(tenant, job, "還沒面試的人");
  const rest = [];
  for (let i = 0; i < 6; i++) { const r = await k.interview(c, { name: `${NAME}${i}`, team: [iv], talk: [] }); await k.put(r, iv, [2, 3, 4, 5]); rest.push(r); }

  await boss.setViewportSize({ width: 1366, height: 800 });
  await boss.goto(url);
  const first = region(boss, /^第 1 版評分標準/), next = region(boss, /^第 2 版評分標準/);
  assert.match(await text(boss), /評分標準版本不同/);
  assert.equal(await row(table(first, 1), "新版標準的人").count(), 0, "不同版的分數不能放在同一張表");
  assert.match(await row(table(next, 1), "新版標準的人").innerText(), /面試官甲\s*5 分/);
  assert.equal(await first.getByRole("table").count(), 4);
  const line = (n: number, name = NAME) => row(table(first, n), name);
  assert.match(await line(1).innerText(), /面試官甲\s*3 分/);
  assert.match(await line(1).innerText(), /另一位面試官\s*還沒交分/);
  assert.match(await line(1).innerText(), /名字也很長的面試官第1位\s*還沒交分/, "被指派、還沒寫的人");
  assert.match(await line(2).innerText(), /面試官甲\s*證據不足/);
  assert.match(await line(2).innerText(), /引用已變動/);
  assert.match(await line(1, "我也有面試的人").innerText(), /先交出你自己的評分/);
  const raw = await (await boss.goto(url))!.text();
  for (const secret of ["祕密草稿", "祕密理由", "lin.test@example.com"]) assert.ok(!raw.includes(secret), secret);
  assert.doesNotMatch(await text(boss), DECIDES);
  assert.doesNotMatch(await text(boss), /(?<![\d.])0 分/);
  const verdicts = region(boss, /^決定/), item = (name: string) => verdicts.getByRole("listitem").filter({ hasText: name }).first();
  assert.match(await item(NAME).innerText(), /還沒決定/);
  assert.match(await item("還沒面試的人").innerText(), /還沒決定/);
  assert.doesNotMatch(await item("我也有面試的人").innerText(), /還沒決定/, "還沒交分時不能說有沒有決定");
  for (const width of [320, 375, 1366]) await beside(boss, width);
  await t.look(boss, "compare-crowded");
  await t.look(boss, "compare-crowded", true);

  // ---- 分數點回原話 ----
  await boss.goto(url);
  assert.equal(await line(1).getByRole("link", { name: /面試官甲\s*3 分/ }).getAttribute("href"), `/scores/${many.id}#talk`);
  await line(1).getByRole("link", { name: /AI 參考\s*5 分/ }).click();
  await boss.waitForURL(`${t.base}/scores/${many.id}#line-${many.lines[1]}`);
  const said = boss.locator(`[id="line-${many.lines[1]}"]`);
  await said.waitFor();
  assert.ok((await said.innerText()).includes(QUOTES[0]!));
  await until("點過去沒有捲到那一句", () => said.evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight; }));

  // ---- 不是負責人：404，職缺頁也沒有連結 ----
  for (const email of ["iv@compare.test", "peer@compare.test", "admin@compare.test"]) {
    const out = await t.as(email);
    for (const at of [url, far]) assert.equal((await out.goto(at))!.status(), 404, `${email} ${at}`);
    if ((await out.goto(`${t.base}/jobs/${job}`))!.status() === 200) assert.equal(await out.getByRole("link", { name: "比較應徵者" }).count(), 0, email);
  }
  await join(job2, lead, second);
  assert.equal((await boss.goto(`${t.base}/compare/${job2}/${many.candidate}`))!.status(), 404, "網址的職缺和應徵者對不上");
  assert.equal((await boss.goto(`${url}?c=${await k.f.candidate(tenant, job2, "別的職缺的人")}`))!.status(), 404);

  // ---- 做決定：一開始是空的；看頁面不會寫；沒選、沒理由都擋，字還在 ----
  await boss.goto(url);
  await item(NAME).getByRole("link").click();
  await boss.waitForURL(far);
  assert.equal(await boss.locator("h1").innerText(), NAME);
  const choice = (page: Page) => page.getByRole("combobox", { name: /^決定/ }), reason = (page: Page) => page.getByRole("textbox", { name: /^理由/ });
  const send = async (page: Page) => {
    await button(page, "送出決定").click();
    await button(page.getByRole("dialog"), "確定").click({ timeout: 700 }).catch(() => {});
  };
  const alert = (page: Page, has: RegExp) => page.getByRole("alert").filter({ hasText: has }).first().waitFor();
  assert.equal(await choice(boss).inputValue(), "");
  assert.equal(await reason(boss).inputValue(), "");
  assert.doesNotMatch(await text(boss), DECIDES);
  assert.match(await text(boss), /年齡.*婚育.*健康/);
  assert.equal((await k.rows(many.candidate)).length, 0);
  await reason(boss).fill(WHY);
  await send(boss);
  await alert(boss, /選/);
  assert.equal(await reason(boss).inputValue(), WHY);
  await choice(boss).selectOption("no");
  await reason(boss).fill("太短");
  await send(boss);
  await alert(boss, /5 個字/);
  assert.deepEqual([await choice(boss).inputValue(), await reason(boss).inputValue()], ["no", "太短"]);
  assert.equal((await k.rows(many.candidate)).length, 0);

  // ---- 按了不確認就不寫；確認才寫。另一位負責人的舊畫面不會蓋掉它 ----
  const other = await open("second@compare.test");
  await other.goto(far);
  const careful = await t.as("lead@compare.test");
  let asked = 0;
  careful.on("dialog", (d) => { asked += 1; void d.dismiss(); });
  await careful.goto(far);
  await choice(careful).selectOption("hire");
  await reason(careful).fill(WHY);
  await button(careful, "送出決定").click();
  await until("送出前沒有再確認", async () => asked > 0 || (await careful.getByRole("dialog").count()) > 0);
  assert.equal((await k.rows(many.candidate)).length, 0);
  await careful.context().close();
  const why = `${WHY}${LONG.repeat(20)}`;
  await choice(boss).selectOption("again");
  await reason(boss).fill(why);
  await send(boss);
  await until("決定沒有存", async () => (await k.rows(many.candidate)).length === 1);
  const log = (page: Page) => region(page, /^決定紀錄/);
  await log(boss).getByText(WHY).first().waitFor();
  await choice(other).selectOption("no");
  await reason(other).fill("盤點說不出具體的做法。");
  await send(other);
  await alert(other, /改過|變/);
  assert.deepEqual([await choice(other).inputValue(), await reason(other).inputValue()], ["no", "盤點說不出具體的做法。"], "被擋下時字還在");
  assert.equal((await k.rows(many.candidate)).length, 1);

  // ---- 改決定：看過最新的再送；兩筆都留著，新的在前；表單不替人預填 ----
  await other.reload();
  assert.equal(await choice(other).inputValue(), "", "不能預選上一次的決定");
  await choice(other).selectOption("no");
  await reason(other).fill("盤點說不出具體的做法。");
  await send(other);
  await until("改決定沒有存", async () => (await k.rows(many.candidate)).length === 2);
  await log(other).getByText("盤點說不出具體的做法。").waitFor();
  const words = await log(other).innerText();
  assert.ok(words.indexOf("盤點說不出") < words.indexOf(WHY), "新的在前");
  for (const has of ["負責人", "第二位負責人", String(new Date().getFullYear())]) assert.ok(words.includes(has), has);
  await t.look(other, "compare-decision");
  await t.look(other, "compare-decision", true);
  await boss.goto(url);
  assert.doesNotMatch(await item(NAME).innerText(), /還沒決定/);

  // ---- 竄改：把送出的應徵者換成別家公司的，寫不進去 ----
  const target = rest[0]!, foreign = await foreignCandidate(t, site);
  const count = async () => (await t.db("select count(*)::int as n from iv.decisions"))[0]!.n as number, start = await count();
  await boss.goto(`${url}/${target.candidate}`);
  await boss.route("**/*", async (r) => {
    const q = r.request();
    if (q.method() !== "POST" || !q.headers()["next-action"]) return r.fallback();
    await r.continue({ postData: q.postDataBuffer()!.toString("utf8").replaceAll(target.candidate, foreign) });
  });
  await choice(boss).selectOption("hire");
  await reason(boss).fill(WHY);
  await send(boss);
  await alert(boss, /找不到|權限/);
  assert.equal(await count(), start);
  await boss.unroute("**/*");

  // ---- 自己還沒交分：決定頁沒有表單，說明要先交分，也不說有沒有決定 ----
  boss.removeAllListeners("dialog");
  boss.on("dialog", (d) => void d.accept());
  await boss.goto(`${url}/${mine.candidate}`);
  assert.match(await text(boss), /先交出你自己的評分/);
  assert.equal(await button(boss, "送出決定").count(), 0);
  const quiet = await text(boss);
  await other.goto(`${url}/${mine.candidate}`);
  await choice(other).selectOption("no");
  await reason(other).fill("祕密的決定理由");
  await send(other);
  await until("決定沒有存", async () => (await k.rows(mine.candidate)).length === 1);
  const after = await (await boss.goto(`${url}/${mine.candidate}`))!.text();
  assert.ok(!after.includes("祕密的決定理由"));
  assert.equal(await text(boss), quiet);

  // ---- 打到一半離開先問 ----
  await other.goto(`${url}/${target.candidate}`);
  other.removeAllListeners("dialog");
  let left = 0;
  other.on("dialog", (d) => { left += 1; void d.dismiss(); });
  await reason(other).fill("打到一半的理由");
  await other.getByRole("navigation", { name: "主選單" }).getByRole("link", { name: "應徵者" }).click();
  await until("離開前沒有問", async () => left === 1);
  assert.deepEqual([other.url(), await reason(other).inputValue()], [`${url}/${target.candidate}`, "打到一半的理由"]);

  // ---- 超過 10 位：前 10 位，可以另外選；選太多說得出上限 ----
  for (let i = 0; i < 3; i++) await k.f.candidate(tenant, job, `後來加入的第${i + 1}位`);
  await boss.goto(url);
  const pick = boss.getByRole("group", { name: "選擇應徵者" });
  if (!(await pick.isVisible())) await boss.locator("main summary").filter({ hasText: /選/ }).click();
  assert.equal(await pick.getByRole("checkbox").count(), 13);
  assert.equal(await pick.getByRole("checkbox", { checked: true }).count(), 10, "現在比較的是哪幾位");
  await t.look(boss, "compare-choose");
  for (const box of await pick.getByRole("checkbox").all()) await box.check();
  await button(pick, "比較").click();
  await boss.getByText(/最多[^。]*10 位/).first().waitFor();
  await boss.goto(`${url}?c=${newer.candidate}&c=${many.candidate}`);
  assert.equal(await region(boss, /^決定/).getByRole("listitem").count(), 2);
  assert.equal(await row(table(region(boss, /^第 1 版評分標準/), 1), NAME).count(), 1);
}

/** 別家公司的應徵者。 */
async function foreignCandidate(t: Pages, site: Db): Promise<string> {
  const { tenant, ids } = await openCompany(site, "別家比較測試公司", [{ email: "lead@far-compare.test", name: "別家負責人", hire: true, admin: true }]);
  return decisionKit(() => site).f.candidate(tenant, await openJob(t, tenant, ids[0]!, "別家的職缺"), "別家的人");
}
