// 結案、匯出、刪除的畫面（真瀏覽器，驗收 IV11、IV13）。由 npm run test:pages 執行。寫功能的人不能改這個檔。
//
// 畫面的約定（其他文案、排版不限）：
//   /                      負責人有要處理的人時，出現連到 /closing 的連結「…N 位應徵者…處理」；沒有就不出現。N 不算本人同意留用的人
//                          管理員在「有要處理的人、但職缺沒有負責人」時也看得到
//   /candidates            負責人有連結「結案與刪除」（連到 /closing）；其他人沒有。/candidates/<id> 負責人有連到 /closing/<id> 的連結
//   /closing               h1「結案與刪除」。沒有人要處理時寫「沒有」。負責人看到人，分區（沒有人的區不出現）：
//                          region「要求刪除」「已停用」「等待處理」「還沒結案」「本人同意留用」。一人一個 listitem：姓名連到 /closing/<id>；等待處理的寫「最後一天」。
//                          同一個人只出現在一區：有刪除要求的一律在「要求刪除」
//     「還沒結案」         每人一個 checkbox（名稱是姓名，一開始都沒勾），按鈕「結案選取的人」，按了要再確認，確認時說出幾位
//     管理員               region「各職缺的數量」：職缺與數量，沒有應徵者姓名（網頁原始碼裡也沒有）
//     面試官               404
//   /closing/<id>          h1 是姓名。不是這個職缺的負責人是 404
//     region「結案」       進行中的人才有：「N 場」面試會一起結束、誰還沒交分（寫姓名，並寫「不能再交」）、30 天後停用。按鈕「結案」，按了要再確認
//     停用                 過了最後一天又沒有同意留用，就算排程還沒跑也寫「已停用」，分在「已停用」，沒有留存檔按鈕；應徵者名單、應徵者頁也寫「已停用」
//     沒有結案紀錄         正常不會有；萬一有，首頁、/closing、/closing/<id> 都要打得開
//     已結案的             寫出最後一天（2027 年 1 月 5 日這種寫法）；本人同意留用的寫「同意留用」；停用的寫「已停用」；本人要求刪除的寫「要求刪除」
//     region「下載」       按鈕「下載給應徵者的副本」「下載公司留存檔」。停用的、自己欠分的沒有留存檔按鈕，改寫原因
//     region「刪除資料」   還沒結案的寫「先結案」，沒有刪除按鈕。已結案：寫出會刪掉什麼（履歷、逐字稿、評分、決定）、不能復原、
//                          「備份…N 天」（告知頁的天數；沒發布過就請他問管理員，不能自己編天數；不能說備份也立刻刪除）、欄位「輸入姓名…」、按鈕「永久刪除」。
//                          姓名不對時按不下去，或按了說得出原因；對了還要再確認一次。取消就什麼都不動。
//                          「永久刪除」離其他按鈕至少 24px，也不能是頁面上第一個按鈕。
//                          刪完到 /closing，出現 role=status 寫「已刪除」，網址與畫面都沒有姓名
//   再確認                 瀏覽器的 confirm，或 <dialog> 裡「確定」開頭的按鈕
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { closingKit, csv } from "../closing-kit.ts";
import { openJob } from "./candidates.ts";
import { strict } from "../pages-strict.ts";

// 只有這個檔用這個名字：下面會搜尋整個資料庫，別的頁面檢查留下同名的人會被當成沒刪乾淨
const NAME = "歐陽結案名字特別長的應徵者歐陽結案名字特別長的應徵者";
const LONG = "負責北區通路業務拓展與經銷商關係維護並兼任教育訓練規劃的資深業務專員（結案測試）";
const PEER = "名字也很長的另一位面試官名字也很長";
const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
const region = (page: Page, name: string) => page.getByRole("region", { name: new RegExp(`^${name}`) });
const text = (page: Page) => page.locator("main").innerText();
const pause = () => new Promise((r) => setTimeout(r, 300));
const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(what);
};

