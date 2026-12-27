// 真瀏覽器：在職缺頁（/jobs/<id>）產生、修改、定案評分標準。由 npm run test:pages 執行。寫功能的人不能改這個檔。
//
// 畫面要有的名稱（螢幕閱讀器也靠這些）。只靠角色與名稱找，不管版面怎麼排：
//   按鈕「用 AI 產生…」「新增能力」「儲存草稿」「定案」「開新版本」
//   每項能力是一個群組（fieldset 或 role=group），名稱以「能力 1」「能力 2」開頭，照順序編號。裡面有：
//     欄位「能力名稱」「說明」「題目 1」…「題目 5」「1 分」…「5 分」
//     按鈕「增加題目」「刪除題目 1」…「上移」「下移」「刪除能力」
//   結果訊息用 role=status（成功）與 role=alert（失敗），和其他表單一樣。提醒用 role=note。
//   換掉內容、刪除或定案前要再確認時，用瀏覽器的 confirm 或 <dialog>，確認鈕名稱以「確定」開頭。
import assert from "node:assert/strict";
import type { Browser, Locator, Page } from "playwright";
import type { Row } from "../../core/db.ts";
import type { Reply, Skill } from "../../core/standards.ts";

// scripts/pages-kit.ts 還沒有合進來，先照 CONTRACT.md 寫型別；合進來之後改成 import type { Pages }
type Pages = {
  browser: Browser; base: string;
  as(email: string): Promise<Page>;
  look(page: Page, name: string): Promise<void>;
  answer(purpose: "standard" | "resume" | "follow_up" | "score", reply: unknown): void | Promise<void>;
  db(sql: string, params?: unknown[]): Promise<Row[]>;
};

const NAMES = ["顧客應對與客訴處理", "排班與人力調度", "庫存盤點與損耗控管", "帶領與培養團隊成員", "營運數字判讀與改善", "跨部門溝通與活動執行"];
const LONG = "請以最近一年內親自處理過的案例說明當時的情況、你負責的範圍、採取的做法與取捨，以及最後的結果。";
const skill = (i: number, questions: number, pad = ""): Skill => ({
  name: NAMES[i]! + (pad && "（含尖峰時段與連續假期的臨時應變能力）"), description: `能在忙碌時段做好${NAMES[i]}。${pad}`,
  questions: Array.from({ length: questions }, (_, k) => `第 ${k + 1} 個情境：說明你怎麼處理${NAMES[i]}。${pad}`),
  levels: ["說不出實例", "有實例但沒有做法", "有做法但沒有結果", "有做法也有結果", "能說明取捨並改善流程"].map((l) => l + (pad && `。${pad}`))
});
const reply = (count = 4, questions = 2, pad = ""): Reply => ({ skills: Array.from({ length: count }, (_, i) => skill(i, questions, pad)) });

const button = (at: Page | Locator, name: string) => at.getByRole("button", { name: new RegExp(`^${name}`) });
const group = (page: Page, n: number) => page.getByRole("group", { name: new RegExp(`^能力 ${n}(?!\\d)`) });
const field = (at: Locator, name: string) => at.getByLabel(name, { exact: true });
/** 畫面要求再確認就按確定；用瀏覽器 confirm 的由 dialog 事件處理 */
const confirm = (page: Page) => button(page.getByRole("dialog"), "確定").click({ timeout: 700 }).catch(() => {});
const press = async (page: Page, b: Locator) => { await b.click(); await confirm(page); };
const count = async (page: Page, n: number) => {
  await group(page, n).waitFor();
  await group(page, n + 1).waitFor({ state: "detached" });
};

