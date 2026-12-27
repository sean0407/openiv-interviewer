// App 視窗裡的網站：用裝置憑證換來的登入，比瀏覽器登入小（CONTRACT.md「桌面 App：面對面面試」的「伺服器」）。擋不擋得住在 tests/live-device.test.ts，這裡看畫面。
//
// 畫面的約定（其他文案、排版不限）：
//   選單      「登出」是連結，網址剛好是 tauri://localhost/sign-out（App 攔下來走登出流程）；沒有「切換公司」。一般瀏覽器照舊是按鈕
//   /members、/candidates/notice、/interviews/device   只有「請在瀏覽器操作」，沒有表單、沒有按鈕、沒有開回 App 的連結
//   /interviews、/interviews/<id>   region「這台電腦」：別的帳號留下的、存不了、快到期、到期刪掉的，各說一句；都沒有就沒有這一塊
//   允許頁    照實寫能做什麼、不能做什麼
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

const ASK = `challenge=${"A".repeat(43)}&state=s`, OUT = "tauri://localhost/sign-out";
type App = { calls: [string, object][]; push: (m: object) => void };

export default async function liveDevice(t: Pages) {
  const tag = randomUUID().slice(0, 8), mail = `boss.${tag}@device.test`, one = `壬公司 ${tag}`, two = `癸公司 ${tag}`, f = fixtures(t.db);
  const site = { tx: <T,>(run: (q: Pages["db"]) => Promise<T>) => run(t.db), end: async () => {} };
  const a = await openCompany(site, one, [{ email: mail, name: "壬管理員", admin: true, hire: true }]), me = a.ids[0]!, own = { tenant_id: a.tenant };
  await openCompany(site, two, [{ email: mail, name: "壬管理員", admin: true, hire: true }]);
  const job = await openJob(t, a.tenant, me, `裝置 ${tag}`), standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  const candidate_id = await f.candidate(a.tenant, job, "裝置應徵者");
  await f.add("assignments", { ...own, candidate_id, account_id: me });
  const room = (await f.add("interviews", { ...own, candidate_id, standard_id: standard, mode: "room" })).id as string;

  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 4).join(" ")}`); } };
  /** App 的視窗：憑證換來的 cookie，加上假的外殼。 */
  const inApp = async () => {
    const token = randomBytes(32).toString("base64url"), hash = createHash("sha256").update(token).digest("hex");
    await f.add("devices", { ...own, account_id: me, token_hash: hash });
    const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    const ctx = await t.browser.newContext();
    await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.addInitScript(BRIDGE);
    return { page, revoke: () => t.db("update iv.devices set revoked_at = now() where token_hash = $1", [hash]) };
  };
  const push = (page: Page, m: object) => page.evaluate((x) => (window as unknown as { app: App }).app.push(x), m);
  const calls = (page: Page) => page.evaluate(() => (window as unknown as { app: App }).app.calls.map((c) => c[0]).filter((n) => n.startsWith("desk_")));

  await step("選單：登出是給 App 攔的連結，沒有切換公司；憑證作廢後下一頁就要重新登入", async () => {
    const { page, revoke } = await inApp();
    await page.goto(t.base);
    await page.locator("summary").click();
    const out = page.getByRole("link", { name: "登出", exact: true });
    await out.waitFor();
    assert.equal(await out.getAttribute("href"), OUT);
    assert.deepEqual([await page.getByRole("button", { name: "登出" }).count(), await page.getByText("切換公司").count(), await page.getByText(two).count()], [0, 0, 0]);
    await t.look(page, "device-menu");
    await page.goto(`${t.base}/choose`);
    await page.locator("body").waitFor();
    assert.deepEqual([await page.getByRole("button", { name: "登出" }).count(), await page.getByText(two).count()], [0, 0], "選公司那一頁");
    await revoke();
    await page.goto(`${t.base}/interviews`);
    assert.equal(new URL(page.url()).pathname, "/login");
    await page.context().close();
  });

  await step("管理的頁面：只說請在瀏覽器操作", async () => {
    const { page } = await inApp();
    for (const [name, path] of [["members", "/members"], ["notice", "/candidates/notice"], ["allow", `/interviews/device?${ASK}`]] as const) {
      await page.goto(t.base + path);
      const main = page.locator("main");
      await main.getByText(/請在瀏覽器操作/).first().waitFor();
      assert.deepEqual([await main.locator("form").count(), await main.getByRole("button").count(), await main.locator('a[href^="opensaid:"], a[href*="/api/google"]').count()], [0, 0, 0], path);
      await t.look(page, `device-${name}`);
    }
    await page.context().close();
  });

  await step("一般瀏覽器照舊：登出是按鈕、可以切換公司、管理頁打得開；允許頁照實寫", async () => {
    const page = await t.as(mail);
    page.setDefaultTimeout(8000);
    await page.getByRole("button", { name: one }).click();
    await page.locator("summary").click();
    await page.getByRole("button", { name: "登出" }).waitFor();
    assert.equal(await page.getByRole("button", { name: two }).count(), 1);
    assert.equal(await page.locator(`a[href="${OUT}"]`).count(), 0);
    await page.goto(`${t.base}/members`);
    await page.getByRole("heading", { name: "加入成員" }).waitFor();
    assert.equal(await page.getByText("請在瀏覽器操作").count(), 0);
    await page.goto(`${t.base}/interviews/device?${ASK}`);
    await page.getByRole("button", { name: "數字一樣，允許登入" }).waitFor();
    const said = (await page.locator("main").innerText()).replace(/\s+/g, "");
    assert.match(said, /30天/);
    // 能做的在「不能」前面，不能做的在後面
    const about = said.slice(said.indexOf("30天")), at = about.indexOf("不能"), can = about.slice(0, at), cannot = at < 0 ? "" : about.slice(at, at + 60);
    for (const w of ["職缺", "應徵者", "面試", "收音", "逐字稿"]) assert.ok(can.includes(w), `沒說能做：${w}`);
    for (const w of ["成員", "購買", "退款", "告知頁", "公司"]) assert.ok(cannot.includes(w), `沒說不能做：${w}`);
    await t.look(page, "device-honest");
    await page.context().close();
  });

  await step("這台電腦：別的帳號留下的、存不了、快到期、到期刪掉的，都說清楚；捨棄要再確認一次", async () => {
    const { page } = await inApp(), box = page.getByRole("region", { name: "這台電腦", exact: true });
    const flat = async () => (await box.innerText()).replace(/\s+/g, "");
    for (const path of ["/interviews", `/interviews/${room}`]) {
      await page.goto(t.base + path);
      await page.locator("h1").waitFor();
      await push(page, { waiting: 0 });
      await page.waitForTimeout(300);
      assert.equal(await box.count(), 0, `${path}：沒有事也佔位子`);
      const cases: [object, RegExp, boolean][] = [
        [{ others: 12 }, /有另一個帳號還沒送出的12句/, true], [{ others_ending: 2 }, /有另一個帳號還沒送出的結束面試2場/, true],
        [{ unkept: true }, /這台電腦目前存不了未送出的字，請保持連線/, false], [{ expiring: 7 }, /7句在24小時內滿7天，還沒送出就會刪掉/, false], [{ expired: 5 }, /5句放了7天還沒送出，已經刪掉/, false]
      ];
      const none = { others: 0, others_ending: 0, unkept: false, expiring: 0, expired: 0 };
      for (const [state, says, mine] of cases) {
        await push(page, { ...none, ...state });
        await box.getByText(/./).first().waitFor();
        await page.waitForTimeout(100);
        const s = await flat();
        assert.match(s, says);
        assert.doesNotMatch(s, /(?<!\d)0[句場]/, "沒有的事不用說");
        assert.equal(await box.getByRole("button", { name: "捨棄" }).count(), mine ? 1 : 0, JSON.stringify(state));
      }
      await push(page, { others: 123, others_ending: 4, unkept: true, expiring: 56, expired: 78 });
      await box.getByText(/123/).waitFor();
      for (const [, says] of cases) assert.match(await flat(), new RegExp(says.source.replace(/\d+(?=句|場)/, "\\d+")));
      await t.look(page, `device-notices-${path === "/interviews" ? "list" : "room"}`);
      await page.setViewportSize({ width: 360, height: 528 });
      await box.getByRole("button", { name: "請原本的人登入" }).click();
      assert.deepEqual(await calls(page), ["desk_sign_in"]);
      // 按一次捨棄還不會刪；取消就回到原樣
      await box.getByRole("button", { name: "捨棄", exact: true }).click();
      const sure = box.getByRole("button", { name: "確定捨棄" });
      await sure.waitFor();
      await page.screenshot({ path: `shots/device-discard-${path === "/interviews" ? "list" : "room"}-360.png`, fullPage: true });
      await box.getByRole("button", { name: "取消" }).click();
      await sure.waitFor({ state: "detached" });
      assert.deepEqual(await calls(page), ["desk_sign_in"], "還沒確認就刪了");
      await box.getByRole("button", { name: "捨棄", exact: true }).click();
      await sure.click();
      assert.deepEqual(await calls(page), ["desk_sign_in", "desk_discard"]);
      await push(page, none);
      await box.waitFor({ state: "detached" });
    }
    await page.context().close();
  });
  assert.deepEqual(failed, []);
}