async function closing(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const k = closingKit(() => site);
  const { tenant, ids } = await openCompany(site, "結案測試公司", [
    { email: "admin@closing.test", name: "管理員", admin: true }, { email: "lead@closing.test", name: "負責人", hire: true }, { email: "other@closing.test", name: "別的負責人", hire: true },
    { email: "peer@closing.test", name: PEER }, { email: "iv@closing.test", name: "面試官甲" }
  ]);
  const [admin, lead, other, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff];
  const job = await openJob(t, tenant, lead.me, LONG), job2 = await openJob(t, tenant, other.me, "會計（結案測試）");
  const c = await k.company({ tenant, admin, lead, other, onJob, iv, job, job2 });
  /** t.db 每一句自成一個交易，所以身分和函式要放在同一句。 */
  const shutAs = (who: Staff, rs: string[]) =>
    t.db("select iv.close_candidates($1::uuid[], '{}') as n where set_config('app.me', $2, true) is not null and set_config('app.tenant', $3, true) is not null", [rs, who.me, who.tenant]);

  let said: string[] = [], accept = true;
  const open = async (email: string) => {
    const page = await t.as(email);
    page.on("dialog", (d) => { said.push(d.message()); void (accept ? d.accept() : d.dismiss()); });
    return page;
  };
  /** 按下去、再確認（或取消）。回傳確認時說的話。 */
  const press = async (page: Page, b: Locator, yes = true) => {
    said = []; accept = yes;
    await b.click();
    const box = page.getByRole("dialog");
    await until("按了沒有再確認", async () => said.length > 0 || (await box.count()) > 0);
    if (said.length) return said.join("\n");
    const words = await box.innerText();
    if (yes) await button(box, "確定").click(); else await page.keyboard.press("Escape");
    return words;
  };
  const boss = await open("lead@closing.test");
  const home = (page: Page) => page.locator("main").getByRole("link", { name: /\d+ 位應徵者.*處理/ });

  // ---- 沒有要處理的：首頁不提醒，清單頁說沒有 ----
  assert.equal(await home(boss).count(), 0);
  await boss.goto(`${t.base}/candidates`);
  await boss.getByRole("link", { name: "結案與刪除" }).click();
  await boss.waitForURL(`${t.base}/closing`);
  assert.equal(await boss.locator("h1").innerText(), "結案與刪除");
  assert.match(await text(boss), /沒有/);
  await t.look(boss, "closing-empty");

  // ---- 進行中的人：先說清楚後果；取消就不動 ----
  const live = await k.interview(c, { name: NAME, status: "live" }), one = `${t.base}/closing/${live.candidate}`;
  await k.f.add("resumes", { tenant_id: tenant, candidate_id: live.candidate, body: "履歷內容" });
  await k.another(live);
  await boss.goto(`${t.base}/candidates/${live.candidate}`);
  await boss.locator(`main a[href="/closing/${live.candidate}"]`).first().click();
  await boss.waitForURL(one);
  assert.equal(await boss.locator("h1").innerText(), NAME);
  const shut = region(boss, "結案"), words = await shut.innerText();
  for (const has of [/1 場/, /結束/, new RegExp(PEER), /面試官甲/, /不能再交/, /30 天/, /停用/]) assert.match(words, has);
  assert.match(await region(boss, "刪除資料").innerText(), /先結案/);
  assert.equal(await button(boss, "永久刪除").count(), 0, "還沒結案不能有刪除按鈕");
  await t.look(boss, "closing-active");
  assert.match(await press(boss, button(shut, "結案"), false), /結案/);
  await pause();
  assert.equal(await k.status(live), "active", "取消了還是結案");

  // ---- 畫面打開之後又開始一場：不會默默結束 ----
  const late = await k.another(live, c, "planned");
  await t.db("update iv.interviews set status = 'live', started_at = now() where id = $1", [late.id]);
  await press(boss, button(shut, "結案"));
  await boss.locator("main").getByRole("alert").filter({ hasText: /改過|變/ }).waitFor();
  assert.equal(await k.status(live), "active");
  await boss.reload();
  assert.match(await shut.innerText(), /2 場/);
  await press(boss, button(shut, "結案"));
  await until("沒有結案", async () => (await k.status(live)) === "closed");
  await region(boss, "刪除資料").getByLabel(/^輸入姓名/).waitFor();
  const day = ((await t.db("select to_char(iv.closing_last_day(closed_at), 'YYYY-MM-DD') as d from iv.closings where candidate_id = $1", [live.candidate]))[0]!.d as string).split("-").map(Number);
  assert.ok((await text(boss)).includes(`${day[0]} 年 ${day[1]} 月 ${day[2]} 日`), "最後一天");

  // ---- 刪除區：後果說清楚、離別的按鈕遠一點、姓名要對、取消不動 ----
  const wipe = region(boss, "刪除資料"), del = button(wipe, "永久刪除"), field = wipe.getByLabel(/^輸入姓名/);
  const tells = await wipe.innerText();
  for (const has of [/履歷/, /逐字稿/, /評分/, /決定/, /不能復原|無法復原/, /備份[^。]*23 天/]) assert.match(tells, has);
  assert.doesNotMatch(tells, /備份[^。]*(?:立即|立刻|馬上|同時)[^。]*(?:刪|消失|清除)/);
  await t.look(boss, "closing-closed");
  await t.look(boss, "closing-closed", true);
  for (const width of [320, 1366]) {
    await boss.setViewportSize({ width, height: 700 });
    const box = await del.evaluate((e) => {
      const r = e.getBoundingClientRect(), all = [...document.querySelectorAll("main button")];
      const gaps = all.filter((x) => x !== e).map((x) => { const o = x.getBoundingClientRect(); return Math.max(o.left - r.right, r.left - o.right, o.top - r.bottom, r.top - o.bottom); });
      return { first: all[0] === e, gap: Math.min(...gaps) };
    });
    assert.equal(box.first, false, "刪除不能是第一個按鈕");
    assert.ok(box.gap >= 24, `${width}：刪除離別的按鈕太近 ${box.gap}`);
  }
  for (const wrong of ["", "歐陽"]) {
    await field.fill(wrong);
    said = []; accept = true;
    if (await del.isEnabled()) {
      await del.click();
      if (await boss.getByRole("dialog").count()) await button(boss.getByRole("dialog"), "確定").click();
      await wipe.getByRole("alert").filter({ hasText: "姓名" }).waitFor();
    }
    assert.equal(await k.status(live), "closed", `姓名「${wrong}」`);
  }
  await field.fill("歐陽"); await field.press("Enter");
  await pause();
  assert.equal(await k.status(live), "closed", "按 Enter 也不能跳過");
  await field.fill(NAME);
  assert.match(await press(boss, del, false), /不能復原|無法復原/);
  await pause();
  assert.equal(await k.status(live), "closed", "取消了還是刪掉");

  // ---- 下載：內容對、檔名沒有姓名、記得下載過 ----
  for (const [name, ext] of [["下載給應徵者的副本", ".txt"], ["下載公司留存檔", ".csv"]] as const) {
    const [file] = await Promise.all([boss.waitForEvent("download"), button(region(boss, "下載"), name).click()]);
    assert.ok(file.suggestedFilename().endsWith(ext) && !file.suggestedFilename().includes("歐陽"), file.suggestedFilename());
    const body = await readFile((await file.path())!, "utf8");
    if (ext === ".csv") assert.ok(csv(body).some((x) => x[6] === "履歷內容")); else assert.ok(body.includes("履歷內容"));
    await file.delete();
  }
  assert.ok((await k.closing(live))!.exported_at);
  assert.equal(new URL(boss.url()).pathname, `/closing/${live.candidate}`);

  // ---- 真的刪除：回到清單，說已刪除；網址、畫面、資料庫都沒有姓名；舊畫面再按說找不到 ----
  const stale = await open("lead@closing.test");
  await stale.goto(one);
  await region(stale, "刪除資料").getByLabel(/^輸入姓名/).fill(NAME);
  await field.fill(NAME);
  await press(boss, del);
  await until("沒有刪掉", async () => (await k.status(live)) === undefined);
  await boss.waitForURL((u) => u.pathname === "/closing");
  await boss.getByRole("status").filter({ hasText: "已刪除" }).waitFor();
  assert.ok(!decodeURIComponent(boss.url()).includes("歐陽") && !(await text(boss)).includes("歐陽"));
  assert.deepEqual(await k.where([NAME]), []);
  await press(stale, button(region(stale, "刪除資料"), "永久刪除"));
  await stale.locator("main").getByRole("alert").filter({ hasText: /找不到/ }).waitFor();
  assert.equal((await stale.goto(one))!.status(), 404);
  await stale.context().close();

  // ---- 長名單：五種人、一批結案、停用、同意留用、要求刪除 ----
  const make = (name: string, more: object = {}) => k.interview(c, { name, talk: [], ...more });
  const many = [];
  for (let i = 0; i < 40; i++) many.push(await make(i % 3 ? `測試應徵者第 ${i + 1} 位` : `${NAME}${i + 1}`));
  const off = await make("已經停用的人"), keep = await make("同意留用的人", { consent: ["keep"] }), ask = await make("要求刪除的人"), asked = await make("已結案又要求刪除的人"), owe = await make("我還欠分的人", { team: [lead, iv] });
  for (const r of [ask, asked]) await k.f.add("requests", { tenant_id: tenant, candidate_id: r.candidate, kind: "delete", body: "請刪除" });
  await shutAs(lead, [off, keep, asked, owe, ...many.slice(0, 15)].map((r) => r.candidate));
  await k.aged(off, 31);
  await t.db("select * from iv.closing_run(200)");
  assert.equal(await k.status(off), "disabled");
  await t.db("update iv.jobs set status = 'closed' where id = $1", [job]);
  await boss.goto(t.base);
  assert.match(await home(boss).innerText(), /(?<!\d)44 位/); // 還沒結案 25、等待處理 16、停用 1、要求刪除 2；同意留用的不算
  await t.look(boss, "closing-home");
  await home(boss).click();
  await boss.waitForURL(`${t.base}/closing`);
  const count = (name: string) => region(boss, name).getByRole("listitem").count();
  assert.deepEqual(await Promise.all(["要求刪除", "已停用", "等待處理", "還沒結案", "本人同意留用"].map(count)), [2, 1, 16, 25, 1], "同一個人只出現在一區");
  assert.match(await region(boss, "等待處理").getByRole("listitem").first().innerText(), /最後一天/);
  await t.look(boss, "closing-list");
  await t.look(boss, "closing-list", true);
  const still = region(boss, "還沒結案");
  assert.equal(await still.getByRole("checkbox", { checked: true }).count(), 0, "不能預先勾");
  // 姓名很長的那幾列，勾選框也不能被擠小；整列（連姓名）都按得到
  for (const width of [320, 375, 1366]) {
    await boss.setViewportSize({ width, height: 800 });
    const boxes = await still.getByRole("checkbox").evaluateAll((all) => all.map((e) => { const r = e.getBoundingClientRect(), l = (e as HTMLInputElement).labels![0]!.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height), Math.round(l.height)] as const; }));
    for (const [w, h, label] of boxes) assert.ok(w >= 16 && h >= 16 && w === boxes[0]![0] && label >= (width < 721 ? 44 : 24), `${width}：勾選框 ${w}×${h}，整列高 ${label}`);
  }
  for (const n of [`${NAME}16`, "測試應徵者第 17 位"]) await still.getByRole("checkbox", { name: n }).check();
  assert.match(await press(boss, button(still, "結案選取的人"), false), /(?<!\d)2 位/);
  await pause();
  assert.equal(await k.status(many[15]!), "active", "取消了還是結案");
  await press(boss, button(still, "結案選取的人"));
  await until("沒有結案", async () => (await count("等待處理")) === 18);
  assert.deepEqual([await k.status(many[15]!), await k.status(many[16]!), await k.status(many[17]!)], ["closed", "closed", "active"]);

  // ---- 停用、留用、欠分、要求刪除的那一頁 ----
  await boss.goto(`${t.base}/closing/${off.candidate}`);
  assert.match(await text(boss), /已停用/);
  assert.deepEqual(await Promise.all(["下載公司留存檔", "下載給應徵者的副本", "永久刪除"].map((n) => button(boss, n).count())), [0, 1, 1]);
  await t.look(boss, "closing-disabled");
  await boss.goto(`${t.base}/closing/${keep.candidate}`);
  assert.match(await text(boss), /同意留用/);
  // 本人撤回會怎樣：最後一天整天還沒過，隔天起就是馬上停用
  for (const [days, says, not, name] of [[30, /如果本人撤回，過了 \d+ 年 \d+ 月 \d+ 日就會停用/, /馬上停用/, "closing-keep"], [31, /如果本人撤回，會馬上停用/, /就會停用/, "closing-keep-late"]] as const) {
    await k.aged(keep, days);
    await boss.reload();
    const now = await region(boss, "目前狀態").innerText();
    assert.match(now, says);
    assert.doesNotMatch(now, not);
    await t.look(boss, name);
  }
  await boss.goto(`${t.base}/closing/${owe.candidate}`);
  assert.equal(await button(boss, "下載公司留存檔").count(), 0);
  assert.match(await region(boss, "下載").innerText(), /交[^。]*評分|評分[^。]*交/);
  await boss.goto(`${t.base}/closing/${ask.candidate}`);
  assert.match(await text(boss), /要求刪除/);

  // ---- 過了最後一天、排程還沒跑：已經算停用；沒有結案紀錄的：每一頁都打得開 ----
  const over = await make("過期但排程沒跑的人"), bare = await make("沒有結案紀錄的人");
  await shutAs(lead, [over.candidate, bare.candidate]);
  const peek = await open("iv@closing.test");
  assert.equal((await peek.goto(`${t.base}/candidates/${over.candidate}`))!.status(), 200, "前提：結案後 30 天內面試官看得到");
  await k.aged(over, 31);
  await t.db("delete from iv.closings where candidate_id = $1", [bare.candidate]);
  assert.equal(await k.status(over), "closed", "前提：排程還沒跑");
  assert.equal((await peek.goto(`${t.base}/candidates/${over.candidate}`))!.status(), 404, "面試官看不到");
  await peek.context().close();
  assert.equal((await boss.goto(t.base))!.status(), 200);
  await home(boss).waitFor();
  assert.equal((await boss.goto(`${t.base}/closing`))!.status(), 200);
  assert.deepEqual([await region(boss, "已停用").getByRole("link", { name: "過期但排程沒跑的人" }).count(), await region(boss, "等待處理").getByRole("link", { name: "沒有結案紀錄的人" }).count()], [1, 1]);
  await t.look(boss, "closing-list-late");
  assert.equal((await boss.goto(`${t.base}/closing/${bare.candidate}`))!.status(), 200);
  assert.equal(await boss.locator("h1").innerText(), "沒有結案紀錄的人");
  await t.look(boss, "closing-no-record");
  await boss.goto(`${t.base}/closing/${over.candidate}`);
  assert.match(await text(boss), /已停用/);
  assert.doesNotMatch(await text(boss), /可以處理的最後一天/);
  assert.deepEqual(await Promise.all(["下載公司留存檔", "下載給應徵者的副本", "永久刪除"].map((n) => button(boss, n).count())), [0, 1, 1]);
  await t.look(boss, "closing-late");
  await boss.goto(`${t.base}/candidates/${over.candidate}`);
  assert.match(await boss.locator("main .head").innerText(), /已停用/);

  // ---- 別人：面試官與別的負責人 404；管理員只有數量 ----
  for (const email of ["iv@closing.test", "other@closing.test"]) {
    const page = await open(email);
    assert.equal((await page.goto(`${t.base}/closing/${off.candidate}`))!.status(), 404, email);
    const got = (await page.goto(`${t.base}/closing`))!;
    assert.equal(got.status(), email.startsWith("iv") ? 404 : 200, email);
    assert.ok(!(await got.text()).includes("已經停用的人"), email);
    await page.goto(`${t.base}/candidates`);
    if (email.startsWith("iv")) assert.equal(await page.getByRole("link", { name: "結案與刪除" }).count(), 0);
    await page.context().close();
  }
  const chief = await open("admin@closing.test");
  assert.equal(await home(chief).count(), 0, "職缺有負責人時不用提醒管理員");
  const html = await (await chief.goto(`${t.base}/closing`))!.text();
  assert.ok((await region(chief, "各職缺的數量").innerText()).includes(LONG));
  for (const n of ["已經停用的人", "同意留用的人", "要求刪除的人", NAME, "測試應徵者第"]) assert.ok(!html.includes(n), n);
  await t.look(chief, "closing-admin");
  assert.equal((await chief.goto(`${t.base}/closing/${off.candidate}`))!.status(), 404);

  // ---- 沒發布過告知頁：不自己編備份天數 ----
  const small = await openCompany(site, "還沒發布告知的公司", [{ email: "small@closing.test", name: "小公司負責人", admin: true, hire: true }]), me: Staff = { me: small.ids[0]!, tenant: small.tenant };
  const person = await k.f.candidate(small.tenant, await openJob(t, small.tenant, me.me, "店員"), "林測試", "lin.test@example.com");
  await shutAs(me, [person]);
  const page = await open("small@closing.test");
  await page.goto(`${t.base}/closing/${person}`);
  const note = await region(page, "刪除資料").innerText();
  assert.match(note, /備份[^\n]*管理員/);
  assert.doesNotMatch(note, /備份[^\n]*\d+ ?天/);
}
export default strict(closing);
