// 收音時不論畫面在哪一頁，都看得到「正在收音」與「停止收音」（CONTRACT.md「桌面 App：面對面面試」）。App 自己的本機頁在 live-login.ts。
//
// 畫面的約定：
//   App 在收音（phase 是 listening）時，網站每一頁剛好一顆按鈕「停止收音」和一處「正在收音」，不用捲動就看得到，捲動後也在。
//     每一頁包括首頁、登入、選公司、允許登入、錯誤頁、最外層的錯誤頁、找不到頁。
//   在正在收的那一場的頁面（/interviews/<id>），只留原本控制面板裡的那一顆（在 region「收音」外面）；其他頁在 region「收音」裡。
//   沒在收音，或在一般瀏覽器裡，一顆都沒有。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

async function liveStop(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8), mail = `lead.${tag}@stop.test`;
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `辛公司 ${tag}`, [{ email: `admin.${tag}@stop.test`, name: "辛管理員", admin: true }, { email: mail, name: "辛負責人", hire: true }]);
  const job = await openJob(t, tenant, ids[1]!, `停止 ${tag}`), own = { tenant_id: tenant };
  const standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  const meet = async (name: string) => {
    const candidate_id = await f.candidate(tenant, job, name);
    await f.add("assignments", { ...own, candidate_id, account_id: ids[1] });
    return (await f.add("interviews", { ...own, candidate_id, standard_id: standard, mode: "room" })).id as string;
  };
  const here = await meet("正在收音的人"), other = await meet("另一場的人");

  const page = await (await t.as(mail)).context().newPage(), failed: string[] = [];
  page.setDefaultTimeout(4000);
  const listening = `${BRIDGE}; app.state = { ...app.state, seq: 5, interview: "${here}", phase: "listening" };`;
  await page.addInitScript(listening);
  // 允許登入頁平常在系統瀏覽器，但網址在自己的網站裡，App 也打得開
  const device = `/interviews/device?challenge=${"A".repeat(43)}&state=s`;
  const look = async (name: string, path: string, page: Page, arrived: RegExp, panel = false) => {
    try {
      await page.goto(t.base + path);
      await page.locator("h1").filter({ hasText: arrived }).waitFor();
      await page.getByText("正在收音", { exact: true }).first().waitFor();
      const stop = page.getByRole("button", { name: "停止收音", exact: true });
      await stop.first().waitFor();
      const bar = page.getByRole("region", { name: "收音", exact: true }).getByRole("button", { name: "停止收音" });
      assert.deepEqual([await stop.count(), await page.getByText("正在收音", { exact: true }).count(), await bar.count()], [1, 1, panel ? 0 : 1], "停止鈕、「正在收音」、最上面那一條");
      // 360x528 是 App 最小的視窗扣掉標題列
      for (const [width, height] of [[360, 528], [320, 528], [375, 667]] as const) {
        await page.setViewportSize({ width, height });
        for (const y of [0, 99_999]) {
          await page.evaluate((to) => scrollTo(0, to), y);
          const ok = await stop.evaluate((e) => { const r = e.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && !!top && e.contains(top); });
          assert.ok(ok, `${width}x${height}：${y ? "捲到底" : "捲到頂"}時看不到或被蓋住`);
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}：可以橫向捲動`);
        await page.screenshot({ path: `shots/stop-${name}-${width}.png` });
      }
      await stop.click();
      assert.ok(await page.evaluate(() => (window as unknown as { app: { calls: [string][] } }).app.calls.some((c) => c[0] === "live_stop")), "按了沒有停");
    } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 3).join(" ")}`); }
  };
  await look("home", "/", page, /./);
  await look("list", "/interviews", page, /面試/);
  await look("other", `/interviews/${other}`, page, /另一場的人/);
  await look("here", `/interviews/${here}`, page, /正在收音的人/, true);
  await look("new-job", "/jobs/new", page, /職缺/);
  await look("candidates", "/candidates", page, /./);
  await look("missing", `/interviews/${randomUUID()}`, page, /找不到/);
  await look("nowhere", `/no-such-page-${tag}`, page, /找不到/);
  await look("choose", "/choose", page, /公司/);
  await look("device", device, page, /允許/);
  const out = await (await t.browser.newContext()).newPage();
  out.setDefaultTimeout(4000);
  await out.addInitScript(listening);
  await look("login", "/login", out, /./);
  await look("device-out", device, out, /登入/);
  // 收到一半被取消指派：在這一場的頁面也要停得了
  await t.db("delete from iv.assignments where candidate_id = (select candidate_id from iv.interviews where id = $1)", [here]);
  await look("unassigned", `/interviews/${here}`, page, /正在收音的人/, true);
  // 讓名單讀不到資料，錯誤頁才會出來；一定要改回去。另開一個瀏覽器，這裡的 500 是故意的，不算進整套檢查的問題
  const own500 = await t.browser.browserType().launch({ channel: "chrome" });
  await t.db("alter table iv.interviews rename to interviews_away");
  try {
    const broken = await (await own500.newContext({ storageState: await page.context().storageState() })).newPage();
    broken.setDefaultTimeout(8000);
    await broken.addInitScript(listening);
    await look("error", "/interviews", broken, /暫時無法使用/);
  } finally {
    await t.db("alter table iv.interviews_away rename to interviews");
  }
  // 連最外層都壞掉（app/global-error.tsx）：包住每一頁的那一條自己出錯，一般的錯誤頁接不住。第一次聽通知就丟錯，之後正常
  try {
    const fallen = await (await own500.newContext({ storageState: await page.context().storageState() })).newPage();
    fallen.setDefaultTimeout(8000);
    await fallen.addInitScript(`${listening}; (() => { const e = window.__TAURI__.event, was = e.listen; e.listen = (...a) => { e.listen = was; throw new Error("故意的"); }; })()`);
    // 開發時 Next 會用自己的錯誤視窗蓋住整頁，正式版沒有
    await fallen.addInitScript(() => addEventListener("DOMContentLoaded", () => { const s = new CSSStyleSheet(); s.replaceSync("nextjs-portal { display: none; }"); document.adoptedStyleSheets = [s]; }));
    await look("fallen", "/candidates", fallen, /暫時無法使用/);
  } finally {
    await own500.close();
  }
  await out.context().close();
  // 沒有收音、或一般瀏覽器裡就不顯示
  await page.goto(`${t.base}/interviews`);
  await page.evaluate(() => (window as unknown as { app: { push: (m: object) => void } }).app.push({ phase: "idle" }));
  await page.getByText("停止收音").waitFor({ state: "detached" });
  const plain = await t.as(mail);
  await plain.goto(`${t.base}/interviews`);
  await plain.locator("h1").waitFor();
  assert.equal(await plain.getByText("停止收音").count(), 0);
  await page.context().close();
  assert.deepEqual(failed, []);
}
export default strict(liveStop);
