// 真瀏覽器：等 AI 的時候照樣能手動做事，AI 回來不能蓋掉人寫的內容。由 npm run test:pages 執行。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { button, count, field, group, hold, NAMES, newJob, press, reply, said, save, versions, type Pages } from "../jobs-pages-kit.ts";

export default async function (t: Pages) {
  const page = await t.as("lead@a.test");
  page.on("dialog", (d) => void d.accept());
  const name = (n = 1) => field(group(page, n), "能力名稱");
  const ai = button(page, "用 AI 產生"), cancel = button(page, "取消");
  const machine = reply();
  machine.skills.forEach((s) => { s.name = `機器寫的${s.name}`; });
  const names = async (url: string) => (await versions(t, url)).flatMap((v) => v.names);
  const add = async (text: string) => {
    await button(page, "新增能力").click();
    await name().fill(text);
    await field(group(page, 1), "題目 1").fill("請說一次實際經過");
  };
  /** 給畫面一點時間套用（或不該套用）晚到的結果 */
  const settle = async () => { await cancel.waitFor({ state: "detached" }); await page.waitForTimeout(1000); };

  // ---- 等待時手動存：不用等 AI 就存得進去；AI 回來不蓋掉畫面與資料庫，也還能繼續改、繼續存 ----
  const first = await newJob(t, page, "等 AI 時手動儲存");
  let wait = hold();
  await press(page, ai);
  await wait.asked();
  await cancel.waitFor();
  await t.look(page, "jobs-wait");
  await add("等待時手動寫的");
  await save(t, page, first, "等待時手動寫的");
  assert.ok(await cancel.isVisible(), "存好的時候 AI 還沒回來");
  wait.reply(machine);
  await settle();
  assert.equal(await name().inputValue(), "等待時手動寫的");
  await count(page, 1);
  assert.deepEqual(await names(first), ["等待時手動寫的"]);
  await name().fill("AI 回來之後再改");
  await save(t, page, first, "AI 回來之後再改");

  // ---- 取消：馬上能繼續寫；晚到的結果不出現、也不存；之後能再問一次 ----
  const second = await newJob(t, page, "取消 AI");
  wait = hold();
  await press(page, ai);
  await wait.asked();
  await cancel.click();
  await cancel.waitFor({ state: "detached" });
  await add("取消後手動寫的");
  await page.waitForTimeout(1000); // 讓取消傳到伺服器
  wait.reply(machine);
  await page.waitForTimeout(1500);
  assert.equal(await name().inputValue(), "取消後手動寫的");
  await count(page, 1);
  assert.deepEqual((await names(second)).filter(Boolean), [], "取消了卻還是存了 AI 的草稿");
  await save(t, page, second, "取消後手動寫的");
  t.answer("standard", machine);
  await press(page, ai);
  await count(page, 4);
  assert.deepEqual(await names(second), machine.skills.map((s) => s.name));

  // ---- 等待中改了還沒存：AI 回來不蓋掉打的字，有說明，而且存得進去 ----
  const third = await newJob(t, page, "等待中改內容");
  t.answer("standard", reply());
  await press(page, ai);
  await count(page, 4);
  wait = hold();
  await press(page, ai);
  await wait.asked();
  await name(2).fill("等待中改的名稱");
  wait.reply(machine);
  await settle();
  assert.equal(await name(2).inputValue(), "等待中改的名稱");
  assert.equal(await name(1).inputValue(), NAMES[0], "其他項目也不能混進 AI 的內容");
  await said(page, "status").or(said(page, "alert")).or(page.getByRole("note")).first().waitFor();
  await t.look(page, "jobs-wait-edited");
  await save(t, page, third, "等待中改的名稱");
  assert.deepEqual(await names(third), [NAMES[0], "等待中改的名稱", NAMES[2], NAMES[3]]);

  // ---- 職缺內容途中被改：草稿照樣出現並存好，有提示；沒改就沒有提示 ----
  const fourth = await newJob(t, page, "途中改職缺內容");
  const hint = page.getByRole("note").or(page.getByRole("status")).filter({ hasText: "職缺內容" });
  const other = await page.context().newPage();
  await other.goto(fourth);
  wait = hold();
  await press(page, ai);
  await wait.asked();
  await other.getByLabel("職缺內容").fill("改成倉儲管理的工作。");
  await other.getByRole("button", { name: "儲存", exact: true }).click();
  await said(other, "status").waitFor();
  wait.reply(machine);
  await count(page, 4);
  assert.equal(await name().inputValue(), machine.skills[0]!.name);
  assert.deepEqual(await names(fourth), machine.skills.map((s) => s.name));
  await hint.first().waitFor();
  await t.look(page, "jobs-wait-outdated");
  await other.close();
  await page.reload();
  t.answer("standard", reply());
  await press(page, ai);
  await page.waitForFunction((want) => [...document.querySelectorAll("input")].some((i) => i.value === want), NAMES[0]);
  assert.equal(await hint.count(), 0, "內容沒有再改，不該提示");
  await page.context().close();
}
