// 問 AI 的共用做法：等待時能手動儲存、取消後遲到的結果不會出現、離開頁面就停；沒資格的請求走不到 AI。用的是只有開發時才有的測試頁。
import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function ask(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const { tenant } = await openCompany(site, "問 AI 測試公司", [{ email: "lead@ask.test", name: "問 AI 負責人", admin: true, hire: true }]);
  const other = await openCompany(site, "問 AI 別家", [{ email: "lead@other-ask.test", name: "別家負責人", admin: true, hire: true }]);
  const url = `${t.base}/dev/ask/run`;
  const seen = async () => (await (await fetch(url)).json()) as { asked: number; stopped: number };
  const until = async (what: string, ok: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i += 1) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(what);
  };

  const page = await t.as("lead@ask.test");
  await page.goto(`${t.base}/jobs/new`);
  await page.getByLabel("職缺名稱").fill("測試職缺");
  await page.getByRole("button", { name: "建立職缺" }).click();
  await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split("/").at(-1);
  const open = async (p: Page) => { await p.goto(`${t.base}/dev/ask?job=${job}`); await p.getByRole("button", { name: "請 AI 寫" }).waitFor(); };
  await open(page);
  const field = page.getByLabel("職缺內容"), go = page.getByRole("button", { name: "請 AI 寫" }), waiting = page.getByText("可以先手動填寫"), ready = page.getByText("AI 寫好了"), take = page.getByRole("button", { name: "改用 AI 的版本" });

  // 替身的回覆真的經過網站到畫面
  t.answer("standard", { text: "AI 第一次寫的" });
  await go.click();
  await page.waitForFunction(() => document.querySelector("textarea")!.value === "AI 第一次寫的");
  assert.equal(await waiting.count(), 0);
  assert.equal(await ready.count(), 0, "等待時沒動過，直接填入，不用再問");

  // AI 還在寫的時候，手動改、手動存都不用等
  t.answer("standard", { text: "遲到的結果", wait: 4000 });
  await go.click();
  await waiting.waitFor();
  await t.look(page, "ask-waiting");
  await field.fill("我自己寫的");
  await page.getByRole("button", { name: "儲存" }).click();
  await page.getByRole("status").filter({ hasText: "已儲存" }).waitFor();
  assert.ok(await waiting.isVisible(), "存好的時候 AI 應該還沒回來");
  assert.equal((await t.db("select description from iv.jobs where id = $1", [job]))[0]!.description, "我自己寫的");

  // 等待時打過字、也存了：結果照常回來，但不蓋掉，按了才換。AI 那邊寫的東西畫面會更新，其他正在打的字也還在
  const note = page.getByLabel("備註");
  await note.fill("寫到一半的備註");
  await waiting.waitFor({ state: "detached" });
  await ready.waitFor();
  assert.equal(await field.inputValue(), "我自己寫的");
  await t.look(page, "ask-ready");
  await page.getByRole("button", { name: "保留我的" }).click();
  await ready.waitFor({ state: "detached" });
  assert.equal(await field.inputValue(), "我自己寫的");
  t.answer("standard", { text: "AI 第三次寫的", title: "AI 改的名稱", wait: 1000 });
  await go.click();
  await waiting.waitFor();
  await field.press("End");
  await field.pressSequentially("，再加一句");
  await ready.waitFor();
  await page.getByRole("heading", { name: "AI 改的名稱" }).waitFor();
  assert.deepEqual([await field.inputValue(), await note.inputValue()], ["我自己寫的，再加一句", "寫到一半的備註"]);
  await take.click();
  assert.equal(await field.inputValue(), "AI 第三次寫的");
  assert.equal(await ready.count(), 0);

  // 同一瞬間連按：只問一次
  t.answer("standard", { text: "遲到的結果", wait: 4000 });
  const once = await seen();
  await go.evaluate((b) => { for (let i = 0; i < 3; i += 1) (b as HTMLButtonElement).click(); });
  await until("沒有走到 AI", async () => (await seen()).asked > once.asked);
  await page.waitForTimeout(500);
  assert.equal((await seen()).asked, once.asked + 1, "連按問了不只一次");

  // 取消：馬上能繼續編輯，伺服器也停下來，遲到的結果不出現
  const before = await seen();
  await page.getByRole("button", { name: "取消" }).click();
  await waiting.waitFor({ state: "detached" });
  await field.fill("取消後繼續寫");
  await until("取消沒有傳到伺服器", async () => (await seen()).stopped === before.stopped + 1);
  await page.waitForTimeout(4500);
  assert.equal(await field.inputValue(), "取消後繼續寫");
  assert.deepEqual([await ready.count(), await page.locator("main").getByRole("alert").count(), await page.getByText("遲到的結果").count()], [0, 0, 0], "取消不是錯誤，晚到的也不出現");
  assert.equal((await seen()).stopped, before.stopped + 1);

  // 取消後可以馬上再問；離開頁面也會停
  await go.click();
  await waiting.waitFor();
  await page.locator(".brand").click();
  await page.waitForURL(`${t.base}/`);
  await until("離開頁面後還在跑", async () => (await seen()).stopped === before.stopped + 2);

  // AI 失敗、本月用完：一句話，打的字還在
  await open(page);
  await field.fill("還沒存的字");
  t.answer("standard", undefined);
  await go.click();
  await page.getByRole("alert").filter({ hasText: "手動填寫" }).waitFor();
  await t.db("update iv.tenants set ai_limit_micro_usd = 0 where id = $1", [tenant]);
  await go.click();
  await page.getByRole("alert").filter({ hasText: "本月的 AI 用量已經到" }).waitFor();
  await t.look(page, "ask-limit");
  assert.equal(await field.inputValue(), "還沒存的字");
  // 中間壞掉，回來的不是我們的內容
  await page.route("**/dev/ask/run", (r) => r.fulfill({ body: "<html>" }));
  await go.click();
  await page.getByRole("alert").filter({ hasText: "連線中斷" }).waitFor();
  assert.equal(await field.inputValue(), "還沒存的字");

  // 直接打網址：別的網站、沒登入、別家公司，都沒有走到 AI
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const post = async (headers: Record<string, string>, to = tenant) => {
    const r = await fetch(url, { method: "POST", headers: { origin: t.base, "content-type": "application/json", cookie, ...headers }, body: JSON.stringify({ tenant: to, input: { text: "" } }) });
    return { status: r.status, ...((await r.json()) as { error?: string; ok?: string }) };
  };
  const { asked } = await seen();
  assert.equal((await post({ origin: "https://evil.test" })).status, 403);
  assert.equal((await post({ "sec-fetch-site": "cross-site" })).status, 403);
  assert.match((await post({ cookie: "" })).error!, /登入/);
  assert.match((await post({}, other.tenant)).error!, /公司/);
  const big = await fetch(url, { method: "POST", headers: { origin: t.base, cookie }, body: JSON.stringify({ tenant, input: "字".repeat(100_000) }) });
  assert.match(((await big.json()) as { error: string }).error, /太長/);
  assert.equal((await seen()).asked, asked);
  await post({});
  assert.equal((await seen()).asked, asked + 1, "資格都對才會走到");
}
export default strict(ask);
