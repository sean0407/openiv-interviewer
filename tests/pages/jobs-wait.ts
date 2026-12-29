// 真瀏覽器：等 AI 的時候照樣能手動做事；AI 的草稿只填進欄位，不蓋掉人寫的，也不自己存。由 npm run test:pages 執行。寫功能的人不能改這個檔。
// useAsk 本身在 tests/pages/ask.ts 測過，這裡測評分標準這一頁有沒有接對。
import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { Pages } from "../../scripts/pages-kit.ts";
import { button, field, group, hold, NAMES, newJob, press, ready, reply, said, save, unfold, versions } from "../jobs-pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function run(t: Pages) {
  const page = await t.as("lead@a.test");
  page.on("dialog", (d) => void d.accept());
  const name = (n = 1, at: Page = page) => field(group(at, n), "能力名稱");
  const ai = button(page, "用 AI 產生"), cancel = button(page, "取消"), take = button(page, "改用 AI 的版本"), keep = button(page, "保留我的");
  const machine = reply();
  machine.skills.forEach((s) => { s.name = `機器寫的${s.name}`; });
  const written = machine.skills.map((s) => s.name);
  const stored = async (url: string) => (await versions(t, url)).flatMap((v) => v.names).filter(Boolean);
  const shown = async (at: Page = page) => {
    const out: string[] = [];
    for (let n = 1; await group(at, n).count(); n++) out.push(await name(n, at).inputValue());
    return out;
  };
  /** 等某一格變成這個字；直接讀會讀到還沒填好的 */
  const until = async (n: number, text: string) => {
    for (let i = 0; !(await group(page, n).count()) || (await name(n).inputValue()) !== text; i++) {
      assert.ok(i < 100, `第 ${n} 項沒有變成「${text}」`);
      await page.waitForTimeout(100);
    }
    await unfold(page); // AI 填好後只展開第一項
  };
  const add = async (text: string) => {
    await button(page, "新增能力").click();
    await name().fill(text);
    await field(group(page, 1), "題目 1").fill("請說一次實際經過");
  };
  const start = async () => {
    const wait = hold();
    await press(page, ai);
    await wait.asked();
    await cancel.waitFor();
    return wait;
  };

  // ---- 沒動過：直接填進欄位，不用再選；沒按儲存就不進資料庫，按了才存 ----
  const plain = await newJob(t, page, "等待時沒有動");
  let wait = await start();
  await t.look(page, "jobs-wait");
  wait.reply(machine);
  await until(4, written[3]!);
  assert.deepEqual(await shown(), written);
  assert.equal(await take.count(), 0);
  assert.deepEqual(await stored(plain), [], "還沒按儲存就寫進資料庫");
  await save(t, page, plain, written[0]!);
  assert.deepEqual(await stored(plain), written);

  // ---- 等待時手動寫、手動存：不用等 AI；回來後不蓋掉，選「保留我的」之後還能繼續改、繼續存 ----
  const first = await newJob(t, page, "等 AI 時手動儲存");
  wait = await start();
  await add("等待時手動寫的");
  await save(t, page, first, "等待時手動寫的");
  assert.ok(await cancel.isVisible(), "存好的時候 AI 還沒回來");
  wait.reply(machine);
  await take.waitFor();
  assert.deepEqual([await shown(), await stored(first)], [["等待時手動寫的"], ["等待時手動寫的"]]);
  await t.look(page, "jobs-wait-ready");
  await keep.click();
  await take.waitFor({ state: "detached" });
  await name().fill("AI 回來之後再改");
  await save(t, page, first, "AI 回來之後再改");

  // ---- 等待中改了還沒存：不蓋掉、也不混在一起；選「改用 AI 的版本」才換，換了也要按儲存才存 ----
  wait = await start();
  await name().fill("等待中改的名稱");
  wait.reply(machine);
  await take.waitFor();
  assert.deepEqual(await shown(), ["等待中改的名稱"]);
  await take.click();
  await until(4, written[3]!);
  assert.deepEqual([await shown(), await stored(first)], [written, ["AI 回來之後再改"]]);
  await save(t, page, first, written[0]!);
  assert.deepEqual(await stored(first), written);

  // ---- 只改一題或一個分數描述，也算改過 ----
  for (const part of ["說明", "題目 2", "3 分"]) {
    wait = await start();
    await field(group(page, 2), part).fill(`等待中改的${part}`);
    wait.reply(reply());
    await take.waitFor();
    assert.equal(await field(group(page, 2), part).inputValue(), `等待中改的${part}`);
    await keep.click();
  }

  // ---- 取消：馬上能繼續寫；晚到的結果不出現、也不存；之後能再問一次 ----
  const second = await newJob(t, page, "取消 AI");
  wait = await start();
  await cancel.click();
  await cancel.waitFor({ state: "detached" });
  await add("取消後手動寫的");
  await page.waitForTimeout(500);
  wait.reply(machine);
  await page.waitForTimeout(1500);
  assert.deepEqual([await shown(), await stored(second), await take.count()], [["取消後手動寫的"], [], 0]);
  await save(t, page, second, "取消後手動寫的");
  t.answer("standard", machine);
  await press(page, ai);
  await until(4, written[3]!);

  // ---- 等待中別人存了：AI 的草稿照樣填進來，但存的時候要被擋下，不能蓋掉別人的；畫面上的字還在 ----
  // 成功後頁面會重新整理伺服器給的部分，不能順便拿到別人的新版本號
  const third = await newJob(t, page, "等待中別人存了");
  const other = await page.context().newPage();
  await other.goto(third);
  await ready(other);
  wait = await start();
  await button(other, "新增能力").click();
  await name(1, other).fill("別人寫的");
  await field(group(other, 1), "題目 1").fill("別人的題目");
  await button(other, "儲存草稿").click();
  await said(other, "status").waitFor();
  assert.deepEqual(await stored(third), ["別人寫的"]);
  wait.reply(machine);
  await until(4, written[3]!);
  await page.waitForTimeout(1500); // 等重新整理做完
  assert.deepEqual(await shown(), written, "重新整理後草稿不見了");
  await button(page, "儲存草稿").click();
  await said(page, "alert").waitFor();
  assert.deepEqual([await shown(), await stored(third)], [written, ["別人寫的"]]);

  // ---- 職缺內容途中被改：草稿照樣填進來，有提示；沒改就沒有提示 ----
  const fourth = await newJob(t, page, "途中改職缺內容");
  const hint = page.getByRole("note").or(page.getByRole("status")).filter({ hasText: "職缺內容" });
  await other.goto(fourth);
  await ready(other);
  wait = await start();
  await other.getByLabel("職缺內容").fill("改成倉儲管理的工作。");
  await other.getByRole("button", { name: "儲存", exact: true }).click();
  await said(other, "status").waitFor();
  wait.reply(machine);
  await until(4, written[3]!);
  await hint.first().waitFor();
  await t.look(page, "jobs-wait-outdated");
  await page.reload();
  await ready(page);
  t.answer("standard", reply());
  await press(page, ai);
  await until(1, NAMES[0]!);
  assert.equal(await hint.count(), 0, "內容沒有再改，不該提示");
  await page.context().close();
}
export default strict(run);
