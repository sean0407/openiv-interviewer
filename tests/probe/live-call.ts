// 線上會議的畫面（真瀏覽器、假的 App）。約定見 CONTRACT.md「線上會議」。面對面與舊版 App 的畫面照舊由 tests/pages/live.ts 檢查。
//
// 畫面的約定（其他文案、排版不限）：
//   下拉「收音方式」     面對面（room）、線上會議（call）；只有 App 說得出電腦聲音的權限（live_check 有 sound）才出現，舊版 App 沒有
//   region「線上會議收音前」  選了線上會議、還沒開始收音時：誰會標成誰、電腦的聲音全部都會收、請戴耳機、會議裡靜音這裡照收、不錄畫面也不存聲音
//   沒有電腦聲音的權限   按鈕「允許收電腦的聲音」「打開系統設定」「我改好了」，沒有「開始收音」；隨時改得回面對面
//   沒有電腦聲音的權限時，按鈕旁邊也要有「系統會寫成『螢幕錄製』」這一句，360x480 也看得到
//   沒有線上會議的同意   （i.call 不是 true）選了線上會議就沒有「開始收音」，也不問電腦聲音的權限；說法中性，提示面對面或手動；隨時改得回面對面
//   系統還沒回答權限     （live_check 或 live_ask 回錯誤 permission_unknown、sound 是 unknown、problem 是 permission_unknown）說等一下、按哪個鈕再試，不說成沒有權限；
//                        live_check 失敗有按鈕「再檢查一次」；sound 是 unknown 時照樣有「開始收音」，旁邊說還沒確認；App 送 focus 就自己更新，絕不自己開始收音
//   線上會議收音中       沒有「現在誰在說話」；其中一路有狀況就用 role=status 說是誰的聲音、怎麼辦
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "../pages/candidates.ts";
import { BRIDGE } from "../pages/live.ts";

/** 在 live.ts 的假 App（等於舊版）上加線上會議。ask 是按「允許」之後系統的答案：Mac 會先說 denied，在設定裡打開才算。 */
const CALL = `${BRIDGE};(() => {
  const app = window.app, was = window.__TAURI__.core.invoke;
  Object.assign(app, { sound: "granted", ask: "granted" });
  Object.assign(app.state, { way: "room", partials: [], sides: null });
  window.__TAURI__.core.invoke = async (name, args = {}) => {
    // 系統卡住：等一下才說問不到（真的是 3 秒）
    if ((name === "live_check" && app.stuck) || (name === "live_ask" && app.stuck_ask)) { app.calls.push([name, args]); await new Promise((r) => setTimeout(r, 600)); throw "permission_unknown"; }
    if (name === "live_ask" && args.what === "sound") { app.calls.push([name, args]); return (app.sound = app.ask); }
    const r = await was(name, args);
    return name === "live_check" ? { ...r, sound: app.sound } : r;
  };
})()`;
type App = { calls: [string, Record<string, unknown>][]; push: (more: object) => void; sound: string; access: string; stuck?: boolean; stuck_ask?: boolean };
const push = (page: Page, more: object) => page.evaluate((m) => (window as unknown as { app: App }).app.push(m), more);
const calls = (page: Page, name: string) => page.evaluate((n) => (window as unknown as { app: App }).app.calls.filter((c) => c[0] === n).map((c) => c[1]), name);
const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 80, `等不到：${what}`); await new Promise((r) => setTimeout(r, 100)); } };
const LONG = "這一句特別長，中間沒有停下來，一口氣說完整個專案的來龍去脈以及每一個人負責的部分，".repeat(5) + "Averyveryverylongwordwithoutanyspaceswhatsoever".repeat(4);

