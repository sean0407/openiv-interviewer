// 真瀏覽器：評分標準這一頁，獨立審查找到的問題。由 npm run test:pages 執行。
import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { Pages } from "../../scripts/pages-kit.ts";
import { button, count, field, group, hold, NAMES, newJob, ready, reply, save, versions } from "../jobs-pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function run(t: Pages) {
  const page = await t.as("lead@a.test");
  let answer = true, asked: string[] = [];
  page.on("dialog", (d) => { asked.push(d.message()); void (answer ? d.accept() : d.dismiss()); });
  const name = (n: number, at: Page = page) => field(group(at, n), "能力名稱");
  const names = async () => { const out: string[] = []; for (let n = 1; await group(page, n).count(); n++) out.push(await name(n).inputValue()); return out; };
  const focused = () => page.evaluate(() => document.activeElement?.textContent ?? "");
  const away = (at: Page = page) => at.getByRole("link", { name: "職缺", exact: true }).click();
  /** 手機上捲到題目中間，拍看得到的範圍；固定在畫面底部的那一塊不能超過畫面高的 35%。 */
  const phone = async (at: Page, shot: string) => {
    await at.setViewportSize({ width: 320, height: 700 });
    await field(group(at, 2), "題目 1").evaluate((e) => e.scrollIntoView({ block: "center" }));
    await at.waitForTimeout(400);
    await at.screenshot({ path: `shots/${shot}-view-320.png` });
    const high = await button(at, "定案").evaluate((b) => {
      let e: HTMLElement | null = b as HTMLElement;
      while (e && getComputedStyle(e).position !== "sticky") e = e.parentElement;
      return e?.getBoundingClientRect().height ?? 0;
    });
    await at.setViewportSize({ width: 1366, height: 800 });
    await at.waitForTimeout(200);
    assert.ok(high <= 245, `${shot}：固定的部分高 ${Math.round(high)}，蓋住太多`);
  };

  // ---- 刪除再復原：順序、內容、漏填的提示都和刪除前一樣 ----
  const url = await newJob(t, page, "刪除再復原");
  t.answer("standard", reply(5));
  await button(page, "用 AI 產生").click();
  await count(page, 5);
  await field(group(page, 2), "3 分").fill("");
  await page.getByText(/；[^；]*還有 1 格沒填/).waitFor();
  await button(group(page, 2), "刪除能力").click();
  assert.deepEqual(await names(), [0, 2, 3, 4].map((i) => NAMES[i]));
  await page.getByText("都填好了").waitFor();
  await button(page, "復原").click();
  assert.deepEqual(await names(), NAMES.slice(0, 5));
  await page.getByText(/；[^；]*還有 1 格沒填/).waitFor();
  await button(group(page, 2), "刪除題目 1").click();
  assert.match(await field(group(page, 2), "題目 1").inputValue(), /第 2 個情境/);
  await button(page, "復原").click();
  assert.match(await field(group(page, 2), "題目 1").inputValue(), /第 1 個情境/);
  assert.match(await field(group(page, 2), "題目 2").inputValue(), /第 2 個情境/);
  await button(page, "定案").click();
  await page.getByRole("alert").filter({ hasText: "還不能定案" }).waitFor();
  assert.equal(await page.locator("[aria-invalid=true]").count(), 1);
  assert.equal(await field(group(page, 2), "3 分").getAttribute("aria-invalid"), "true");
  await button(page, "前往標示處").click();
  await page.keyboard.type("補上了");
  assert.equal(await field(group(page, 2), "3 分").inputValue(), "補上了");

  await page.getByText("沒有提醒不代表沒問題").waitFor();

  // ---- 名稱結尾有空白：旁邊的提醒還是要出現 ----
  await name(1).fill("星座是獅子座 ");
  await save(t, page, url, "星座是獅子座");
  await group(page, 1).getByRole("note").filter({ hasText: "星座" }).waitFor();
  await name(1).fill(NAMES[0]!);
  await save(t, page, url, NAMES[0]!);
  const mine = await names();

  // ---- 換回原來的：改過的 AI 版本還換得回來，焦點留在按鈕上 ----
  const machine = reply();
  machine.skills.forEach((s) => { s.name = `機器寫的${s.name}`; });
  t.answer("standard", machine);
  // 讀螢幕軟體只唸「本來就在頁面上」的 role=status 裡新出現的字，所以那個元素要比字早出現
  await page.evaluate(() => {
    const seen = new WeakSet<Element>(), all = () => document.querySelectorAll("[role=status]");
    (window as any).early = false;
    new MutationObserver(() => {
      for (const e of all()) { if (e.textContent!.includes("AI 草稿已填入") && seen.has(e)) (window as any).early = true; seen.add(e); }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    for (const e of all()) seen.add(e);
  });
  await button(page, "用 AI 產生").click();
  await count(page, 4);
  await page.getByText("AI 草稿已填入").waitFor();
  assert.ok(await page.evaluate(() => (window as any).early), "role=status 是和文字一起出現的");
  await name(1).fill("AI 寫的，我又改過");
  await phone(page, "jobs-review-filled");
  await button(page, "換回原來的").click();
  assert.deepEqual(await names(), mine);
  assert.match(await focused(), /^換回/, "焦點掉回頁首");
  await button(page, "換回 AI 的版本").click();
  assert.equal(await name(1).inputValue(), "AI 寫的，我又改過");
  assert.match(await focused(), /^換回原來的/);

  // ---- 沒存就點站內連結：先問；取消就留在這裡 ----
  answer = false; asked = [];
  await away();
  await page.waitForTimeout(700);
  assert.deepEqual([page.url(), asked.length], [url, 1]);
  assert.equal(await name(1).inputValue(), "AI 寫的，我又改過");
  answer = true; asked = [];
  await away();
  await page.waitForURL(`${t.base}/`);
  assert.equal(asked.length, 1, "同意離開只問一次");
  // 職缺內容也一樣，兩邊都沒存也只問一次；存好之後就不問
  await page.goto(url);
  answer = false; asked = [];
  await ready(page);
  await page.getByLabel("職缺內容").fill("還沒存的職缺內容");
  await away();
  await page.waitForTimeout(700);
  assert.deepEqual([page.url(), asked.length], [url, 1]);
  asked = [];
  await name(1).fill("兩邊都沒存");
  await away();
  await page.waitForTimeout(700);
  assert.deepEqual([page.url(), asked.length], [url, 1]);
  await name(1).fill(NAMES[0]!);
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "已儲存" }).first().waitFor();
  asked = [];
  await away();
  await page.waitForURL(`${t.base}/`);
  assert.equal(asked.length, 0);
  answer = true;

  // ---- 真的被別人改過：一次複製我寫的全部內容 ----
  await page.goto(url);
  const second = await page.context().newPage();
  second.on("dialog", (d) => void d.accept());
  await second.goto(url);
  await Promise.all([ready(page), ready(second)]);
  await name(1).fill("第一個人改的");
  await save(t, page, url, "第一個人改的");
  await name(1, second).fill("第二個人打的字");
  await button(second, "儲存草稿").click();
  await second.getByRole("alert").filter({ hasText: "剛被別人改過" }).waitFor();
  await phone(second, "jobs-review-changed");
  await second.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await second.bringToFront();
  await button(second, "複製我寫的全部內容").click();
  await second.getByRole("status").filter({ hasText: "已複製" }).waitFor();
  const copied = await second.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /^能力 1：第二個人打的字\n說明：.+\n題目 1：.+\n題目 2：.+\n1 分：說不出實例\n/);
  assert.equal(copied.match(/^能力 \d：/gm)!.length, 5);
  // 瀏覽器不給複製時，要有別的辦法拿到文字
  await second.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("no")); });
  await button(second, "複製我寫的全部內容").click();
  assert.equal(await second.getByLabel("我寫的全部內容").inputValue(), copied);
  await second.close();

  // ---- AI 寫好了、要選哪一份的時候，手機上固定在底部的那一塊不能太高 ----
  const wait = hold();
  await button(page, "用 AI 產生").click();
  await wait.asked();
  await name(1).fill("等待時改的");
  wait.reply(machine);
  await button(page, "改用 AI 的版本").waitFor();
  await phone(page, "jobs-review-ready");
  await t.look(page, "jobs-review-ready");
  await button(page, "改用 AI 的版本").click();
  assert.equal(await name(1).inputValue(), machine.skills[0]!.name);
  assert.match(await focused(), /^換回原來的/, "按過的按鈕不見了，焦點掉回頁首");
  assert.equal((await versions(t, url)).at(-1)!.names[0], "第一個人改的", "還沒按儲存就寫進資料庫");
  await page.context().close();
}
export default strict(run);
