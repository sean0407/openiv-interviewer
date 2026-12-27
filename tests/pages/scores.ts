// 評分的畫面（真瀏覽器）。由 npm run test:pages 執行。寫功能的人不能改這個檔。
//
// 畫面的約定（其他文案、排版不限）：
//   /scores             h1「評分」；每一場是連到 /scores/<面試 id> 的連結，裡面有姓名與「還沒評分」「草稿」「已交分」其中一個
//   /scores/<id>        h1 是姓名；看不到的人是 404
//     每項能力          一個 group，名稱以「能力 1」「能力 2」開頭。裡面有下拉「分數」（值是空字串、1 到 5、none＝證據不足，一開始是空的）與欄位「理由」
//     按鈕              「存草稿」「交分」。按「交分」要再確認一次：瀏覽器的 confirm，或 <dialog> 裡「確定」開頭的按鈕
//     逐字稿            role=region，名稱「逐字稿」；看得出每一句是誰說的
//     還沒交分          寫明「交分後」才看得到別人與 AI 的分數；沒有下面兩區，網頁原始碼裡也不能有
//     交分後            分數不能再改；region「其他面試官」與「AI 參考分數」。AI 那區寫明只供參考、由人決定；
//                       每個分數旁有應徵者原話，沒有證據寫「證據不足」，引用變了寫「引用已變動」；還沒評過時有「請 AI…」按鈕
//   POST /scores/ask    用 core/ask.ts 的 askRoute，input 是 { interview }；畫面用 useAsk 與 <AskNote>
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { reply, scoreKit, SKILLS, TALK, type Talk } from "../scores-kit.ts";
import { openJob } from "./candidates.ts";

const LONG = "，並且說明當時的情況、負責的範圍、採取的做法與取捨，以及最後的結果";
const NAME = "歐陽測試名字特別長的應徵者歐陽測試名字特別長的應徵者";
const DECIDES = /(?:建議|推薦|應該|可以|不)(?:不要|不|直接)?錄取/;
const group = (page: Page, n: number) => page.getByRole("group", { name: new RegExp(`^能力 ${n}(?!\\d)`) });
const score = (page: Page, n: number) => group(page, n).getByLabel(/^分數/);
const reason = (page: Page, n: number) => group(page, n).getByLabel(/^理由/);
const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
const region = (page: Page, name: string) => page.getByRole("region", { name: new RegExp(`^${name}`) });
const alert = (page: Page, has: RegExp) => page.getByRole("alert").filter({ hasText: has }).first().waitFor();
const text = (page: Page) => page.locator("main").innerText();
const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(what);
};

