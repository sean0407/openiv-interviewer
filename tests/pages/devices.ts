// 登入的電腦（/devices）。規則在 tests/devices.test.ts；這裡看畫面。
//   選單    瀏覽器的右上角選單有「登入的電腦」；App 裡沒有，直接打開只說請在瀏覽器操作
//   每一台  系統種類、登入時間、最後使用時間、「登出這台」；沒有 IP、憑證、電腦名稱
//   管理員  另外看得到公司其他人的，寫是誰；面試官看不到那一區
//   登出    先問，取消就什麼都不動；確定後只有那一台不見，那台的憑證馬上失效
//   長名單  60 位、名字與 Email 很長，320、375 寬按鈕沒有被擠扁
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { strict } from "../pages-strict.ts";
import { BRIDGE } from "./live.ts";

const TITLE = "登入的電腦";

async function devices(t: Pages) {
  const tag = randomUUID().slice(0, 8), f = fixtures(t.db), at = (n: string) => `${n}.${tag}@devices.test`;
  const people = Array.from({ length: 58 }, (_, i) => ({ email: `a-very-long-address-without-any-break-number-${i}.${tag}@devices.test`, name: i % 2 ? `名字特別特別長的面試官${"王".repeat(20)}${i}` : `面試官${i}` }));
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `名稱很長的零售股份有限公司 ${tag}`,
    [{ email: at("boss"), name: "管理員", admin: true }, { email: at("iv"), name: "面試官小林" }, ...people]);
  const [boss, iv, ...rest] = ids as [string, string, ...string[]];
  const computer = async (who: string, system: string, days = 0) => {
    const token = randomBytes(32).toString("base64url"), hash = createHash("sha256").update(token).digest("hex");
    const d = await f.add("devices", { tenant_id: tenant, account_id: who, token_hash: hash, system, created_at: new Date(Date.now() - days * 86_400_000), expires_at: new Date(Date.now() + (30 - days) * 86_400_000) });
    return { token, hash, id: d.id as string };
  };
  const mine = [await computer(iv, "mac", 3), await computer(iv, "windows", 1)], old = await computer(iv, "unknown", 5), bosses = await computer(boss, "mac");
  for (const [i, who] of rest.entries()) await computer(who, i % 2 ? "windows" : "mac");
  await computer(rest[1]!, "mac");
  const alive = async (d: { token: string }) => (await fetch(`${t.base}/api/desk/interviews`, { headers: { authorization: `Bearer ${d.token}` } })).status;

  const mineOf = (p: Page) => p.getByRole("region", { name: "我的電腦" }).getByRole("listitem");
  const theirs = (p: Page) => p.getByRole("region", { name: "公司其他人的電腦" });
  const clean = async (p: Page) => {
    const html = await p.content();
    for (const d of [...mine, old, bosses]) for (const no of [d.token, d.hash]) assert.ok(!html.includes(no), "畫面裡有憑證");
    assert.doesNotMatch(await p.locator("main").innerText(), /\b\d{1,3}(\.\d{1,3}){3}\b/, "不顯示 IP");
  };

  // 面試官：從選單進得去，只有自己的
  const web = await t.as(at("iv"));
  await web.goto(t.base);
  await web.locator("header summary").click();
  await web.getByRole("link", { name: TITLE }).click();
  await web.getByRole("heading", { level: 1, name: TITLE }).waitFor();
  await mineOf(web).first().waitFor();
  assert.deepEqual([await mineOf(web).count(), await theirs(web).count()], [3, 0]);
  for (const [i, system] of [/Mac/, /Windows/, /不知道/].entries()) assert.equal(await mineOf(web).filter({ hasText: system }).count(), 1, String(i));
  for (const text of await mineOf(web).allInnerTexts()) {
    assert.match(text, /登入時間/);
    assert.match(text, /最後使用時間/);
    assert.match(text, /登出這台/);
  }
  await web.getByText("同一台電腦重新登入過，可能會有好幾筆。電腦不見了，請把那台的每一筆都登出。").waitFor();
  await clean(web);
  await t.look(web, "devices-mine");

  // 登出先問：說清楚會怎樣；取消就不動
  const asked: string[] = [];
  let yes = false;
  web.on("dialog", (d) => { asked.push(d.message()); void (yes ? d.accept() : d.dismiss()); });
  const button = mineOf(web).filter({ hasText: "Windows" }).getByRole("button", { name: "登出這台" });
  await button.click();
  await web.waitForTimeout(300);
  assert.match(asked[0] ?? "", /停止收音.*沒連上網路.*連上之後才會停/s, "離線的電腦不會馬上停");
  assert.match(asked[0] ?? "", /收音.*停止.*還沒存.*留在那台電腦.*重新登入/s);
  assert.deepEqual([await alive(mine[1]!), await mineOf(web).count()], [200, 3]);
  yes = true;
  await button.click();
  await mineOf(web).filter({ hasText: "Windows" }).waitFor({ state: "detached" });
  assert.deepEqual([await mineOf(web).count(), await alive(mine[1]!), await alive(mine[0]!)], [2, 401, 200]);

  // 管理員：公司所有人的
  const admin = await t.as(at("boss"));
  await admin.goto(`${t.base}/devices`);
  await theirs(admin).getByRole("listitem").first().waitFor();
  assert.deepEqual([await mineOf(admin).count(), await theirs(admin).getByRole("listitem").count()], [1, 61]);
  await clean(admin);
  const long = theirs(admin).getByRole("listitem").filter({ hasText: people[3]!.email });
  assert.match(await long.innerText(), new RegExp(people[3]!.name));
  for (const width of [320, 375, 1366]) {
    await admin.setViewportSize({ width, height: 700 });
    for (const b of await theirs(admin).getByRole("button", { name: "登出這台" }).evaluateAll((all) => all.map((x) => { const r = x.getBoundingClientRect(), s = document.createRange(); s.selectNodeContents(x); return { w: r.width, right: r.right, lines: new Set([...s.getClientRects()].map((c) => Math.round(c.top))).size }; })))
      assert.ok(b.w >= 80 && b.lines === 1 && b.right <= width, `${width} 寬按鈕被擠扁：${JSON.stringify(b)}`);
  }
  await t.look(admin, "devices-company");
  admin.on("dialog", (d) => { asked.push(d.message()); void d.accept(); });
  const target = theirs(admin).getByRole("listitem").filter({ hasText: "面試官小林" }).filter({ hasText: "Mac" });
  await target.getByRole("button", { name: "登出這台" }).click();
  await target.waitFor({ state: "detached" });
  assert.match(asked.at(-1)!, /面試官小林/, "要說是誰的");
  assert.deepEqual([await alive(mine[0]!), await alive(old), await alive(bosses)], [401, 200, 200]);
  // 都沒有了
  await web.goto(`${t.base}/devices`);
  await mineOf(web).getByRole("button").click();
  await web.getByText("沒有登入中的電腦").waitFor();
  await t.look(web, "devices-none");

  // 成員頁先說停用會怎樣
  await admin.goto(`${t.base}/members`);
  await admin.getByText(/停用.*電腦.*登出.*重新啟用.*重新登入/).waitFor();
  await t.look(admin, "devices-members");

  // App 裡：選單沒有，直接打開也不能做
  const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${bosses.token}` } });
  assert.equal(r.status, 200);
  const ctx = await t.browser.newContext();
  await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);
  const app = await ctx.newPage();
  await app.addInitScript(BRIDGE);
  await app.goto(`${t.base}/devices`);
  await app.locator("main").getByText(/請在瀏覽器操作/).waitFor();
  assert.deepEqual([await app.locator("main").getByRole("listitem").count(), await app.locator("main").getByRole("button").count()], [0, 0]);
  await app.locator("header summary").click();
  assert.equal(await app.getByRole("link", { name: TITLE }).count(), 0);
  await t.look(app, "devices-app");
  await ctx.close();
}
export default strict(devices);
