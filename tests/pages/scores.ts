// 評分的畫面（真瀏覽器）。由 npm run test:pages 執行。寫功能的人不能改這個檔。
//
// 畫面的約定（其他文案、排版不限）：
//   /scores             h1「評分」；每一場是連到 /scores/<面試 id> 的連結，裡面有姓名與「還沒評分」「草稿」「已交分」「只能看」其中一個。
//                       「只能看」是不用評分的：沒被指派的負責人，和沒開始就取消的場次，不能寫「還沒評分」
//   /scores/<id>        h1 是姓名；看不到的人是 404
//     每項能力          一個 group，名稱以「能力 1」「能力 2」開頭。裡面有下拉「分數」（值是空字串、1 到 5、none＝證據不足，一開始是空的）與欄位「理由」
//     按鈕              「存草稿」「交分」。按「交分」要再確認一次：瀏覽器的 confirm，或 <dialog> 裡「確定」開頭的按鈕
//     沒存的字          分數或理由改了還沒存，離開頁面要先問（app/jobs/[id]/unsaved.ts 的 useUnsaved）；存好後不問
//     逐字稿            role=region，名稱「逐字稿」；看得出每一句是誰說的
//     還沒交分          寫明「交分後」才看得到別人與 AI 的分數；沒有下面兩區，網頁原始碼裡也不能有
//     交分後            分數不能再改；region「其他面試官」與「AI 參考分數」。分數和理由可以在這兩區裡，也可以在別處的 group「<誰>，能力 N：…」（<誰> 是面試官名字或「AI 參考」），
//                       兩個地方這裡都一起看（otherSide、aiSide）。別人還沒交的只寫「還沒交分」。AI 那區寫明只供參考、由人決定；
//                       每個分數旁有 AI 引用的片段（不是整句），沒有證據寫「證據不足」，引用變了寫「引用已變動」；還沒評過時有「請 AI…」按鈕；
//                       有句子因為私人事項沒送時寫「有 n 句提到私人事項，沒有送給 AI」，請之前、之後都看得到；有「請 AI…」按鈕時要寫「兩種都可能漏…不會先讓你看過」；沒有應徵者的話可送時說明原因、沒有按鈕
//   POST /scores/ask    用 core/ask.ts 的 askRoute，input 是 { interview }；畫面用 useAsk 與 <AskNote>
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { QUOTES, reply, scoreKit, SKILLS, TALK, type Talk } from "../scores-kit.ts";
import { openJob } from "./candidates.ts";
import { strict } from "../pages-strict.ts";

const LONG = "，並且說明當時的情況、負責的範圍、採取的做法與取捨，以及最後的結果";
const NAME = "歐陽測試名字特別長的應徵者歐陽測試名字特別長的應徵者";
const DECIDES = /(?:建議|推薦|應該|可以|不)(?:不要|不|直接)?錄取/;
const SECRET = "我懷孕五個月了，每週抽盤二十個品項。";
const group = (page: Page, n: number) => page.getByRole("group", { name: new RegExp(`^能力 ${n}(?!\\d)`) });
const score = (page: Page, n: number) => group(page, n).getByLabel(/^分數/);
const reason = (page: Page, n: number) => group(page, n).getByLabel(/^理由/);
const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
const region = (page: Page, name: string) => page.getByRole("region", { name: new RegExp(`^${name}`) });
/** 別人的、AI 的所有東西：各自那一區，加上照能力分組時的每一格。 */
const GRID = /^(?!我，|AI 參考，).+，能力 \d/, MACHINE = /^AI 參考，/;
const aiSide = (page: Page) => region(page, "AI 參考分數").or(page.getByRole("group", { name: MACHINE }));
const otherSide = (page: Page) => region(page, "其他面試官").or(page.getByRole("group", { name: GRID }));
const words = async (at: Locator) => (await at.allInnerTexts()).join("\n");
const alert = (page: Page, has: RegExp) => page.getByRole("alert").filter({ hasText: has }).first().waitFor();
const text = (page: Page) => page.locator("main").innerText();
const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(what);
};

