// App 裡打到一半按右上角「登出」：和瀏覽器一樣先問。App 的登出是連結 tauri://localhost/sign-out，由 App 攔下來走登出流程。
//   有沒存的字（職缺、評分標準、評分草稿、決定理由）  頁面先用 components/sure.ts 問；「先不要」或 Esc 留在原頁、字還在，App 沒有開始登出
//   按「確定」    連結只走一次，之後 App 照舊問「還有字沒送出」。頁面不替 App 問，也不說沒送出的逐字稿會怎樣
//   沒有沒存的字  不多問，直接走
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { Locator, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { decisionKit } from "../decisions-kit.ts";
import { strict } from "../pages-strict.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

/** App 攔下登出的那一刻：連結真的被走到才算，頁面自己擋掉的不算。 */
const CATCH = `window.followed = 0; addEventListener("click", (e) => { const a = e.target.closest?.('a[href="tauri://localhost/sign-out"]'); if (a && !e.defaultPrevented) { e.preventDefault(); window.followed++; } });`;
type Shell = { followed: number; app: { calls: [string][]; push: (m: object) => void } };
const WAITING = { interview: "11111111-1111-4111-8111-111111111111", waiting: 2 };

async function unsavedInApp(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = decisionKit(() => site);
  const { tenant, ids } = await openCompany(site, "登出前先問公司", [
    { email: "admin@unsaved.test", name: "管理員", admin: true }, { email: "lead@unsaved.test", name: "負責人", hire: true }, { email: "other@unsaved.test", name: "別的負責人", hire: true },
    { email: "peer@unsaved.test", name: "另一位面試官" }, { email: "iv@unsaved.test", name: "面試官" }
  ]);
  const [admin, lead, other, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff];
  const job = await openJob(t, tenant, lead.me, "打到一半的職缺"), job2 = await openJob(t, tenant, other.me, "會計"), empty = await openJob(t, tenant, lead.me, "還沒有標準的職缺");
  const c = await k.company({ tenant, admin, lead, other, onJob, iv, job, job2 });
  const owing = await k.interview(c, { name: "還沒評分的人", team: [lead, iv] }), scored = await k.interview(c, { name: "等決定的人", team: [iv] });
  await k.put(scored, iv, [3, 3, 3, 3]);

  const token = randomBytes(32).toString("base64url");
  await t.db("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [tenant, lead.me, createHash("sha256").update(token).digest("hex")]);
  const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200);
  const ctx = await t.browser.newContext({ viewport: { width: 1366, height: 800 } });
  await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);

  const failed: string[] = [];
  const step = async (name: string, run: (page: Page) => Promise<void>) => {
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    // App 裡跳不出來的 confirm()，叫了就是錯
    page.on("dialog", (d) => { if (d.type() !== "beforeunload") failed.push(`${name}：用了 ${d.type()}()`); void d.accept(); });
    await page.addInitScript(`${BRIDGE};${CATCH}`);
    try { await run(page); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 5).join(" ")}`); }
    await page.close();
  };
  const followed = (page: Page) => page.evaluate(() => (window as unknown as Shell).followed);
  const push = (page: Page) => page.evaluate((m) => (window as unknown as Shell).app.push(m), WAITING);
  const asks = (page: Page) => page.getByRole("dialog");
  const out = async (page: Page) => {
    const link = page.getByRole("link", { name: "登出", exact: true });
    if (!(await link.isVisible())) await page.locator("header summary").click();
    await link.click();
  };

  const places: [string, string, (page: Page) => Promise<Locator>][] = [
    ["職缺", `/jobs/${job}`, async (p) => p.getByLabel("職缺內容")],
    ["評分標準", `/jobs/${empty}`, async (p) => { await p.getByRole("button", { name: "新增能力" }).click(); return p.getByLabel("能力名稱").first(); }],
    ["評分草稿", `/scores/${owing.id}`, async (p) => p.getByLabel(/^理由/).first()],
    ["決定理由", `/compare/${job}/${scored.candidate}`, async (p) => p.getByLabel("理由").first()]
  ];
  for (const [name, path, find] of places) await step(name, async (page) => {
    await page.goto(`${t.base}${path}`);
    const field = await find(page), text = "打到一半、還沒有儲存的字";
    await field.fill(text);
    // 同時還有逐字稿沒送完：那是 App 自己要問的
    await push(page);
    for (const no of ["先不要", "Escape"]) {
      await out(page);
      const box = asks(page);
      await box.getByText(/還有內容沒儲存/).waitFor();
      assert.equal(await box.count(), 1);
      assert.doesNotMatch(await box.innerText(), /逐字稿|\d+ 句/, "沒送出的句子由 App 問，這裡不要說");
      if (no === "Escape") await page.keyboard.press("Escape"); else await box.getByRole("button", { name: no }).click();
      await box.waitFor({ state: "detached" });
      assert.deepEqual([await followed(page), new URL(page.url()).pathname, await field.inputValue()], [0, path, text], `${no}：要留在原頁、字還在`);
    }
    if (name === "評分草稿") {
      await out(page);
      await asks(page).waitFor();
      await t.look(page, "unsaved-app");
      await page.setViewportSize({ width: 1366, height: 800 });
      await page.keyboard.press("Escape");
    }
    await out(page);
    await asks(page).getByRole("button", { name: "確定" }).click();
    await page.waitForFunction(() => (window as unknown as Shell).followed > 0);
    await page.waitForTimeout(300);
    assert.deepEqual([await followed(page), await asks(page).count()], [1, 0], "確定之後要走一次，而且只問一次");
    // 登出流程是 App 的：頁面不能直接叫它，不然跳過「還有字沒送出」
    assert.deepEqual(await page.evaluate(() => (window as unknown as Shell).app.calls.map((x) => x[0]).filter((n) => n.startsWith("desk_"))), []);
  });

  await step("沒有沒存的字：不多問；有逐字稿沒送完也一樣，由 App 問", async (page) => {
    await page.goto(`${t.base}/jobs/${job}`);
    const field = page.getByLabel("職缺內容"), was = await field.inputValue();
    await field.fill("改了");
    await field.fill(was);
    await push(page);
    await out(page);
    await page.waitForFunction(() => (window as unknown as Shell).followed === 1);
    assert.equal(await asks(page).count(), 0);
    // 存好了也不問
    await field.fill("這次有存");
    await page.locator("form", { has: field }).getByRole("button", { name: "儲存", exact: true }).click();
    await page.locator("form", { has: page.getByLabel("職缺內容") }).getByRole("status").waitFor();
    await out(page);
    await page.waitForFunction(() => (window as unknown as Shell).followed === 2);
    assert.equal(await asks(page).count(), 0);
  });
  await ctx.close();
  assert.deepEqual(failed, []);
}
export default strict(unsavedInApp);