export default async function scores(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const k = scoreKit(() => site);
  const { tenant, ids } = await openCompany(site, "評分測試公司", [
    { email: "admin@score.test", name: "管理員", admin: true }, { email: "lead@score.test", name: "負責人", hire: true }, { email: "other@score.test", name: "別的負責人", hire: true },
    { email: "peer@score.test", name: "另一位面試官" }, { email: "iv@score.test", name: "面試官" }
  ]);
  const [admin, lead, other, onJob, iv] = ids.map((me) => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff];
  type Staff = { me: string; tenant: string };
  const job = await openJob(t, tenant, lead.me, "門市主管（評分測試）"), job2 = await openJob(t, tenant, other.me, "會計");
  const c = await k.company({ tenant, admin, lead, other, onJob, iv, job, job2 }, LONG);
  const talk: Talk = [...TALK, ...Array.from({ length: 30 }, (_, i): Talk[number] => (i % 2 ? ["candidate", `第 ${i} 句${LONG.repeat(4)}`] : ["interviewer", `那這個呢${LONG}？`])), ["candidate", `https://example.com/${"a".repeat(300)}`]];
  const r = await k.interview(c, { name: NAME, talk }), url = `${t.base}/scores/${r.id}`;

  /** 按「交分」並確認。 */
  const hand = async (page: Page) => {
    await button(page, "交分").click();
    await button(page.getByRole("dialog"), "確定").click({ timeout: 700 }).catch(() => {});
  };
  const open = async (email: string) => {
    const page = await t.as(email);
    page.on("dialog", (d) => void d.accept());
    return page;
  };

  // ---- 清單與看不到的人 ----
  const page = await open("iv@score.test");
  await page.goto(`${t.base}/scores`);
  assert.equal(await page.locator("h1").innerText(), "評分");
  const item = page.locator(`a[href="/scores/${r.id}"]`);
  assert.match(await item.innerText(), /還沒評分/);
  assert.ok((await item.innerText()).includes(NAME));
  await t.look(page, "scores-list");
  for (const email of ["admin@score.test", "other@score.test"]) {
    const out = await t.as(email);
    assert.equal((await out.goto(url))!.status(), 404, email);
    await out.goto(`${t.base}/scores`);
    assert.ok(!(await text(out)).includes(NAME), email);
  }

  // ---- 交分前：別人與 AI 打了分，畫面與網頁原始碼都一樣，也沒有那兩區 ----
  await page.goto(url);
  assert.equal(await page.locator("h1").innerText(), NAME);
  const before = await text(page);
  assert.match(before, /交分後/);
  await k.put(r, onJob, [1, 2, 2, 1], true, "同事寫的祕密理由");
  await k.putAi(r, [5, 4, 3, null], "機器寫的祕密理由");
  const raw = await (await page.goto(url))!.text();
  assert.equal(await text(page), before);
  for (const secret of ["祕密理由", onJob.me, "另一位面試官"]) assert.ok(!raw.includes(secret) && !(await page.content()).includes(secret), secret);
  assert.deepEqual([await region(page, "其他面試官").count(), await region(page, "AI 參考分數").count(), await button(page, "請 AI").count()], [0, 0, 0]);
  const said = await region(page, "逐字稿").innerText();
  assert.ok(said.includes(TALK[1]![1]) && /應徵者/.test(said) && /面試官/.test(said) && /不確定/.test(said));

  // ---- 還沒交分就直接問 AI：回答和還沒有 AI 分數的那一場一模一樣 ----
  t.answer("score", reply());
  const fresh = await k.interview(c, { name: "陳範例" });
  const post = (id: string) => page.evaluate(async ([tenant, interview]) => {
    const x = await fetch("/scores/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tenant, input: { interview } }) });
    return [x.status, await x.text()];
  }, [tenant, id]);
  const refused = await post(r.id);
  assert.equal(refused[0], 200);
  assert.match(JSON.parse(refused[1] as string).error, /權限/);
  assert.deepEqual(await post(fresh.id), refused);
  assert.equal((await k.machine(fresh)).length, 0);

  // ---- 草稿：沒選的是空的；存了之後重新整理還在 ----
  for (let n = 1; n <= 4; n++) assert.equal(await score(page, n).inputValue(), "");
  await score(page, 1).selectOption("3");
  await reason(page, 1).fill(`我的理由${LONG.repeat(5)}`);
  await score(page, 2).selectOption("none");
  await button(page, "存草稿").click();
  await until("草稿沒有存好", async () => (await k.mine(r, iv)).length === 2);
  assert.deepEqual((await k.mine(r, iv)).map((x) => [x.score, x.submitted_at]), [[3, null], [null, null]]);
  await page.reload();
  assert.deepEqual(await Promise.all([1, 2, 3].map((n) => score(page, n).inputValue())), ["3", "none", ""]);
  const list = await page.context().newPage();
  await list.goto(`${t.base}/scores`);
  assert.match(await list.locator(`a[href="/scores/${r.id}"]`).innerText(), /草稿/);

  // ---- 少選就交：說得出是哪一項，打的字還在 ----
  await score(page, 3).selectOption("4");
  await reason(page, 3).fill("還沒存的字");
  await hand(page);
  await alert(page, new RegExp(SKILLS[3]!));
  assert.equal(await reason(page, 3).inputValue(), "還沒存的字");
  assert.ok((await k.mine(r, iv)).every((x) => !x.submitted_at));
  await t.look(page, "scores-before");
  await t.look(page, "scores-before", true);

  // ---- 交分：之後不能改，看得到別人與 AI 的，原話看得到 ----
  const old = await page.context().newPage();
  old.on("dialog", (d) => void d.accept());
  await old.goto(url);
  await score(page, 4).selectOption("5");
  await hand(page);
  await region(page, "AI 參考分數").waitFor();
  assert.deepEqual((await k.plain(r, iv)).map((x) => x.score), [3, null, 4, 5]);
  assert.equal(await page.locator("main select:enabled, main textarea:enabled").count(), 0, "交出後不能再改");
  assert.equal(await button(page, "交分").count(), 0);
  assert.match(await region(page, "其他面試官").innerText(), /同事寫的祕密理由1/);
  const machine = await region(page, "AI 參考分數").innerText();
  assert.match(machine, /機器寫的祕密理由1/);
  assert.ok(machine.includes(TALK[1]![1]), "原話");
  assert.match(machine, /證據不足/);
  assert.match(machine, /參考/);
  assert.match(machine, /由[^。\n]{0,12}人[^。\n]{0,12}決定|人[^。\n]{0,8}做(?:最後)?決定/);
  assert.doesNotMatch(machine, DECIDES);
  await t.look(page, "scores-after");
  await t.look(page, "scores-after", true);
  await list.reload();
  assert.match(await list.locator(`a[href="/scores/${r.id}"]`).innerText(), /已交分/);

  // ---- 交分前就開著的舊分頁：存不進去，說得出原因 ----
  await score(old, 1).selectOption("1");
  await button(old, "存草稿").click();
  await alert(old, /已經交出/);
  assert.equal((await k.mine(r, iv))[0]!.score, 3);

  // ---- 引用的句子後來改成別人說的 ----
  await k.speaker(r, 2, "interviewer");
  await page.reload();
  const moved = await region(page, "AI 參考分數").innerText();
  assert.match(moved, /引用已變動/);
  assert.ok(!moved.includes("機器寫的祕密理由1") && moved.includes("機器寫的祕密理由2"));

  // ---- 負責人請 AI 評分：失敗說得出原因、可以再試；成功後看得到原話 ----
  const boss = await open("lead@score.test");
  await boss.goto(`${t.base}/scores/${fresh.id}`);
  t.answer("score", undefined);
  await button(boss, "請 AI").click();
  await alert(boss, /AI/);
  t.answer("score", reply([4, null, 3, 4], "這次的理由"));
  await button(boss, "請 AI").click();
  await region(boss, "AI 參考分數").getByText("這次的理由1").waitFor();
  assert.ok((await region(boss, "AI 參考分數").innerText()).includes(TALK[1]![1]));
  assert.equal(await button(boss, "請 AI").count(), 0, "不能重打");
  assert.equal((await k.machine(fresh)).length, 4);

  // ---- 手動面試：說明沒有逐字稿，照樣能打分，沒有 AI ----
  const manual = await k.interview(c, { name: "黃範例", mode: "manual", consent: [] });
  await page.goto(`${t.base}/scores/${manual.id}`);
  await page.getByText(/沒有逐字稿/).first().waitFor();
  for (let n = 1; n <= 4; n++) await score(page, n).selectOption("2");
  await hand(page);
  await region(page, "其他面試官").waitFor();
  assert.equal(await button(page, "請 AI").count(), 0);
}
