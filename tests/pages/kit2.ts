// 每個檔案都從乾淨的狀態開始，而且所有分頁的瀏覽器錯誤都收得到。kit.ts 故意留下替身的回覆與開著的瀏覽器視窗。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { watch, type Pages } from "../../scripts/pages-kit.ts";
import { strict, TAKEN } from "../pages-strict.ts";

async function kit2(t: Pages) {
  assert.deepEqual(JSON.parse(readFileSync(process.env.IV_FAKE_AI!, "utf8")), {}, "上一個檔案的替身回覆還在");
  assert.equal(t.browser.contexts().length, 0, "上一個檔案開的視窗還在");

  // 打開或重新整理之後馬上就能打字：這一頁不等的話，每次都太早
  const admin = await t.as("admin@a.test"), late: string[] = [];
  for (const [how, open] of [["打開", () => admin.goto(`${t.base}/candidates/notice`)], ["重新整理", () => admin.reload()]] as const) for (let i = 0; i < 3; i++) {
    await open();
    if (!(await admin.evaluate(TAKEN))) late.push(how);
  }
  assert.deepEqual(late, [], "網頁程式還沒接手就繼續了");

  // 自己開的瀏覽器：故意出錯，不會算進真的問題
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const seen: string[] = [];
    watch(browser, seen);
    const ctx = await browser.newContext();
    for (const n of [1, 2]) { // 沒走 as() 的分頁，與同一個視窗的第二個分頁
      const page = await ctx.newPage();
      await page.goto(`${t.base}/login`);
      await page.evaluate((n) => { console.error(`logged ${n}`); setTimeout(() => { throw new Error(`thrown ${n}`); }); }, n);
      for (let i = 0; i < 50 && seen.length < n * 2; i += 1) await page.waitForTimeout(20);
    }
    for (const what of ["logged 1", "thrown 1", "logged 2", "thrown 2"]) assert.equal(seen.filter((s) => s.includes(what) && s.includes("/login")).length, 1, `${what}: ${seen}`);
  } finally {
    await browser.close();
  }
}
export default strict(kit2);