export default async function (t: Pages) {
  const page = await t.as("lead@a.test");
  page.on("dialog", (d) => void d.accept());
  const newJob = async (title: string) => {
    await page.goto(`${t.base}/jobs/new`);
    await page.getByLabel("職缺名稱").fill(title);
    await page.getByLabel("職缺內容").fill("負責門市營運、排班與庫存，帶領 8 人團隊。");
    await button(page, "建立職缺").click();
    await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
    return page.url();
  };
  const versions = (url: string) =>
    t.db(`select s.version, s.status, count(k.id)::int as n, array_agg(k.name order by k.position) as names from iv.standards s left join iv.skills k on k.standard_id = s.id
      where s.job_id = $1 group by s.id order by s.version`, [url.split("/").pop()]);
  const said = (role: "status" | "alert", at = page) => at.getByRole(role).filter({ hasText: /\S/ }).first();
  /** 按「儲存草稿」並等到資料庫真的有這個名稱：畫面上可能還留著上一次的成功訊息 */
  const saved = async (url: string, name: string) => {
    await button(page, "儲存草稿").click();
    for (let i = 0; !(await versions(url)).at(-1)?.names.includes(name); i++) {
      assert.ok(i < 100, `沒有存到「${name}」`);
      await page.waitForTimeout(100);
    }
    await said("status").waitFor();
  };

  // ---- AI 失敗：同一頁手動輸入，已經打的字還在 ----
  await t.answer("standard", undefined);
  const manual = await newJob("手動建立標準的職缺");
  await button(page, "新增能力").click();
  await field(group(page, 1), "能力名稱").fill("還沒存的能力");
  await field(group(page, 1), "題目 1").fill("還沒存的題目");
  await press(page, button(page, "用 AI 產生"));
  await said("alert").waitFor();
  assert.equal(await field(group(page, 1), "能力名稱").inputValue(), "還沒存的能力");
  assert.equal(await field(group(page, 1), "題目 1").inputValue(), "還沒存的題目");
  await t.look(page, "jobs-standard-failed");
  for (let i = 0; i < 4; i++) {
    if (i) await button(page, "新增能力").click();
    const g = group(page, i + 1), s = skill(i, 2);
    await field(g, "能力名稱").fill(s.name);
    await field(g, "說明").fill(s.description);
    await field(g, "題目 1").fill(s.questions[0]!);
    if (!(await field(g, "題目 2").count())) await button(g, "增加題目").click();
    await field(g, "題目 2").fill(s.questions[1]!);
    for (const [k, l] of s.levels.entries()) await field(g, `${k + 1} 分`).fill(l);
  }
  await saved(manual, NAMES[3]!);
  await page.reload();
  await count(page, 4);
  assert.equal(await field(group(page, 4), "5 分").inputValue(), skill(3, 2).levels[4]);

  // ---- 手動輸入和工作無關的題目：提醒，但存得進去 ----
  await field(group(page, 2), "題目 2").fill("你結婚了嗎？");
  await button(page, "儲存草稿").click();
  await page.getByRole("note").filter({ hasText: "你結婚了嗎" }).first().waitFor();
  await t.look(page, "jobs-standard-warning");
  await page.reload();
  assert.equal(await field(group(page, 2), "題目 2").inputValue(), "你結婚了嗎？");
  await field(group(page, 2), "題目 2").fill(skill(1, 2).questions[1]!);

  // ---- 改順序、刪題目、刪能力；還沒存就按定案，不能定案成和畫面不同的內容 ----
  await button(group(page, 1), "下移").click();
  assert.equal(await field(group(page, 2), "能力名稱").inputValue(), NAMES[0]);
  await button(group(page, 2), "上移").click();
  assert.equal(await field(group(page, 1), "能力名稱").inputValue(), NAMES[0]);
  await press(page, button(group(page, 1), "刪除題目 1"));
  assert.equal(await field(group(page, 1), "題目 1").inputValue(), skill(0, 2).questions[1], "刪的是第 1 題");
  await button(page, "新增能力").click();
  await press(page, button(group(page, 5), "刪除能力"));
  await count(page, 4);
  const LAST = "定案前最後改的名稱";
  await field(group(page, 1), "能力名稱").fill(LAST);
  await press(page, button(page, "定案"));
  // 直接連同修改一起定案，或請他先儲存，都可以
  await page.waitForTimeout(1500);
  const now = (await versions(manual))[0]!;
  if (now.status === "final") assert.equal(now.names[0], LAST, "定案的不是畫面上的內容");
  else {
    assert.equal(await field(group(page, 1), "能力名稱").inputValue(), LAST);
    await saved(manual, LAST);
    await press(page, button(page, "定案"));
  }
  await button(page, "開新版本").waitFor();
  assert.deepEqual((await versions(manual)).map((v) => [v.version, v.status, v.n]), [[1, "final", 4]]);
  for (const name of ["儲存草稿", "用 AI 產生", "新增能力"]) assert.equal(await button(page, name).count(), 0, `定案後不該有「${name}」`);
  await button(page, "開新版本").dblclick();
  await confirm(page);
  await count(page, 4);
  assert.equal(await field(group(page, 1), "能力名稱").inputValue(), LAST);
  assert.deepEqual((await versions(manual)).map((v) => [v.version, v.status, v.n]), [[1, "final", 4], [2, "draft", 4]]);

  // ---- AI 給了不該問的題目：不存，指出是哪一題 ----
  const made = await newJob("用 AI 產生標準的職缺");
  const bad = reply();
  bad.skills[1]!.questions[1] = "你未來三年有生小孩的計畫嗎？";
  await t.answer("standard", bad);
  await press(page, button(page, "用 AI 產生"));
  await page.getByRole("alert").filter({ hasText: "生小孩" }).waitFor();
  assert.equal((await versions(made)).reduce((n, v) => n + v.n, 0), 0);

  // ---- 最長的情況：6 項能力各 5 題，長文字；連按兩下只有一份 ----
  const longest = reply(6, 5, LONG).skills;
  await t.answer("standard", { skills: longest });
  await button(page, "用 AI 產生").dblclick();
  await confirm(page);
  await count(page, 6);
  assert.deepEqual((await versions(made)).map((v) => [v.version, v.status, v.n]), [[1, "draft", 6]]);
  assert.equal(await field(group(page, 6), "題目 5").inputValue(), longest[5]!.questions[4]);
  await t.look(page, "jobs-standard-draft");
  // 手機上：欄位沒有被擠扁，最後的按鈕按得到
  await page.setViewportSize({ width: 320, height: 700 });
  for (const name of ["儲存草稿", "定案"]) await button(page, name).click({ trial: true });
  for (const name of ["題目 5", "5 分"]) assert.ok((await field(group(page, 6), name).boundingBox())!.width >= 180, `${name} 被擠扁`);
  await page.setViewportSize({ width: 1366, height: 800 });

  // ---- 兩個分頁同時改：後存的看到提醒，打的字還在 ----
  const second = await page.context().newPage();
  await second.goto(made);
  await field(group(page, 1), "能力名稱").fill("第一個人改的");
  await saved(made, "第一個人改的");
  await field(group(second, 1), "能力名稱").fill("第二個人打的字");
  await button(second, "儲存草稿").click();
  await said("alert", second).waitFor();
  assert.equal(await field(group(second, 1), "能力名稱").inputValue(), "第二個人打的字");
  assert.equal((await versions(made))[0]!.names[0], "第一個人改的");
  await second.close();

  await page.reload();
  await press(page, button(page, "定案"));
  await button(page, "開新版本").waitFor();
  await t.look(page, "jobs-standard-final");

  // ---- 不是負責人：看不到草稿，也沒有可以改的東西 ----
  await press(page, button(page, "開新版本"));
  await count(page, 6);
  const SECRET = "只有負責人看得到的草稿";
  await field(group(page, 1), "能力名稱").fill(SECRET);
  await saved(made, SECRET);
  const member = page.getByLabel("加入成員");
  await member.selectOption({ label: "甲面試官（iv@a.test）" });
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await page.getByRole("button", { name: "移除" }).nth(1).waitFor();
  for (const email of ["iv@a.test", "admin@a.test"]) {
    const other = await t.as(email);
    assert.equal((await other.goto(made))!.status(), 200);
    assert.equal(await other.getByText(SECRET).count(), 0);
    assert.equal(await group(other, 1).getByRole("textbox").count(), 0);
    for (const name of ["用 AI 產生", "新增能力", "儲存草稿", "定案", "開新版本"]) assert.equal(await button(other, name).count(), 0, `${email} 不該有「${name}」`);
    await other.context().close();
  }
  await page.context().close();
}
