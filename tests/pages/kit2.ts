// 每個檔案都從乾淨的狀態開始，而且所有分頁的瀏覽器錯誤都收得到。kit.ts 故意留下替身的回覆與開著的瀏覽器視窗。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium, type Page } from "playwright";
import { watch, type Pages } from "../../scripts/pages-kit.ts";
import { strict, TAKEN, taken } from "../pages-strict.ts";

async function kit2(t: Pages) {
  assert.deepEqual(JSON.parse(readFileSync(process.env.IV_FAKE_AI!, "utf8")), {}, "上一個檔案的替身回覆還在");
  assert.equal(t.browser.contexts().length, 0, "上一個檔案開的視窗還在");

  // 打開或重新整理之後馬上就能打字：這一頁不等的話，每次都太早
  const admin = await t.as("admin@a.test"), late: string[] = [];
  for (const [how, open] of [["打開", () => admin.goto(`${t.base}/candidates/notice`)], ["重新整理", () => admin.reload()]] as const) for (let i = 0; i < 3; i++) {
    const res = await open();
    if (!(await admin.evaluate(TAKEN))) late.push(how);
    // 找不到頁、空白頁沒有欄位要等，上面那一行一定過
    assert.equal(res?.status(), 200, how);
    assert.ok(await admin.evaluate(() => [...document.querySelectorAll("main :is(input:not([type=hidden]), select, textarea)")].some((e) => e.checkVisibility())), `${how}：這一頁沒有看得到的欄位`);
  }
  assert.deepEqual(late, [], "網頁程式還沒接手就繼續了");

  // 登入後落地的那一頁也一樣。平常是站內換頁，看不出有沒有等，所以換成一個整頁載入、程式又慢的
  const slow = async () => {
    const page = await (await t.browser.newContext()).newPage();
    await page.route("**/*", async (route) => { if (route.request().resourceType() === "script") await new Promise((r) => setTimeout(r, 300)); await route.continue(); });
    await page.goto(`${t.base}/login`, { waitUntil: "domcontentloaded" });
    assert.equal(await page.evaluate(TAKEN), false, "這一頁要還沒接手，才看得出有沒有等");
    return page;
  };
  await strict(async (inner) => {
    const page = await inner.as("admin@a.test");
    assert.ok(await page.evaluate(TAKEN), "登入後還沒接手就繼續了");
    await page.unrouteAll({ behavior: "wait" });
  })({ ...t, as: slow });

  // 等的時候：真的逾時才說沒有接手；頁面或視窗關掉的不能這樣說；換到別的網站就不等了
  const never = async () => {
    const page = await (await t.browser.newContext()).newPage();
    // 程式是空的：載入完了，但永遠不會接手，也沒有錯誤
    await page.route("**/*", (route) => (route.request().resourceType() === "script" ? route.fulfill({ contentType: "text/javascript", body: "" }) : route.continue()));
    await page.goto(`${t.base}/login`, { waitUntil: "load" });
    return page;
  };
  const NEVER = /一直沒有接手/, why = (p: Promise<unknown>) => p.then(() => "沒有錯誤", (e: Error) => e.message);
  assert.match(await why(taken(await never(), t.base, 300)), NEVER);
  for (const [what, shut] of [["頁面", (p) => p.close()], ["視窗", (p) => p.context().close()]] as [string, (p: Page) => Promise<void>][]) for (const how of ["等的時候", "重新整理的時候"]) {
    const page = await never(), said = why(how === "等的時候" ? taken(page, t.base) : page.reload());
    await page.waitForTimeout(200);
    await shut(page);
    assert.doesNotMatch(await said, NEVER, `${how}${what}關掉`);
    assert.match(await said, /closed/, `${how}${what}關掉`);
  }
  const away = await never(), gone = why(taken(away, t.base));
  await away.goto("about:blank", { waitUntil: "load" });
  assert.equal(await gone, "沒有錯誤");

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