async function call(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@call.test`;
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `己公司 ${tag}`, [{ email: mail("admin"), name: "己管理員", admin: true }, { email: mail("lead"), name: "己負責人", hire: true }, { email: mail("iv"), name: "己面試官" }]);
  const job = await openJob(t, tenant, ids[1]!, `線上面試 ${tag}`), own = { tenant_id: tenant };
  const standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  const notice = await f.notice(tenant);
  // 網站要打開 OPENSAID_CALL 才有線上會議；"no call" 是只有逐字稿同意
  await t.set("OPENSAID_CALL", "on");
  const meet = async (name: string, consent: boolean | "no call" = true) => {
    const candidate = await f.candidate(tenant, job, name);
    await f.link(tenant, candidate, notice);
    if (consent) await f.consent(tenant, candidate, notice, "transcript");
    if (consent === true) await f.consent(tenant, candidate, notice, "call");
    await f.add("assignments", { ...own, candidate_id: candidate, account_id: ids[2] });
    return (await f.add("interviews", { ...own, candidate_id: candidate, standard_id: standard, mode: "room" })).id as string;
  };
  const iv = await t.as(mail("iv")), failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 4).join(" ")}`); } };
  /** 每一步用自己的瀏覽器資料，記住的選擇才不會互相影響；keep 給同一步裡的第二頁 */
  const browser = async () => t.browser.newContext({ storageState: await iv.context().storageState() });
  const open = async (id: string, set = "", keep?: Awaited<ReturnType<typeof browser>>, bridge = CALL) => {
    const page = await (keep ?? (await browser())).newPage();
    await page.addInitScript(`${bridge};${set}`);
    page.setDefaultTimeout(8000);
    await page.goto(`${t.base}/interviews/${id}`);
    await page.locator("h1").waitFor();
    return page;
  };
  const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const way = (page: Page) => page.getByLabel("收音方式"), before = (page: Page) => page.getByRole("region", { name: "線上會議收音前" }), log = (page: Page) => page.getByRole("log", { name: "逐字稿" });
  /** App 很矮的視窗 360x480：控制鈕都在畫面裡、沒有蓋住；內容捲得到底，也看得到至少一截 */
  const small = async (page: Page, name: string, buttons: (string | RegExp)[], text?: RegExp) => {
    await page.setViewportSize({ width: 360, height: 480 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: `shots/${name}-360x480.png` });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}：可以橫向捲動`);
    for (const b of buttons) {
      const ok = await button(page, b).first().evaluate((e) => { const r = e.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && !!top && (e.contains(top) || top.contains(e)); });
      assert.ok(ok, `${name}：「${b}」不在畫面裡或被蓋住`);
    }
    if (text) {
      // 同一句可以在上面的說明和按鈕旁各放一次，至少一個要整句看得到
      const seen = await page.getByText(text).evaluateAll((all) => all.some((e) => [...e.getClientRects()].every((r) => [[r.left + 3, r.top + 3], [r.right - 3, r.bottom - 3]].every(([x, y]) => { const top = y! >= 0 && y! <= innerHeight ? document.elementFromPoint(x!, y!) : null; return !!top && (e === top || e.contains(top)); }))));
      assert.ok(seen, `${name}：「${text.source}」被蓋住或不在畫面裡`);
    }
    await page.setViewportSize({ width: 1100, height: 760 });
  };

  const NOT_TOLD = /拒絕|不同意|沒有同意|撤回/;
  for (let round = 0; round < Number(process.env.ROUNDS ?? 20); round++) {
  await step("11 收音中失去同意、兩分鐘問不到、電腦聲音開不起來：說清楚；改選面對面，線上會議的紅字與按鈕就不見", async () => {
    const id = await meet("停下來測試"), page = await open(id, `window.marks = []; addEventListener("change", (e) => marks.push(["change", Math.round(performance.now()), e.target.value]), true); { const f = window.fetch; window.fetch = (...a) => { marks.push(["fetch", Math.round(performance.now()), String(a[0]?.url ?? a[0]).slice(-60)]); return f(...a).then((r) => { marks.push(["got", Math.round(performance.now()), r.status]); return r; }); }; } let sel; setInterval(() => { const x = document.querySelector("label select"); if (x !== sel) { sel = x; marks.push(["select", Math.round(performance.now()), !!x]); } }, 5);`), alert = page.getByRole("alert").filter({ hasText: /[一-鿿]/ });
    const call = { interview: id, way: "call", sides: null, phase: "idle" };
    for (const [code, has] of [["no_call_consent", /線上會議/], ["no_sound_permission", /電腦/], ["no_sound_device", /電腦/]] as const) {
      await push(page, { ...call, problem: null, dropped: 0 });
      await way(page).selectOption("call");
      await push(page, { ...call, problem: code });
      await alert.waitFor();
      const s = await alert.innerText();
      assert.match(s, has);
      assert.doesNotMatch(s, /[a-z]+_[a-z]+/);
      if (code === "no_call_consent") { assert.doesNotMatch(await page.locator("main").innerText(), NOT_TOLD); assert.equal(await button(page, "開始收音").count(), 0); await t.look(page, "call-consent-stopped"); }
      if (code === "no_sound_permission") await button(page, "打開系統設定").waitFor();
      await way(page).selectOption("room");
      await until(`${code} 的紅字不見`, async () => (await alert.count()) === 0).catch(async (e) => { console.log('DBG', code, await alert.evaluateAll((all) => all.map((x) => x.outerHTML.slice(0, 300))), 'way', await way(page).inputValue(), await page.evaluate(() => JSON.stringify({ state: (window as any).app.state, last: { ...localStorage }, marks: (window as any).marks, t: performance.now(), sel: document.querySelectorAll('select').length }))); await way(page).selectOption('call'); await way(page).selectOption('room'); await page.waitForTimeout(500); console.log('DBG again', await alert.count()); throw e; });
      assert.equal(await button(page, "打開系統設定").count(), 0);
      await button(page, "開始收音").waitFor();
    }
    // 刪了幾句的說明不能因為換方式就不見；麥克風的狀況和方式無關，也留著
    await push(page, { ...call, problem: "no_call_consent", dropped: 2 });
    await alert.filter({ hasText: /2 句/ }).waitFor();
    await push(page, { ...call, problem: "no_device", dropped: 0 });
    await alert.filter({ hasText: /麥克風/ }).waitFor();
    await way(page).selectOption("call");
    await push(page, { ...call, problem: "consent_unknown", waiting: 3 });
    await alert.filter({ hasText: /2 分鐘/ }).waitFor();
    await button(page, "開始收音").waitFor();
    await t.look(page, "call-consent-unknown");
    await small(page, "call-consent-unknown", ["開始收音"]);
    // 很矮的視窗：捲到頂看得到應徵者的名字，捲到底按得到按鈕
    for (const width of [320, 360, 375]) {
      await page.setViewportSize({ width, height: 480 });
      const clear = (e: Element) => { const r = e.getBoundingClientRect(), mid = (r.left + r.right) / 2; return [[mid, r.top + 4], [mid, r.bottom - 4]].every(([x, y]) => { const top = y! >= 0 && y! <= innerHeight ? document.elementFromPoint(x!, y!) : null; return !!top && e.contains(top); }); };
      await page.mouse.move(100, 60);
      await page.mouse.wheel(0, -5000);
      await until(`${width}x480 捲到頂`, () => page.evaluate(() => scrollY === 0));
      await page.waitForTimeout(300);
      await page.screenshot({ path: `shots/call-consent-unknown-top-${width}x480.png` });
      assert.ok(await page.locator("h1").evaluate(clear), `${width}x480：捲到頂，名字被蓋住`);
      await page.mouse.wheel(0, 5000);
      await until(`${width}x480 捲到底`, () => page.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 1));
      await page.waitForTimeout(300);
      await page.screenshot({ path: `shots/call-consent-unknown-end-${width}x480.png` });
      for (const name of ["開始收音", "結束面試"]) assert.ok(await button(page, name).evaluate(clear), `${width}x480：捲到底，按不到「${name}」`);
    }
  });

  if (failed.length) break; }
  console.log('rounds done', failed);
  await t.set("OPENSAID_CALL", undefined);
  assert.deepEqual(failed, []);
}
export default strict(call);
