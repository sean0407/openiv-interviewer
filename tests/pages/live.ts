// 面試的畫面（真瀏覽器）。桌面 App 用假的 window.__TAURI__ 代替，所以這裡只證明畫面對；真的外殼與麥克風見 desktop/。
//
// 畫面的約定（其他文案、排版不限）：
//   /interviews          h1「面試」；每一場是連到 /interviews/<id> 的連結；負責人有下拉「應徵者」與按鈕「安排面試」，完成後到那一場
//   /interviews/<id>     h1 是應徵者姓名；逐字稿是 role=log、名稱「逐字稿」，每一句帶 data-line=client_id，裡面有下拉「這句是誰說的」
//     在 App 裡          按鈕「開始收音」「停止收音」「結束面試」（按下後要再確認一次），下拉「麥克風」「語言」
//                        group「現在誰在說話」有按鈕「應徵者」「我」「不確定」（aria-pressed），鍵盤 1、2、0 也可以（正在打字或選單上時不算）
//                        沒問過權限時有按鈕「允許使用麥克風」；狀況用 role=alert
//     一般瀏覽器         說明要用 OpenSaid App，並有按鈕「改用手動記錄」；已存的句子照樣看得到、改得了說話者
//   /interviews/device   系統瀏覽器裡的登入確認：按「數字一樣，允許登入」後出現連結「打開 OpenSaid」
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { fixtures } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";

/** 假的 App：記下每個指令，測試用 push 送通知。 */
export const BRIDGE = `(() => {
  const heard = [], calls = [];
  const app = window.app = {
    calls, access: "granted", mics: [{ id: "built-in", name: "MacBook 麥克風", is_default: true }, { id: "usb", name: "會議室的一支名字非常非常長的 USB 桌上型全指向麥克風 Conference 3000", is_default: false }],
    state: { seq: 0, interview: null, phase: "idle", problem: null, dropped: 0, sending: "ok", waiting: 0, downloading: false, speaking: "unknown", lang: "zh-TW", partial: "", lines: [], gone: [], others: 0, others_ending: 0, expiring: 0, expired: 0, unkept: false, revoked: false },
    push(more, skip) {
      const { lines = [], gone = [], ...rest } = more, s = app.state;
      const kept = s.lines.filter((l) => !gone.includes(l.client_id) && !lines.some((n) => n.client_id === l.client_id));
      app.state = { ...s, ...rest, seq: s.seq + 1, lines: [...kept, ...lines] };
      if (!skip) for (const f of heard) f({ event: "live", id: 1, payload: { ...app.state, lines, gone } });
    }
  };
  window.__TAURI__ = {
    core: { invoke: async (name, args = {}) => {
      calls.push([name, args]);
      if (name === "live_state") return structuredClone(app.state);
      if (name === "live_check") return { access: app.access, microphones: app.mics };
      if (name === "live_ask") return (app.access = "granted");
      if (name === "live_speaking") app.push({ speaking: args.speaker });
      if (name === "live_fix") app.push({ lines: app.state.lines.filter((l) => l.client_id === args.clientId).map((l) => ({ ...l, speaker: args.speaker })) });
      return null;
    } },
    event: { listen: async (name, f) => { if (name === "live") heard.push(f); return () => heard.splice(heard.indexOf(f), 1); } }
  };
})()`;
type App = { calls: [string, Record<string, unknown>][]; push: (more: object, skip?: boolean) => void; access: string; state: { lines: object[] } };
const push = (page: Page, more: object, skip = false) => page.evaluate(([m, s]) => (window as unknown as { app: App }).app.push(m as object, s as boolean), [more, skip] as const);
const calls = (page: Page, name: string) => page.evaluate((n) => (window as unknown as { app: App }).app.calls.filter((c) => c[0] === n).map((c) => c[1]), name);
const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 80, `等不到：${what}`); await new Promise((r) => setTimeout(r, 100)); } };
const say = (text: string, start_ms: number, more = {}) => ({ client_id: randomUUID(), speaker: "unknown", text, start_ms, end_ms: start_ms + 900, saved: false, ...more });
const LONG = "這一句特別長，中間沒有停下來，應徵者一口氣說完整個專案的來龍去脈以及每一個人負責的部分，".repeat(8) + "Averyveryverylongwordwithoutanyspaceswhatsoever".repeat(4);
const PROBLEMS = ["no_permission", "no_device", "no_model", "hearing_failed", "missed", "slept", "lang_failed", "no_consent", "offline", "signed_out", "no_interviews_left", "interview_ended", "not_live", "candidate_closed", "already_started", "not_found", "other_device", "taken_over", "still_open", "revoked", "permission_unknown"];

