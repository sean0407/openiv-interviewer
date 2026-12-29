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
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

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

  await step("1 第一次是面對面；選線上會議要先看得到說明，按了才開始，並說清楚是哪一種", async () => {
    const id = await meet("選擇測試"), page = await open(id);
    await button(page, "開始收音").waitFor();
    assert.equal(await way(page).inputValue(), "room");
    assert.deepEqual(await way(page).locator("option").allInnerTexts(), ["面對面", "線上會議"]);
    assert.equal(await before(page).count(), 0);
    await way(page).selectOption({ label: "線上會議" });
    const s = await before(page).innerText();
    for (const has of [/標成「?應徵者/, /標成「?面試官/, /其他面試官/, /全部|不只/, /音樂/, /電話/, /耳機/, /靜音/, /停止收音/, /不錄/, /不存/]) assert.match(s, has);
    assert.equal((await calls(page, "live_start")).length, 0);
    await t.look(page, "call-before");
    await small(page, "call-before", ["開始收音"]);
    await button(page, "開始收音").click();
    await until("live_start", async () => (await calls(page, "live_start")).length === 1);
    assert.deepEqual(await calls(page, "live_start"), [{ interview: id, mic: null, lang: "zh-TW", way: "call" }]);
    await way(page).selectOption("room");
    await button(page, "開始收音").click();
    await until("第二次", async () => (await calls(page, "live_start")).length === 2);
    assert.equal((await calls(page, "live_start"))[1]!.way, "room");
  });

  await step("2 記住上次選的；進行中的那一場照它自己的方式；瀏覽器不給存也照常用", async () => {
    const id = await meet("記住測試"), next = await meet("記住下一場"), keep = await browser(), page = await open(id, "", keep);
    await way(page).selectOption("call");
    await page.reload();
    await before(page).waitFor();
    const other = await open(next, "", keep);
    await until("下一場也是線上會議", async () => (await way(other).inputValue()) === "call");
    for (const mode of ["room", "call"]) {
      await t.db("update iv.interviews set status = 'live', mode = $2, started_at = coalesce(started_at, now()) where id = $1", [next, mode]);
      await other.reload();
      await until(`這一場是 ${mode}`, async () => (await way(other).inputValue()) === mode);
    }
    // 進行中也換得了
    await way(other).selectOption("room");
    await button(other, "開始收音").click();
    await until("換方式", async () => (await calls(other, "live_start")).some((c) => c.way === "room"));
    const none = await open(id, `Object.defineProperty(window, "localStorage", { get() { throw new Error("不給存"); } })`);
    await way(none).selectOption("call");
    await before(none).waitFor();
    // 被改成看不懂的內容就當成沒選過
    const odd = await open(id, `localStorage.setItem("opensaid.way", "phone")`);
    await until("亂的內容", async () => (await way(odd).inputValue()) === "room");
  });

  await step("3 沒有電腦聲音的權限：說清楚、按了才問、改好了就能開始；面對面不受影響", async () => {
    const id = await meet("權限測試");
    for (const sound of ["denied", "not_asked"]) {
      const page = await open(id, `window.app.sound = "${sound}"; window.app.ask = "denied"`);
      await button(page, "開始收音").waitFor();
      await way(page).selectOption("call");
      await button(page, "允許收電腦的聲音").waitFor();
      assert.equal(await button(page, "開始收音").count(), 0, "沒有權限不能開始，也不能默默只收麥克風");
      await page.getByText(/只收聲音/).first().waitFor();
      await button(page, "改用手動記錄").waitFor();
      assert.equal((await calls(page, "live_ask")).length, 0, "還沒按就跳出系統視窗");
      if (sound === "denied") { await t.look(page, "call-permission"); await small(page, "call-permission", ["允許收電腦的聲音", "打開系統設定", "我改好了"], /系統會寫成「?螢幕錄製.*只收聲音/); }
      await button(page, "允許收電腦的聲音").click();
      await until("只問一次、問的是電腦的聲音", async () => JSON.stringify(await calls(page, "live_ask")) === JSON.stringify([{ what: "sound" }]));
      await button(page, "打開系統設定").click();
      await until("打開的是電腦聲音那一頁", async () => JSON.stringify(await calls(page, "desk_settings")) === JSON.stringify([{ what: "sound" }]));
      await way(page).selectOption("room");
      await button(page, "開始收音").waitFor();
      await way(page).selectOption("call");
      await page.evaluate(() => { (window as unknown as { app: App }).app.sound = "granted"; });
      await button(page, "我改好了").click();
      await button(page, "開始收音").waitFor();
    }
    // 先處理麥克風：兩個都沒有時一次只問一個
    const page = await open(id, `window.app.access = "not_asked"; window.app.sound = "denied"; localStorage.setItem("opensaid.way", "call")`);
    await button(page, "允許使用麥克風").waitFor();
    assert.equal(await button(page, "允許收電腦的聲音").count(), 0);
    await button(page, "允許使用麥克風").click();
    await button(page, "允許收電腦的聲音").waitFor();
    assert.deepEqual((await calls(page, "live_ask")).map((c) => c.what ?? "mic"), ["mic"]);
  });

  await step("4 線上會議收音中：不用選誰在說話，兩邊正在說的分開顯示、標出是誰", async () => {
    const id = await meet("收音測試"), page = await open(id);
    const line = (speaker: string, text: string, start_ms: number) => ({ client_id: randomUUID(), speaker, text, start_ms, end_ms: start_ms + 900, saved: false });
    await push(page, { interview: id, phase: "listening", way: "call", sides: { candidate: "ok", interviewer: "ok" }, lines: [line("interviewer", "請介紹自己", 0), line("candidate", "你好", 500)], partials: [{ speaker: "candidate", text: "我做了五年" }, { speaker: "interviewer", text: "不好意思" }] });
    await log(page).getByText("我做了五年").waitFor({ timeout: 1000 });
    const rows = (await log(page).innerText()).split("\n").filter((s) => /我做了五年|不好意思/.test(s));
    assert.equal(rows.length, 2, "兩個人正在說的不能黏成一句");
    assert.match(rows.find((s) => s.includes("我做了五年"))!, /應徵者/);
    assert.match(rows.find((s) => s.includes("不好意思"))!, /面試官/);
    assert.deepEqual(await log(page).getByLabel("這句是誰說的").evaluateAll((l) => l.map((e) => (e as HTMLSelectElement).value)), ["interviewer", "candidate"]);
    assert.equal(await page.getByRole("group", { name: "現在誰在說話" }).count(), 0);
    await page.locator("h1").click();
    for (const key of ["1", "2", "0"]) await page.keyboard.press(key);
    await page.waitForTimeout(200);
    assert.equal((await calls(page, "live_speaking")).length, 0, "按數字鍵不能送出沒有用的指令");
    assert.deepEqual([await before(page).count(), await way(page).count()], [0, 0], "收音中不能換方式，要先停");
    // 手動改還是可以
    await log(page).getByLabel("這句是誰說的").nth(1).selectOption("interviewer");
    await until("live_fix", async () => (await calls(page, "live_fix")).some((c) => c.speaker === "interviewer"));
    // 停止之後，正在說的就不見了
    await push(page, { phase: "idle", partials: [], sides: null });
    await button(page, "開始收音").waitFor();
    assert.equal(await log(page).getByText("我做了五年").count(), 0);
  });

  await step("5 其中一路有狀況：說是誰的聲音、怎麼辦，不露出代碼；好了就收掉", async () => {
    const id = await meet("兩路測試"), page = await open(id), seen = new Set<string>();
    const told = page.getByRole("status").filter({ hasText: /[一-鿿]/ });
    await push(page, { interview: id, phase: "listening", way: "call", sides: { candidate: "ok", interviewer: "ok" } });
    await button(page, "停止收音").waitFor();
    assert.equal(await told.count(), 0, "都正常就不要多話");
    let last = "";
    for (const side of ["candidate", "interviewer"]) for (const code of ["quiet", "no_permission", "no_device", "no_model", "hearing_failed"]) {
      await push(page, { sides: { candidate: "ok", interviewer: "ok", [side]: code } });
      // 等到換成這一種的說法才讀，不然讀到的可能還是上一句。只有 hearing_failed 可以和前一種（no_model）一樣
      await until(`${side} ${code} 自己的說法`, async () => (await told.count()) === 1 && (code === "hearing_failed" || (await told.innerText()) !== last));
      const s = last = await told.innerText();
      assert.match(s, side === "candidate" ? /應徵者|電腦的聲音/ : /你/);
      if (side === "candidate" && code !== "quiet") assert.match(s, /電腦的聲音斷了，之後的話分不出是誰說的/);
      assert.match(s, /請/, "要說怎麼辦");
      assert.doesNotMatch(s, /[a-z]+_[a-z]+|quiet/);
      if (!["no_model", "hearing_failed"].includes(code)) { assert.ok(!seen.has(s), `${side} ${code} 和別的說法一樣`); seen.add(s); }
      await button(page, "停止收音").waitFor();
    }
    await push(page, { sides: { candidate: "ok", interviewer: "ok" } });
    await until("收掉", async () => (await told.count()) === 0);
    // 兩路都斷了：說法和麥克風的不一樣
    for (const code of ["no_sound_permission", "no_sound_device"]) {
      await push(page, { phase: "idle", problem: code, sides: null });
      const alert = page.getByRole("alert").filter({ hasText: /電腦/ });
      await alert.waitFor();
      assert.doesNotMatch(await alert.innerText(), /[a-z]+_[a-z]+/);
      if (code === "no_sound_permission") { await button(page, "打開系統設定").click(); await until("打開設定", async () => (await calls(page, "desk_settings")).some((c) => c.what === "sound")); }
      await push(page, { phase: "listening", problem: null });
      await button(page, "停止收音").waitFor();
    }
  });

  await step("6 很多字、兩邊同時說、兩路都有狀況、斷線：不超出、不擠扁，停止鈕一直在", async () => {
    const id = await meet("歐陽測試名字特別長的應徵者 Alexandria Featherstonehaugh"), page = await open(id);
    const lines = Array.from({ length: 30 }, (_, i) => ({ client_id: randomUUID(), speaker: i % 2 ? "candidate" : "interviewer", text: i % 9 ? `第 ${i} 句` : LONG, start_ms: i * 1000, end_ms: i * 1000 + 1500, saved: i < 20 }));
    await push(page, { interview: id, phase: "listening", way: "call", lines, partials: [{ speaker: "candidate", text: LONG }, { speaker: "interviewer", text: "好" }], sides: { candidate: "no_permission", interviewer: "no_permission" }, sending: "offline", waiting: 120, unkept: true });
    await log(page).getByText("第 29 句").waitFor();
    await small(page, "call-busy", ["停止收音"]);
    // 往上捲一下就不會一直被帶到最新的字
    await page.mouse.move(400, 200);
    await page.mouse.wheel(0, -400);
    await button(page, "跳到最新的字").waitFor();
    await t.look(page, "call-busy");
    await push(page, { sides: { candidate: "ok", interviewer: "quiet" }, sending: "ok", waiting: 2, unkept: false, gone: lines.slice(4).map((l) => l.client_id) });
    await t.look(page, "call-quiet", true);
  });

  await step("7 舊版 App：沒有線上會議可以選，照舊開始；記住的選擇不影響", async () => {
    const id = await meet("舊版測試"), page = await open(id, `localStorage.setItem("opensaid.way", "call")`, undefined, BRIDGE);
    await button(page, "開始收音").waitFor();
    assert.deepEqual([await way(page).count(), await before(page).count()], [0, 0]);
    await button(page, "開始收音").click();
    await until("live_start", async () => (await calls(page, "live_start")).length === 1);
    assert.deepEqual(await calls(page, "live_start"), [{ interview: id, mic: null, lang: "zh-TW" }]);
    // 舊版的狀態沒有 way、partials、sides
    await push(page, { interview: id, phase: "listening", partial: "舊版正在說" });
    await log(page).getByText("舊版正在說").waitFor();
    await page.getByRole("group", { name: "現在誰在說話" }).waitFor();
  });

  await step("8 沒有同意：線上會議也不能開始", async () => {
    const page = await open(await meet("沒同意測試", false), `localStorage.setItem("opensaid.way", "call")`);
    await button(page, "改用手動記錄").waitFor();
    assert.equal(await button(page, "開始收音").count(), 0);
    assert.equal(await button(page, "允許收電腦的聲音").count(), 0, "還不能收就先不要叫人開權限");
  });

  await step("9 一般瀏覽器：沒有收音方式可以選", async () => {
    const page = await (await browser()).newPage();
    await page.goto(`${t.base}/interviews/${await meet("瀏覽器測試")}`);
    await page.getByText(/OpenSaid App/).first().waitFor();
    assert.equal(await way(page).count(), 0);
  });

  const NOT_TOLD = /拒絕|不同意|沒有同意|撤回/;
  await step("10 沒有另外同意線上會議：不給開始、不問權限，說法中性；面對面照常", async () => {
    for (const live of [false, true]) {
      const id = await meet(`另外同意測試${live ? "進行中" : ""}`, "no call");
      if (live) await t.db("update iv.interviews set status = 'live', mode = 'room', started_at = now() where id = $1", [id]);
      const page = await open(id, `window.app.sound = "denied"`);
      await button(page, "開始收音").waitFor();
      await way(page).selectOption("call");
      const told = page.getByText(/目前不能用線上會議收音/);
      await told.waitFor();
      assert.equal(await button(page, "開始收音").count(), 0);
      assert.equal(await button(page, "允許收電腦的聲音").count(), 0, "還不能用就不要叫人開權限");
      const s = await page.locator("main").innerText();
      assert.match(s, /面對面/);
      assert.match(s, live ? /筆記/ : /手動/);
      assert.match(s, /不影響應徵/);
      assert.doesNotMatch(s, NOT_TOLD, "不能讓面試官看出是本人不同意");
      if (!live) { await button(page, "改用手動記錄").waitFor(); await t.look(page, "call-consent-none"); await small(page, "call-consent-none", ["改用手動記錄"], /目前不能用線上會議收音/); }
      await way(page).selectOption("room");
      await button(page, "開始收音").click();
      await until("面對面", async () => (await calls(page, "live_start")).length === 1);
      assert.equal((await calls(page, "live_start"))[0]!.way, "room");
    }
    // 網站關掉就和沒有同意一樣
    const id = await meet("網站沒開放測試");
    await t.set("OPENSAID_CALL", undefined);
    try {
      const page = await open(id, `localStorage.setItem("opensaid.way", "call")`);
      await page.getByText(/目前不能用線上會議收音/).waitFor();
      assert.equal(await button(page, "開始收音").count(), 0);
    } finally { await t.set("OPENSAID_CALL", "on"); }
  });

  await step("11 收音中失去同意、兩分鐘問不到、電腦聲音開不起來：說清楚；改選面對面，線上會議的紅字與按鈕就不見", async () => {
    const id = await meet("停下來測試"), page = await open(id), alert = page.locator("main").getByRole("alert").filter({ hasText: /[一-鿿]/ }); // 只看頁面自己的：Next 給螢幕閱讀器唸換頁的那一塊也是 alert，偶爾會唸出標題，留著不會消失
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
      await until(`${code} 的紅字不見`, async () => (await alert.count()) === 0);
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

  await step("13 跟著最新的字：上面的句子被刪、操作區同時變高也不能跟丟；人往上捲就不拉回去", async () => {
    const id = await meet("跟著捲測試"), page = await open(id), later = page.getByRole("button", { name: "跳到最新的字" });
    const all = Array.from({ length: 40 }, (_, i) => ({ client_id: randomUUID(), speaker: i % 2 ? "candidate" : "interviewer", text: `第 ${i} 句`, start_ms: i * 1000, end_ms: i * 1000 + 900, saved: false }));
    await page.setViewportSize({ width: 360, height: 640 });
    const ok = { candidate: "ok", interviewer: "ok" }, end = () => page.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
    const settle = () => page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
    // 刪得比長高的多、差不多、比長高的少
    for (const [n, sides] of [[12, { candidate: "quiet", interviewer: "ok" }], [2, { candidate: "no_permission", interviewer: "no_permission" }], [1, { candidate: "no_permission", interviewer: "no_permission" }]] as const) {
      await push(page, { interview: id, phase: "listening", way: "call", lines: all, gone: [], sides: ok, partials: [] });
      await log(page).getByText("第 39 句").waitFor();
      await settle();
      assert.ok(await end(), "一開始就在最下面");
      await push(page, { lines: all.slice(n), gone: all.slice(0, n).map((l) => l.client_id), sides });
      await settle();
      assert.equal(await log(page).getByText("第 0 句").count(), 0);
      assert.deepEqual([await end(), await later.count()], [true, 0], `刪了 ${n} 句又長高，要還在最新的字`);
    }
    // 剛往上捲，瀏覽器還沒說捲動了，版面就又變了一次
    const at = await page.evaluate(() => { scrollTo(0, scrollY - 300); const y = scrollY; dispatchEvent(new Event("resize")); return y; });
    await settle();
    assert.equal(await page.evaluate(() => scrollY), at, "人往上捲就不能拉回去");
    await push(page, { partials: [{ speaker: "candidate", text: "新的字" }] });
    await later.waitFor();
    assert.equal(await page.evaluate(() => scrollY), at);
    await later.click();
    await until("回到最新的字", end);
  });

  await step("14 很矮的視窗（App 最小是 360x560，檢查到 360x480）：捲到哪裡、有沒有紅字、新的字進來，都看得到也按得到「開始收音」或「停止收音」；往上看的人不拉回去", async () => {
    const id = await meet("最矮的視窗測試"), page = await open(id), later = page.getByRole("button", { name: "跳到最新的字" });
    const all = Array.from({ length: 30 }, (_, i) => ({ client_id: randomUUID(), speaker: i % 2 ? "candidate" : "interviewer", text: `第 ${i} 句，一般長度的回答。`, start_ms: i * 1000, end_ms: i * 1000 + 900, saved: false }));
    const hit = (name: string) => button(page, name).evaluate((e) => { const r = e.getBoundingClientRect(), mid = (r.left + r.right) / 2; return r.left >= 0 && r.right <= innerWidth && [r.top + 4, r.bottom - 4].every((y) => { const top = y >= 0 && y <= innerHeight ? document.elementFromPoint(mid, y) : null; return !!top && e.contains(top); }); });
    const y = () => page.evaluate(() => scrollY), end = () => page.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
    const settle = () => page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
    const calm = { interview: id, way: "call", lines: all, partials: [], sending: "ok", waiting: 0, dropped: 0, problem: null, sides: { candidate: "ok", interviewer: "ok" } };
    const cases: [string, string, object][] = [
      ["開始", "開始收音", { phase: "idle" }],
      ["開始-問不到", "開始收音", { phase: "idle", sides: null, problem: "consent_unknown", waiting: 3, sending: "offline" }],
      ["開始-沒有麥克風", "開始收音", { phase: "idle", sides: null, problem: "no_device" }],
      ["停止", "停止收音", { phase: "listening" }],
      ["停止-最多字", "停止收音", { phase: "listening", problem: "lang_failed", waiting: 120, sending: "offline", sides: { candidate: "no_permission", interviewer: "no_permission" } }],
      ["停止-面對面", "停止收音", { phase: "listening", way: "room", sides: null, problem: "lang_failed", waiting: 120, sending: "offline" }]
    ];
    const bad: string[] = [];
    for (const [width, height] of [[320, 480], [360, 480], [375, 480], [360, 560]] as const) for (const [what, name, more] of cases) {
      const at = `${what} ${width}x${height}`, see = async (where: string) => { if (!(await hit(name))) bad.push(`${at} ${where}`); };
      await page.setViewportSize({ width, height });
      await push(page, { ...calm, ...more });
      if (name === "開始收音") await way(page).selectOption("call");
      await button(page, name).waitFor();
      // 先到最下面，再像人一樣往上捲
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await settle();
      await see("最下面");
      await page.screenshot({ path: `shots/call-short-${what}-end-${width}x${height}.png` });
      await page.mouse.move(100, 60);
      for (const [where, up] of [["中間", -500], ["最上面", -9000]] as const) {
        await page.mouse.wheel(0, up);
        await later.waitFor();
        await settle();
        await see(where);
        const was = await y();
        await push(page, { lines: [{ client_id: randomUUID(), speaker: "candidate", text: `又說了一句。${LONG}`, start_ms: 90_000, end_ms: 91_000, saved: false }], partials: [{ speaker: "candidate", text: LONG }] });
        await settle();
        if ((await y()) !== was) bad.push(`${at} ${where}：新的字把人拉走，${was} → ${await y()}`);
        await see(`${where}，新的字進來後`);
      }
      await page.screenshot({ path: `shots/call-short-${what}-top-${width}x${height}.png` });
      await later.click();
      await until("回到最新的字", end);
      await push(page, { partials: [{ speaker: "candidate", text: `${LONG}${LONG}` }] });
      await settle();
      if (!(await end())) bad.push(`${at}：沒有跟著最新的字`);
      await see("跟著最新的字");
      await push(page, { gone: await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-line]")].map((e) => e.dataset.line)) });
    }
    assert.ok(!bad.length, bad.join("；"));
  });

  await step("15 系統還沒回答能不能收音：說等一下、可以再試，不說成沒有權限；晚到的答案自己更新，不自己開始；連按只送一次", async () => {
    const id = await meet("權限還沒回答"), BLAME = /拒絕|沒有[^。]*權限|沒有預期|沒有回應|不允許|[a-z]+_[a-z]+/;
    const set = (page: Page, more: object) => page.evaluate((m) => { Object.assign((window as unknown as { app: App }).app, m); }, more);
    /** App 等到晚到的答案時做的事 */
    const late = (page: Page, more: object) => page.evaluate((m) => { Object.assign((window as unknown as { app: App }).app, m); window.dispatchEvent(new Event("focus")); }, more);
    const five = (page: Page, name: string) => button(page, name).evaluate((b) => { for (let i = 0; i < 5; i++) (b as HTMLButtonElement).click(); });
    const main = (page: Page) => page.locator("main").innerText(), rest = (page: Page) => page.waitForTimeout(900);
    const sizes = async (page: Page, name: string, buttons: string[], text: RegExp) => {
      await t.look(page, name);
      await small(page, name, buttons);
      for (const [width, height] of [[320, 480], [360, 480], [375, 480], [360, 560]] as const) for (const [where, wheel] of [["top", -9000], ["end", 9000]] as const) {
        await page.setViewportSize({ width, height });
        await page.mouse.move(100, 60);
        await page.mouse.wheel(0, wheel);
        await page.waitForTimeout(300);
        await page.screenshot({ path: `shots/${name}-${where}-${width}x${height}.png` });
        for (const b of buttons) assert.ok(await button(page, b).evaluate((e) => { const r = e.getBoundingClientRect(), mid = (r.left + r.right) / 2; return [r.top + 4, r.bottom - 4].every((y) => { const top = y >= 0 && y <= innerHeight ? document.elementFromPoint(mid, y) : null; return !!top && e.contains(top); }); }), `${name} ${where} ${width}x${height}：按不到「${b}」`);
        if (where === "top") assert.ok(await page.locator("h1").evaluate((e) => { const r = e.getBoundingClientRect(); return [r.top + 4, r.bottom - 4].every((y) => e.contains(document.elementFromPoint(r.left + 8, y))); }), `${name} ${width}x${height}：名字被蓋住`);
        // 很矮時紅字跟著內容捲，捲到底就要整句看得到
        if (where === "end") assert.ok(await page.getByText(text).evaluateAll((all) => all.some((e) => [...e.getClientRects()].every((r) => [r.top + 3, r.bottom - 3].every((y) => { const top = y >= 0 && y <= innerHeight ? document.elementFromPoint(r.left + 3, y) : null; return !!top && (e.contains(top) || top.contains(e)); })))), `${name} ${width}x${height}：看不到說明`);
      }
      await page.setViewportSize({ width: 1100, height: 760 });
    };

    // 麥克風都還不知道
    for (const how of ["按鈕", "晚到的答案"]) {
      const page = await open(id, "window.app.stuck = true");
      await page.getByText("正在檢查麥克風…").waitFor();
      await button(page, "再檢查一次").waitFor();
      assert.equal(await page.getByText("正在檢查麥克風…").count(), 0);
      await page.getByText(/還沒回答.*等/).waitFor();
      assert.doesNotMatch(await main(page), BLAME);
      assert.equal(await button(page, "開始收音").count(), 0);
      const n = (await calls(page, "live_check")).length;
      await five(page, "再檢查一次");
      await rest(page);
      assert.equal((await calls(page, "live_check")).length, n + 1, "連按只問一次");
      await page.getByText(/還沒回答.*等/).waitFor();
      // 按了開始才卡住的，換成同一種說法：那時沒有「開始收音」可以按
      await push(page, { interview: id, way: "room", sides: null, phase: "idle", problem: "permission_unknown" });
      await rest(page);
      assert.doesNotMatch(await main(page), BLAME);
      assert.doesNotMatch(await main(page), /按「開始收音」/, "叫人按不存在的按鈕");
      await push(page, { problem: null });
      if (how === "按鈕") { await sizes(page, "call-mic-unknown", ["再檢查一次", "改用手動記錄"], /還沒回答.*等/); await set(page, { stuck: false }); await button(page, "再檢查一次").click(); }
      else await late(page, { stuck: false });
      await button(page, "開始收音").waitFor();
      assert.equal(await button(page, "再檢查一次").count(), 0);
      await rest(page);
      assert.equal((await calls(page, "live_start")).length, 0, "不能自己開始收音");
      // 已經知道可以收，之後一次問不到不能把人擋下來
      await late(page, { stuck: true });
      await rest(page);
      await button(page, "開始收音").waitFor();
      // 本來是沒有權限、改好了回來卻問不到：不能還說沒有權限
      await late(page, { stuck: false, access: "denied" });
      await button(page, "我改好了").waitFor();
      await set(page, { stuck: true });
      await button(page, "我改好了").click();
      await button(page, "再檢查一次").waitFor();
      assert.doesNotMatch(await main(page), BLAME);
    }

    // 只有電腦的聲音還不知道
    const page = await open(id, `window.app.sound = "unknown"`), unsure = page.getByText(/還沒確認能不能收電腦的聲音/);
    await button(page, "開始收音").waitFor();
    assert.equal(await unsure.count(), 0, "面對面用不到");
    await way(page).selectOption("call");
    await unsure.waitFor();
    assert.equal(await button(page, "允許收電腦的聲音").count(), 0);
    assert.doesNotMatch(await main(page), BLAME);
    await page.getByText(/播放的所有聲音/).first().waitFor();
    await sizes(page, "call-sound-unknown", ["開始收音", "再檢查一次"], /還沒確認能不能收電腦的聲音/);
    await five(page, "開始收音");
    await until("開始", async () => (await calls(page, "live_start")).length > 0);
    await rest(page);
    assert.deepEqual((await calls(page, "live_start")).map((c) => c.way), ["call"], "連按只送一次");
    const alert = page.getByRole("alert").filter({ hasText: /還沒回答/ });
    await push(page, { interview: id, way: "call", sides: null, phase: "idle", problem: "permission_unknown" });
    await alert.filter({ hasText: /等幾秒.*「開始收音」/ }).waitFor();
    assert.doesNotMatch(await main(page), BLAME);
    await sizes(page, "call-start-unknown", ["開始收音", "再檢查一次"], /等幾秒.*「開始收音」/);
    // 卡住的是電腦的聲音，選面對面就不用再說
    await way(page).selectOption("room");
    await until("面對面不用說", async () => (await alert.count()) === 0);
    await way(page).selectOption("call");
    await alert.waitFor();
    // 晚到的答案：App 收掉說法，並請網頁重看
    await push(page, { problem: null });
    await late(page, { sound: "granted" });
    await until("說明不見", async () => (await alert.count()) + (await unsure.count()) + (await button(page, "再檢查一次").count()) === 0);
    await button(page, "開始收音").waitFor();
    await rest(page);
    assert.equal((await calls(page, "live_start")).length, 1, "不能自己開始收音");
    // 本來兩個都可以，這次問不到：麥克風照舊能按，電腦的聲音可能剛被關掉，不能還當作可以
    await late(page, { stuck: true });
    await unsure.waitFor();
    await button(page, "開始收音").waitFor();
    assert.equal(await button(page, "允許收電腦的聲音").count(), 0);
    await late(page, { stuck: false });
    await until("問到了就不用說", async () => (await unsure.count()) === 0);
    // 晚到的答案是不行，才說沒有權限
    await late(page, { sound: "unknown" });
    await unsure.waitFor();
    await late(page, { sound: "denied" });
    await button(page, "允許收電腦的聲音").waitFor();
    assert.equal(await unsure.count(), 0);

    // 按了允許，系統沒有回答
    for (const [name, more, open_] of [["允許使用麥克風", { access: "not_asked" }, { access: "granted" }], ["允許收電腦的聲音", { access: "granted", sound: "denied" }, { sound: "granted" }]] as const) {
      const page = await open(id, `localStorage.setItem("opensaid.way", "call"); window.app.stuck_ask = true; Object.assign(window.app, ${JSON.stringify(more)})`);
      await button(page, name).waitFor();
      await five(page, name);
      const told = page.getByRole("alert").filter({ hasText: /還沒回答/ });
      await told.waitFor();
      await rest(page);
      assert.equal((await calls(page, "live_ask")).length, 1, "連按只問一次");
      assert.equal(await told.count(), 1, "再看一次權限不能把說明收掉");
      assert.doesNotMatch(await told.innerText(), BLAME);
      if (more.access === "not_asked") await sizes(page, "call-ask-unknown", [name], /還沒回答/);
      await late(page, open_);
      await button(page, "開始收音").waitFor();
      assert.equal(await told.count(), 0);
      await rest(page);
      assert.equal((await calls(page, "live_start")).length, 0);
    }
  });

  await step("12 換語言：先顯示選的；換不成回到原本的，之後再選同一個或選回來都會送", async () => {
    const id = await meet("語言測試"), page = await open(id), lang = page.getByLabel("語言");
    await push(page, { interview: id, phase: "listening", way: "call", lang: "zh-TW", sides: { candidate: "ok", interviewer: "ok" } });
    await button(page, "停止收音").waitFor();
    const sent = async () => (await calls(page, "live_lang")).map((c) => c.lang);
    await lang.selectOption("en-US");
    assert.equal(await lang.inputValue(), "en-US", "選了要馬上有反應");
    // 還在換的時候選回來也要送
    await lang.selectOption("zh-TW");
    await until("選回來", async () => (await sent()).join() === "en-US,zh-TW");
    await lang.selectOption("en-US");
    await push(page, { problem: "lang_failed" });
    await until("回到原本的", async () => (await lang.inputValue()) === "zh-TW");
    await page.getByRole("alert").filter({ hasText: /語言/ }).waitFor();
    await lang.selectOption("en-US");
    await until("再選同一個", async () => (await sent()).join() === "en-US,zh-TW,en-US,en-US");
    await push(page, { problem: null, lang: "en-US" });
    await until("換好", async () => (await lang.inputValue()) === "en-US");
    await push(page, { lang: "zh-TW" });
    await until("之後照 App 說的", async () => (await lang.inputValue()) === "zh-TW");
  });

  await t.set("OPENSAID_CALL", undefined);
  assert.deepEqual(failed, []);
}
export default strict(call);