async function scores(t: Pages) {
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
  const talk: Talk = [...TALK, ...Array.from({ length: 30 }, (_, i): Talk[number] => (i % 2 ? ["candidate", `第 ${i} 句${LONG.repeat(4)}`] : ["interviewer", `那這個呢${LONG}？`])), ["candidate", `https://example.com/${"a".repeat(300)}`], ["candidate", SECRET]];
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
  const cancelled = await k.interview(c, { name: "取消的應徵者", status: "planned" });
  await t.db("update iv.interviews set status = 'ended' where id = $1", [cancelled.id]);
  const boss = await open("lead@score.test");
  for (const [who, id] of [[boss, r.id], [page, cancelled.id]] as const) {
    await who.goto(`${t.base}/scores`);
    const words = await who.locator(`a[href="/scores/${id}"]`).innerText();
    assert.ok(words.includes("只能看") && !words.includes("還沒評分"), words);
  }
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
  // AI 的分數由沒被指派的負責人請，和真的一樣；先看得到有幾句沒送
  const twice = reply([5, 4, 3, null], "機器寫的祕密理由"), again = "我先道歉退費";
  twice.scores[0]!.quotes.push({ line: 2, text: again }); // 同一句引兩段
  t.answer("score", twice);
  await boss.goto(url);
  await region(boss, "AI 參考分數").getByText(/有 1 句提到私人事項，沒有送給 AI/).waitFor();
  assert.match(await region(boss, "AI 參考分數").innerText(), /兩種都可能漏：羅馬拼音的姓名、說得含蓄的私事，可能照樣送出。按下後會直接送出，不會先讓你看過。/);
  await button(boss, "請 AI").click();
  await aiSide(boss).getByText("機器寫的祕密理由1").waitFor();
  for (const x of [QUOTES[0]!, again]) assert.equal(await aiSide(boss).getByText(x).count(), 1, `兩段都要顯示：${x}`);
  const raw = await (await page.goto(url))!.text();
  assert.equal(await text(page), before);
  for (const secret of ["祕密理由", onJob.me, "另一位面試官"]) assert.ok(!raw.includes(secret) && !(await page.content()).includes(secret), secret);
  assert.deepEqual([await region(page, "其他面試官").count(), await region(page, "AI 參考分數").count(), await button(page, "請 AI").count()], [0, 0, 0]);
  assert.deepEqual([await aiSide(page).count(), await otherSide(page).count()], [0, 0], "照能力分組的格子也不能有");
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
  await page.getByRole("status").filter({ hasText: "草稿已儲存" }).waitFor();
  assert.doesNotMatch(await page.getByRole("status").filter({ hasText: "草稿已儲存" }).innerText(), /負責人看得到/, "負責人也看不到還沒交的");
  // 負責人只看得到還沒交分，網頁原始碼裡也沒有內容
  const drafted = await (await boss.goto(url))!.text();
  assert.ok(!drafted.includes("我的理由"), "草稿的理由不能送到負責人的瀏覽器");
  await region(boss, "其他面試官").waitFor();
  const others = await words(otherSide(boss));
  assert.match(others, /還沒交分/);
  assert.match(others, /同事寫的祕密理由1/);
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
  assert.match(await words(otherSide(page)), /同事寫的祕密理由1/);
  const machine = await words(aiSide(page));
  assert.match(machine, /機器寫的祕密理由1/);
  assert.ok(machine.includes(QUOTES[0]!) && !machine.includes(TALK[1]![1]), "引用的片段，不是整句");
  assert.match(machine, /有 1 句提到私人事項，沒有送給 AI/);
  assert.ok(!machine.includes("懷孕"));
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
  await region(page, "AI 參考分數").waitFor();
  const moved = await words(aiSide(page));
  assert.match(moved, /引用已變動/);
  assert.ok(!moved.includes("機器寫的祕密理由1") && moved.includes("機器寫的祕密理由2"));

  // ---- 負責人請 AI 評分：失敗說得出原因、可以再試；成功後看得到原話 ----
  await boss.goto(`${t.base}/scores/${fresh.id}`);
  await region(boss, "AI 參考分數").waitFor();
  assert.doesNotMatch(await words(aiSide(boss)), /提到私人事項/);
  t.answer("score", undefined);
  await button(boss, "請 AI").click();
  await alert(boss, /AI/);
  t.answer("score", reply([4, null, 3, 4], "這次的理由"));
  await button(boss, "請 AI").click();
  await aiSide(boss).getByText("這次的理由1").waitFor();
  assert.ok((await words(aiSide(boss))).includes(QUOTES[0]!));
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

  // ---- 沒有應徵者的話可以送：說得出原因，沒有按鈕；直接問也被擋，沒有存 ----
  const hidden = await k.interview(c, { name: "只談私事", talk: [["interviewer", "請介紹自己。"], ["candidate", SECRET]] });
  t.answer("score", reply());
  await boss.goto(`${t.base}/scores/${hidden.id}`);
  const why = await region(boss, "AI 參考分數").innerText();
  assert.match(why, /有 1 句提到私人事項/);
  assert.match(why, /沒有[^。]*應徵者/);
  assert.equal(await button(boss, "請 AI").count(), 0);
  const answered = await boss.evaluate(async ([tenant, interview]) => (await fetch("/scores/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tenant, input: { interview } }) })).text(), [tenant, hidden.id]);
  assert.match(JSON.parse(answered).error, /應徵者/);
  assert.equal((await k.machine(hidden)).length, 0);
  await t.look(boss, "scores-nothing-to-send");

  // ---- 只寫理由不能存；別的分頁改過也不能存；兩種情況打的字都還在 ----
  const typed = await k.interview(c, { name: "正在打字" }), there = `${t.base}/scores/${typed.id}`;
  await page.goto(there);
  const twin = await page.context().newPage();
  await twin.goto(there);
  await reason(page, 1).fill("只寫了理由");
  await button(page, "存草稿").click();
  await alert(page, /還沒選分數/);
  assert.equal(await reason(page, 1).inputValue(), "只寫了理由");
  assert.equal((await k.mine(typed, iv)).length, 0);
  await score(twin, 1).selectOption("2");
  await reason(twin, 1).fill("別的分頁寫的");
  await button(twin, "存草稿").click();
  await until("別的分頁沒有存好", async () => (await k.mine(typed, iv)).length === 1);
  await score(page, 1).selectOption("5");
  await button(page, "存草稿").click();
  await alert(page, /別的分頁/);
  assert.deepEqual([await score(page, 1).inputValue(), await reason(page, 1).inputValue()], ["5", "只寫了理由"]);
  assert.deepEqual((await k.plain(typed, iv)).map((x) => [x.score, x.reason]), [[2, "別的分頁寫的"]]);

  // ---- 打到一半離開：先問；不離開就留在原頁、字還在；存好或沒改過就不問 ----
  const leaving = await t.as("iv@score.test"), asked: string[] = [];
  let agree = false;
  leaving.on("dialog", (d) => { asked.push(d.type()); void (agree ? d.accept() : d.dismiss()); });
  const away = () => leaving.getByRole("navigation", { name: "主選單" }).getByRole("link", { name: "應徵者" }).click();
  await leaving.goto(there);
  await reason(leaving, 2).fill("打到一半");
  await leaving.getByText("有修改還沒儲存").waitFor();
  await away();
  await until("離開前沒有問", async () => asked.length === 1);
  assert.deepEqual([leaving.url(), await reason(leaving, 2).inputValue()], [there, "打到一半"]);
  await score(leaving, 2).selectOption("3");
  await button(leaving, "存草稿").click();
  await until("草稿沒有存好", async () => (await k.mine(typed, iv)).length === 2);
  await leaving.getByText("有修改還沒儲存").waitFor({ state: "detached" });
  await away();
  await leaving.waitForURL(/\/candidates$/);
  assert.equal(asked.length, 1, "存好了就不用問");
  await leaving.goto(there);
  await score(leaving, 3).selectOption("1");
  await leaving.getByText("有修改還沒儲存").waitFor();
  agree = true;
  await away();
  await leaving.waitForURL(/\/candidates$/);
  assert.equal(asked.length, 2, "同意離開只問一次");

  // ---- 管理員的五個選單項目，320 寬也放得下（look 會量） ----
  await k.interview(c, { name: "管理員面試的人", team: [admin] });
  const top = await t.as("admin@score.test");
  await top.goto(`${t.base}/scores`);
  assert.deepEqual(await top.getByRole("navigation", { name: "主選單" }).getByRole("link").allTextContents(), ["職缺", "應徵者", "面試", "評分", "成員", "購買場次", "告知頁"]);
  await t.look(top, "scores-menu-five");
}
export default strict(scores);
