// 真瀏覽器：在職缺頁（/jobs/<id>）產生、修改、定案評分標準。由 npm run test:pages 執行。寫功能的人不能改這個檔。
// 畫面要有的名稱寫在 tests/jobs-pages-kit.ts 開頭。
import assert from "node:assert/strict";
import type { Pages } from "../../scripts/pages-kit.ts";
import { button, confirm, count, field, group, LONG, NAMES, newJob, press, ready, reply, said, save, skill, versions } from "../jobs-pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function run(t: Pages) {
  const page = await t.as("lead@a.test");
  page.on("dialog", (d) => void d.accept());

  // ---- AI 失敗：同一頁手動輸入，已經打的字還在 ----
  t.answer("standard", undefined);
  const manual = await newJob(t, page, "手動建立標準的職缺");
  await button(page, "新增能力").click();
  await field(group(page, 1), "能力名稱").fill("還沒存的能力");
  await field(group(page, 1), "題目 1").fill("還沒存的題目");
  await press(page, button(page, "用 AI 產生"));
  await said(page, "alert").waitFor();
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
  await save(t, page, manual, NAMES[3]!);
  await page.reload();
  await count(page, 4);
  assert.equal(await field(group(page, 4), "5 分").inputValue(), skill(3, 2).levels[4]);

  // ---- 手動輸入和工作無關的題目：提醒，但存得進去 ----
  await field(group(page, 2), "題目 2").fill("你結婚了嗎？");
  await button(page, "儲存草稿").click();
  await page.getByRole("note").filter({ hasText: "你結婚了嗎" }).first().waitFor();
  await t.look(page, "jobs-standard-warning");
  await page.reload();
  await count(page, 4);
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
  const now = (await versions(t, manual))[0]!;
  if (now.status === "final") assert.equal(now.names[0], LAST, "定案的不是畫面上的內容");
  else {
    assert.equal(await field(group(page, 1), "能力名稱").inputValue(), LAST);
    await save(t, page, manual, LAST);
    await press(page, button(page, "定案"));
  }
  await button(page, "開新版本").waitFor();
  assert.deepEqual((await versions(t, manual)).map((v) => [v.version, v.status, v.n]), [[1, "final", 4]]);
  for (const name of ["儲存草稿", "用 AI 產生", "新增能力"]) assert.equal(await button(page, name).count(), 0, `定案後不該有「${name}」`);
  await button(page, "開新版本").dblclick();
  await confirm(page);
  await count(page, 4);
  assert.equal(await field(group(page, 1), "能力名稱").inputValue(), LAST);
  assert.deepEqual((await versions(t, manual)).map((v) => [v.version, v.status, v.n]), [[1, "final", 4], [2, "draft", 4]]);

  // ---- AI 給了不該問的題目：不存，指出是哪一題 ----
  const made = await newJob(t, page, "用 AI 產生標準的職缺");
  const bad = reply();
  bad.skills[1]!.questions[1] = "你未來三年有生小孩的計畫嗎？";
  t.answer("standard", bad);
  await press(page, button(page, "用 AI 產生"));
  await page.getByRole("alert").filter({ hasText: "生小孩" }).waitFor();
  assert.equal((await versions(t, made)).reduce((n, v) => n + v.n, 0), 0);

  // ---- 最長的情況：6 項能力各 5 題，長文字；連按兩下也一樣；填進欄位，存了才進資料庫 ----
  const longest = reply(6, 5, LONG).skills;
  t.answer("standard", { skills: longest });
  await button(page, "用 AI 產生").dblclick();
  await confirm(page);
  await count(page, 6);
  assert.equal((await versions(t, made)).reduce((n, v) => n + v.n, 0), 0, "還沒按儲存就寫進資料庫");
  assert.equal(await field(group(page, 6), "題目 5").inputValue(), longest[5]!.questions[4]);
  await t.look(page, "jobs-standard-draft");
  await save(t, page, made, longest[0]!.name);
  assert.deepEqual((await versions(t, made)).map((v) => [v.version, v.status, v.n]), [[1, "draft", 6]]);
  // 手機上：欄位沒有被擠扁，最後的按鈕按得到
  await page.setViewportSize({ width: 320, height: 700 });
  for (const name of ["儲存草稿", "定案"]) await button(page, name).click({ trial: true });
  for (const name of ["題目 5", "5 分"]) assert.ok((await field(group(page, 6), name).boundingBox())!.width >= 180, `${name} 被擠扁`);
  await page.setViewportSize({ width: 1366, height: 800 });

  // ---- 兩個分頁同時改：後存的看到提醒，打的字還在 ----
  const second = await page.context().newPage();
  await second.goto(made);
  await ready(second);
  await field(group(page, 1), "能力名稱").fill("第一個人改的");
  await save(t, page, made, "第一個人改的");
  await field(group(second, 1), "能力名稱").fill("第二個人打的字");
  await button(second, "儲存草稿").click();
  await said(second, "alert").waitFor();
  assert.equal(await field(group(second, 1), "能力名稱").inputValue(), "第二個人打的字");
  assert.equal((await versions(t, made))[0]!.names[0], "第一個人改的");
  await second.close();

  await page.reload();
  await ready(page);
  await press(page, button(page, "定案"));
  await button(page, "開新版本").waitFor();
  await t.look(page, "jobs-standard-final");

  // ---- 不是負責人：看不到草稿，也沒有可以改的東西 ----
  await press(page, button(page, "開新版本"));
  await count(page, 6);
  const SECRET = "只有負責人看得到的草稿";
  await field(group(page, 1), "能力名稱").fill(SECRET);
  await save(t, page, made, SECRET);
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
export default strict(run);