async function live(t: Pages) {
  const f = fixtures(t.db), tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@live.test`;
  const { tenant, ids } = await openCompany({ tx: (run) => run(t.db), end: async () => {} }, `戊公司 ${tag}`, [
    { email: mail("admin"), name: "戊管理員", admin: true }, { email: mail("lead"), name: "戊負責人", hire: true }, { email: mail("iv"), name: "戊面試官" }, { email: mail("else"), name: "沒被指派的人" }
  ]);
  const job = await openJob(t, tenant, ids[1]!, `面試 ${tag}`), own = { tenant_id: tenant };
  const standard = (await f.add("standards", { ...own, job_id: job, version: 1 })).id as string;
  for (let position = 1; position <= 4; position++) await f.add("skills", { ...own, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position });
  await t.db("update iv.standards set status = 'final' where id = $1", [standard]);
  await f.add("quota_ledger", { ...own, kind: "trial", amount: 20 });
  const notice = await f.notice(tenant);
  const person = async (name: string, consent = true) => {
    const id = await f.candidate(tenant, job, name);
    await f.link(tenant, id, notice);
    if (consent) await f.consent(tenant, id, notice, "transcript");
    await f.add("assignments", { ...own, candidate_id: id, account_id: ids[2] });
    return id;
  };
  const meet = async (name: string, consent = true) => {
    const candidate = await person(name, consent);
    return { candidate, id: (await f.add("interviews", { ...own, candidate_id: candidate, standard_id: standard, mode: "room" })).id as string };
  };
  const row = async (id: string) => (await t.db("select status, mode from iv.interviews where id = $1", [id]))[0]!;
  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 4).join(" ")}`); } };
  const iv = await t.as(mail("iv")), lead = await t.as(mail("lead"));
  const open = async (id: string, set = "") => {
    const page = await iv.context().newPage();
    await page.addInitScript(`${BRIDGE};${set}`);
    page.setDefaultTimeout(8000);
    await page.goto(`${t.base}/interviews/${id}`);
    await page.locator("h1").waitFor();
    return page;
  };
  const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const log = (page: Page) => page.getByRole("log", { name: "逐字稿" });
  /** App 最小視窗 360x560：控制鈕都在畫面裡、沒有蓋住，橫向不捲動 */
  const small = async (page: Page, name: string, buttons: (string | RegExp)[]) => {
    await page.setViewportSize({ width: 360, height: 560 });
    await page.waitForTimeout(200);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}：可以橫向捲動`);
    for (const b of buttons) {
      const at = button(page, b).first();
      const ok = await at.evaluate((e) => { const r = e.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && !!top && (e.contains(top) || top.contains(e)); });
      assert.ok(ok, `${name}：「${b}」不在畫面裡或被蓋住`);
    }
    await page.screenshot({ path: `shots/${name}-360x560.png` });
  };

  await step("1 負責人安排一場，面試官的名單看得到", async () => {
    const id = await person("安排測試");
    await lead.goto(`${t.base}/interviews`);
    await lead.getByRole("heading", { level: 1, name: "面試" }).waitFor();
    await lead.getByLabel("應徵者").selectOption({ label: await lead.getByLabel("應徵者").locator("option", { hasText: "安排測試" }).innerText() });
    await button(lead, "安排面試").click();
    await lead.waitForURL(/\/interviews\/[0-9a-f-]{36}$/);
    assert.equal((await t.db("select count(*)::int as n from iv.interviews where candidate_id = $1", [id]))[0]!.n, 1);
    await iv.goto(`${t.base}/interviews`);
    await iv.getByRole("link", { name: /安排測試/ }).waitFor();
    assert.equal(await button(iv, "安排面試").count(), 0, "面試官不能安排");
    await t.look(iv, "interviews");
    await t.look(lead, "interviews-lead");
  });

  await step("2 沒被指派的人、別家公司看不到", async () => {
    const { id } = await meet("看不到");
    assert.equal((await iv.goto(`${t.base}/interviews/${id}`))!.status(), 200);
    const x = await t.as(mail("else")), y = await t.as("iv@a.test");
    for (const p of [x, y]) assert.equal((await p.goto(`${t.base}/interviews/${id}`))!.status(), 404);
  });

  await step("3 一般瀏覽器：說明要用 App，可以改用手動", async () => {
    const { id } = await meet("手動測試");
    await iv.goto(`${t.base}/interviews/${id}`);
    await iv.getByText(/OpenSaid App/).first().waitFor();
    assert.equal(await button(iv, "開始收音").count(), 0);
    await button(iv, "改用手動記錄").click();
    await until("改成手動", async () => { const r = await row(id); return r.status === "live" && r.mode === "manual"; });
    await t.look(iv, "interview-browser");
  });

  await step("4 開始收音：先不問權限、不自己開始；按了才開始", async () => {
    const { id } = await meet("開始測試"), page = await open(id);
    await button(page, "開始收音").waitFor();
    await page.waitForTimeout(500);
    for (const c of ["live_ask", "live_start"]) assert.equal((await calls(page, c)).length, 0, `還沒按就呼叫了 ${c}`);
    await page.getByLabel("麥克風").selectOption({ value: "usb" });
    await page.getByLabel("語言").selectOption({ value: "en-US" });
    await button(page, "開始收音").click();
    await until("live_start", async () => (await calls(page, "live_start")).length > 0);
    assert.deepEqual(await calls(page, "live_start"), [{ interview: id, mic: "usb", lang: "en-US" }]);
    await page.close();
    const asks = await open(id, `window.app.access = "not_asked"`);
    await button(asks, "允許使用麥克風").click();
    await until("live_ask", async () => (await calls(asks, "live_ask")).length === 1);
    await button(asks, "開始收音").waitFor();
    await asks.close();
  });

  await step("5 說話中：字馬上出現、誰在說話、改說話者、停止與結束", async () => {
    const { id } = await meet("說話測試"), page = await open(id);
    await push(page, { interview: id, phase: "listening", partial: "說到一半" });
    await log(page).getByText("說到一半").waitFor({ timeout: 1000 });
    const a = say("第一句", 0), b = say("第二句", 1000);
    await push(page, { partial: "", lines: [a, b], waiting: 2 });
    await log(page).getByText("第二句").waitFor({ timeout: 1000 });
    assert.equal(await log(page).getByText("說到一半").count(), 0);
    const who = page.getByRole("group", { name: "現在誰在說話" }), on = (n: string) => who.getByRole("button", { name: n }).getAttribute("aria-pressed");
    assert.deepEqual([await on("應徵者"), await on("我"), await on("不確定")], ["false", "false", "true"]);
    await who.getByRole("button", { name: "應徵者" }).click();
    await until("按下應徵者", async () => (await on("應徵者")) === "true");
    await page.locator("h1").click();
    for (const [key, name] of [["2", "我"], ["0", "不確定"], ["1", "應徵者"]] as const) { await page.keyboard.press(key); await until(`按鍵 ${key}`, async () => (await on(name)) === "true"); }
    const before = (await calls(page, "live_speaking")).length;
    const pick = page.locator(`[data-line="${a.client_id}"]`).getByLabel("這句是誰說的");
    await pick.focus();
    await page.keyboard.press("2");
    assert.equal((await calls(page, "live_speaking")).length, before, "在選單上按數字不能切換");
    await pick.selectOption("candidate");
    await until("live_fix", async () => (await calls(page, "live_fix")).some((c) => c.clientId === a.client_id && c.speaker === "candidate"));
    assert.equal(await pick.inputValue(), "candidate");
    await button(page, "停止收音").click();
    await until("live_stop", async () => (await calls(page, "live_stop")).length === 1);
    await push(page, { phase: "idle" });
    await button(page, "結束面試").click();
    assert.equal((await calls(page, "live_end")).length, 0, "結束不能復原，要再確認一次");
    await page.close();
  });

  await step("5b 頁首的狀態跟著 App：這一場在收音就是「進行中」；別場在收音、還沒開始過的都是「還沒開始」", async () => {
    const { id } = await meet("頁首測試"), other = await meet("頁首另一場"), page = await open(id), chip = page.locator(".head");
    await chip.getByText("還沒開始").waitFor();
    await push(page, { interview: other.id, phase: "listening" });
    await page.waitForTimeout(500);
    assert.match(await chip.innerText(), /還沒開始/, "別場在收音");
    // 開始失敗的也沒有開始過
    await push(page, { interview: id, phase: "idle", problem: "no_device" });
    await page.waitForTimeout(300);
    assert.match(await chip.innerText(), /還沒開始/, "沒有開始成功");
    // 公司的資料還沒更新（畫面重新拿之前）也要對
    await push(page, { phase: "listening", problem: null });
    await chip.getByText("進行中").waitFor({ timeout: 3000 });
    assert.doesNotMatch(await chip.innerText(), /還沒開始/);
    await page.close();
    // 公司說進行中、App 停著：開始過就是進行中
    await t.db("update iv.interviews set status = 'live', started_at = now() where id = $1", [id]);
    const again = await open(id);
    await again.locator(".head").getByText("進行中").waitFor();
    await again.close();
  });

  await step("6 漏掉通知、重新整理：句子不會少、也不會重複", async () => {
    const { id } = await meet("接續測試"), page = await open(id);
    const a = say("存過的", 0, { saved: true }), b = say("漏掉的", 1000), c = say("後來的", 2000);
    await t.db("update iv.interviews set status = 'live', started_at = now() where id = $1", [id]);
    await f.add("lines", { ...own, interview_id: id, client_id: a.client_id, speaker: "candidate", text: a.text, start_ms: 0, end_ms: 900 });
    await push(page, { interview: id, phase: "listening", lines: [a] });
    await push(page, { lines: [b] }, true);
    await push(page, { lines: [c] });
    await log(page).getByText("漏掉的").waitFor();
    assert.deepEqual(await log(page).locator("[data-line]").evaluateAll((l) => l.map((e) => (e as HTMLElement).dataset.line)), [a, b, c].map((l) => l.client_id));
    await page.reload();
    await log(page).getByText("存過的").waitFor();
    assert.equal(await log(page).locator(`[data-line="${a.client_id}"]`).count(), 1);
    await page.close();
    // 一般瀏覽器裡也看得到存過的，也能改
    await iv.goto(`${t.base}/interviews/${id}`);
    await iv.locator(`[data-line="${a.client_id}"]`).getByLabel("這句是誰說的").selectOption("interviewer");
    await until("改好說話者", async () => (await t.db("select speaker from iv.lines where client_id = $1", [a.client_id]))[0]!.speaker === "interviewer");
  });

  await step("7 每一種狀況都說清楚，已有的字還在", async () => {
    const { id } = await meet("狀況測試"), page = await open(id);
    await push(page, { interview: id, phase: "listening", lines: [say("先前說的話", 0)] });
    const seen = new Set<string>();
    for (const code of PROBLEMS) {
      await push(page, { phase: code === "lang_failed" ? "listening" : "idle", problem: code, dropped: code === "no_consent" ? 2 : 0, revoked: code === "revoked" });
      const alert = page.locator("main").getByRole("alert").filter({ hasText: /[一-鿿]/ }); // 只看頁面自己的：Next 給螢幕閱讀器唸換頁的那一塊也是 alert，偶爾會唸出標題，留著不會消失
      await until(`${code} 的說明`, async () => { const s = (await alert.allInnerTexts()).join(" "); return s.length > 12 && !seen.has(s); });
      const s = (await alert.allInnerTexts()).join(" ");
      seen.add(s);
      assert.doesNotMatch(s, /[a-z]+_[a-z]+/, `${code} 露出代碼`);
      assert.equal(await log(page).getByText("先前說的話").count(), 1, `${code}：字不見了`);
      if (code === "no_permission") { await button(page, /系統設定/).click(); await until("打開設定", async () => (await calls(page, "desk_settings")).length === 1); }
      if (code === "signed_out") { await button(page, /登入/).first().click(); await until("登入", async () => (await calls(page, "desk_sign_in")).length === 1); }
      if (code === "slept") { await small(page, "interview-slept", ["開始收音"]); await page.setViewportSize({ width: 1100, height: 760 }); }
    }
    await push(page, { phase: "listening", problem: null, sending: "offline", waiting: 37, revoked: false });
    await page.getByText(/37 句/).first().waitFor();
    await push(page, { sending: "signed_out" });
    await button(page, /登入/).first().waitFor();
    await button(page, "停止收音").waitFor();
    await page.close();
  });

  await step("7a 被登出之後按「結束面試」、看別場：還是說被登出，不說過期；登入後才不說。舊版 App 沒有 revoked，照 problem 看", async () => {
    const { id } = await meet("被登出測試"), other = await meet("被登出時看的另一場"), alert = (p: Page, s: string) => p.getByRole("alert").getByText(s).waitFor();
    const page = await open(id), away = await open(other.id);
    const never = async (p: Page, what: string) => assert.equal(await p.getByRole("alert").getByText("登入已經過期").count(), 0, what);
    const out = { interview: id, phase: "idle", problem: "revoked", sending: "signed_out", waiting: 3, revoked: true, lines: [say("被登出前說的", 0)] };
    for (const p of [page, away]) { await push(p, out); await alert(p, "這台電腦已經被登出"); }
    // 結束面試：App 把 problem 換掉，revoked 還在
    for (const more of [{ phase: "ended", problem: null }, { phase: "idle", problem: "signed_out" }]) for (const p of [page, away]) {
      await push(p, more);
      await p.waitForTimeout(300);
      await never(p, JSON.stringify(more));
      await alert(p, "這台電腦已經被登出");
      await button(p, "重新登入").waitFor();
    }
    await t.look(page, "interview-revoked");
    await t.look(away, "interview-revoked-other");
    for (const p of [page, away]) { await push(p, { phase: "idle", problem: null, sending: "ok", waiting: 0, revoked: false }); await p.getByRole("alert").getByText("被登出").waitFor({ state: "detached" }); }
    // 只是過期
    await push(away, { sending: "signed_out" });
    await alert(away, "登入已經過期");
    await page.close(); await away.close();
    const old = await open(other.id, "delete window.app.state.revoked");
    await push(old, { interview: id, problem: "revoked", sending: "signed_out" });
    await alert(old, "這台電腦已經被登出");
    await push(old, { problem: null });
    await alert(old, "登入已經過期");
    await old.close();
  });

  await step("7c 結案後還沒存的字：過期或被登出時說要重新登入、確認過才刪；只是斷線才說連上網路後", async () => {
    const { id, candidate } = await meet("結案沒存測試"), page = await open(id);
    await t.db("update iv.candidates set status = 'closed' where id = $1", [candidate]);
    await push(page, { interview: id, phase: "idle", problem: "no_consent", sending: "offline", waiting: 6 });
    await page.getByText("還沒存的 6 句不會再存，連上網路後就會從這台電腦刪掉").waitFor();
    for (const revoked of [false, true]) {
      await push(page, { sending: "signed_out", revoked });
      await page.getByText("還沒存的 6 句不會再存，重新登入、確認過之後就會從這台電腦刪掉").waitFor();
      assert.equal(await page.getByText("連上網路後就會").count(), 0);
    }
    await t.look(page, "interview-closed-signed-out");
    await page.close();
  });

  await step("7d App 說還能記錄之後，公司的新狀態（結案、撤回、結束）蓋得過它", async () => {
    const undo: [string, string, RegExp][] = [["結案", "update iv.candidates set status = 'closed' where id = $1", /已經結案或停用/], ["結束", "update iv.interviews set status = 'ended', started_at = now(), ended_at = now() where candidate_id = $1", /已經結束/], ["撤回", "", /沒有同意逐字稿/]];
    for (const [what, sql, told] of undo) {
      const { id, candidate } = await meet(`${what}蓋過測試`), page = await open(id);
      await push(page, { interview: id, phase: "idle", problem: "still_open", lines: [say("先前說的話", 0)] });
      await page.getByRole("alert").getByText("這一場還能記錄").waitFor();
      await button(page, "開始收音").waitFor();
      await page.waitForLoadState("networkidle");
      if (sql) await t.db(sql, [candidate]);
      else await f.consent(tenant, candidate, notice, "transcript", false);
      // 頁面重新拿一次狀態（和 App 開始、結束、別的動作觸發的一樣）；App 那邊還沒變
      await page.evaluate(() => (window as unknown as { next: { router: { refresh: () => void } } }).next.router.refresh());
      await page.getByRole("alert").getByText(told).waitFor();
      assert.equal(await page.getByText("這一場還能記錄").count(), 0, what);
      assert.equal(await button(page, "開始收音").count(), 0, `${what}之後還能按開始收音`);
      await t.look(page, `interview-again-${{ 結案: "closed", 結束: "ended", 撤回: "consent" }[what]}`);
      await page.close();
    }
  });

  await step("7b 這一場已經不在了：說清楚刪了幾句，刪掉的字從畫面拿掉", async () => {
    const { id } = await meet("不在了測試"), page = await open(id), lines = [say("留不住的第一句", 0), say("留不住的第二句", 1000)];
    await push(page, { interview: id, phase: "listening", lines });
    await log(page).getByText("留不住的第二句").waitFor();
    await push(page, { phase: "idle", problem: "not_found", dropped: 12, gone: lines.map((l) => l.client_id) });
    await page.getByRole("alert").getByText("這一場的資料已經不在了，這台電腦上沒送出的 12 句也刪了").waitFor();
    assert.equal(await log(page).getByText("留不住的").count(), 0);
    await t.look(page, "interview-gone");
    await page.close();
  });

  await step("8 沒有同意：不能開始收音，說明原因並可改手動", async () => {
    const { id } = await meet("沒同意測試", false), page = await open(id);
    await page.getByText(/同意/).first().waitFor();
    const start = button(page, "開始收音");
    assert.ok((await start.count()) === 0 || (await start.isDisabled()), "沒有同意卻可以按開始");
    await button(page, "改用手動記錄").waitFor();
    await page.close();
  });

  await step("9 最小視窗、長文字、很多句：不超出、不擠扁，控制鈕一直在", async () => {
    const { id } = await meet("歐陽測試名字特別長的應徵者 Alexandria Featherstonehaugh"), page = await open(id);
    const many = Array.from({ length: 300 }, (_, i) => say(i % 7 ? `第 ${i} 句，一般長度的回答。` : LONG, i * 1000, { speaker: ["candidate", "interviewer", "unknown"][i % 3] }));
    await push(page, { interview: id, phase: "listening", lines: many, partial: LONG, sending: "offline", waiting: 120 });
    await log(page).getByText("第 299 句").waitFor();
    const keys = ["停止收音", "應徵者", /^我/, "不確定"];
    await small(page, "interview-long", keys);
    const wide = await page.locator("[data-line]").evaluateAll((l) => Math.min(...l.map((e) => Math.max(...[...e.querySelectorAll("*"), e].filter((x) => [...x.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim().length > 6) && !x.closest("select")).map((x) => x.getBoundingClientRect().width)))));
    assert.ok(wide >= 200, `句子只有 ${wide} 寬，被擠扁了`);
    // 看得到最新的字（正在說的那一段的結尾），不必自己捲，也沒被控制鈕蓋住
    const newest = () => log(page).evaluate((e) => {
      const all = [...e.querySelectorAll("*")].filter((x) => !x.closest("select") && [...x.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()));
      const r = all.at(-1)!.getBoundingClientRect(), top = document.elementFromPoint(r.left + 8, r.bottom - 8);
      return r.bottom > 0 && r.bottom <= innerHeight && !!top && e.contains(top);
    });
    assert.ok(await newest(), "看不到最新的字");
    await push(page, { partial: "剛剛說的" });
    await page.waitForTimeout(300);
    assert.ok(await newest(), "換了一段後看不到最新的字");
    // 往上捲去看前面的話時，新的字不能把畫面拉走
    const old = log(page).getByText("第 100 句");
    await old.scrollIntoViewIfNeeded();
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(300);
    const was = (await old.boundingBox())!.y;
    await push(page, { partial: "你在看前面的時候又說了一些話", lines: [say("你在看前面的時候多了一句", 400_000)] });
    await page.waitForTimeout(300);
    assert.ok(Math.abs((await old.boundingBox())!.y - was) < 5, "正在看前面的句子，卻被拉走");
    await push(page, { problem: "lang_failed" });
    await small(page, "interview-long-problem", keys);
    await push(page, { problem: null, lines: many.slice(0, 1) });
    await page.evaluate((keep) => (window as unknown as { app: App }).app.push({ gone: keep }), many.slice(20).map((l) => l.client_id));
    await until("變短", async () => (await log(page).locator("[data-line]").count()) === 21);
    await t.look(page, "interview");
    await t.look(page, "interview", true);
    await page.close();
  });

  await step("10 系統瀏覽器裡的登入：要人按才給；換得到憑證，叫得動 API", async () => {
    const verifier = "v".repeat(43), challenge = createHash("sha256").update(verifier).digest("base64url");
    await iv.goto(`${t.base}/interviews/device?challenge=${challenge}&state=st-1`);
    await button(iv, "數字一樣，允許登入").waitFor();
    const count = async () => (await t.db("select count(*)::int as n from iv.devices where account_id = $1", [ids[2]]))[0]!.n as number;
    assert.equal(await iv.locator('a[href^="opensaid:"]').count(), 0);
    await t.look(iv, "device");
    await button(iv, "數字一樣，允許登入").click();
    const link = (await iv.getByRole("link", { name: "打開 OpenSaid" }).getAttribute("href"))!;
    const m = /^opensaid:\/\/login\?code=([\w.-]+)&state=st-1$/.exec(link);
    assert.ok(m, link.slice(0, 30));
    assert.equal(await count(), 0);
    const res = await fetch(`${t.base}/api/desk/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: m[1], verifier }) });
    assert.equal(res.status, 200);
    const { token } = (await res.json()) as { token: string };
    const list = await fetch(`${t.base}/api/desk/interviews`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(list.status, 200);
    assert.ok(((await list.json()) as { interviews: unknown[] }).interviews.length > 0);
    for (const bad of ["", "?challenge=x&state=y", `?challenge=${challenge}`, `?challenge=${challenge}&state=${encodeURIComponent('"><b>')}`]) {
      await iv.goto(`${t.base}/interviews/device${bad}`);
      await iv.locator("h1").waitFor();
      assert.equal(await button(iv, "數字一樣，允許登入").count(), 0, bad);
    }
  });
  assert.deepEqual(failed, []);
}
export default strict(live);
