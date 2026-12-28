// 桌面 App 登入的畫面：系統瀏覽器裡的允許頁，以及 App 等登入時的本機頁（desktop/app/ui）。Google 那一段在 tests/live-login.test.ts。
// 本機頁的約定：App 用 index.html?wait=<6 位數> 顯示核對碼；取消與逾時都叫 desk_open，App 會丟掉那一次登入。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";

/** 和 desktop/live/tests/check.rs 相同，要改就一起改。 */
const CODES = [["E9Melhoa2OwvFrEMTJguCM0suHe9TGCo-dGC8wC5Y_w", "964 404"], ["t-voxhaGfBijXHrCNlFFjXBYALH1TzEC8q19Q_3se14", "074 192"], ["7lCL86-XJI0aGG8cDE35NyQB8NCS8fu7_flQ70NFM4Y", "933 265"]] as const;
const [CH, CODE] = CODES[0], ST = "st_-1", ASK = `challenge=${CH}&state=${ST}`;
const SENT = /964(?: |%20|\+|-)?404/;
const LINK = 'a[href^="opensaid:"]', ALLOW = "數字一樣，允許登入";
const AGENTS = ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140 Safari/537.36", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36"];
const words = (page: Page) => page.locator("main").innerText();

async function liveLogin(t: Pages) {
  const tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@login.test`, one = `己公司 ${tag}`, two = `庚公司 ${tag}`;
  const site = { tx: <T,>(run: (q: Pages["db"]) => Promise<T>) => run(t.db), end: async () => {} };
  await openCompany(site, one, [{ email: mail("admin"), name: "己管理員", admin: true }, { email: mail("iv"), name: "己面試官" }, { email: mail("both"), name: "兩家的人" }]);
  const b = await openCompany(site, two, [{ email: mail("admin2"), name: "庚管理員", admin: true }, { email: mail("both"), name: "兩家的人" }]);
  const at = `${t.base}/interviews/device?${ASK}`;
  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 4).join(" ")}`); } };
  const allow = (page: Page) => page.getByRole("button", { name: ALLOW });
  const visitor = async () => { const p = await (await t.browser.newContext()).newPage(); p.setDefaultTimeout(8000); return p; };
  const member = async (who: string) => { const p = await t.as(mail(who)); p.setDefaultTimeout(8000); return p; };

  await step("沒登入：留在這一頁，登入連結帶著同一次請求；失敗時說明原因，還能再登入", async () => {
    const page = await visitor(), seen = new Set<string>();
    for (const error of ["", "not_allowed", "state", "google", "unavailable"]) {
      const url = at + (error && `&error=${error}`);
      await page.goto(url);
      assert.equal(page.url(), url);
      const said = (await page.getByRole("alert").filter({ hasText: /[一-鿿]/ }).allInnerTexts()).join(" ");
      assert.equal(said.length > 6, error !== "", `${error}：${said}`);
      assert.doesNotMatch(said, /[a-z]+_[a-z]+/);
      seen.add(said);
      const to = new URL((await page.getByRole("link", { name: "用 Google 帳號登入" }).getAttribute("href"))!, t.base);
      assert.deepEqual([to.origin, to.pathname, [...to.searchParams].sort()], [t.base, "/api/google/start", [["challenge", CH], ["state", ST]]], "核對碼與錯誤都不帶走");
      assert.equal(await allow(page).count() + await page.locator(LINK).count(), 0);
    }
    assert.equal(seen.size, 5, "不同的原因說得出差別");
    // 亂寫的代碼不能顯示在頁面上
    await page.goto(`${at}&error=${encodeURIComponent("請打電話給 0900")}`);
    assert.doesNotMatch(await words(page), /0900/);
    await t.look(page, "device-signed-out");
    await page.context().close();
  });

  await step("核對碼：未登入頁與允許頁都看得到，和 App 算的一樣；不送回伺服器", async () => {
    const out = await visitor(), page = await member("iv");
    for (const p of [out, page]) for (const [challenge, code] of CODES) {
      await p.goto(`${t.base}/interviews/device?challenge=${challenge}&state=${ST}`);
      await p.locator("h1").waitFor();
      const s = await words(p);
      assert.ok(s.includes(code), `沒有 ${code}`);
      assert.match(s, /不一樣/, "要說不一樣的時候怎麼辦");
    }
    const sent: string[] = [], posted: string[] = [];
    page.on("request", (r) => posted.push(r.postData() ?? ""));
    page.on("request", (r) => sent.push(`${r.url()}\n${r.postData() ?? ""}\n${JSON.stringify(r.headers())}`));
    await page.goto(at);
    await allow(page).click();
    await page.locator(LINK).waitFor();
    assert.ok(posted.some((s) => s.includes(CH)), "有看到按下允許送出去的內容");
    for (const s of sent) assert.doesNotMatch(s, SENT, "核對碼送出去了");
    assert.doesNotMatch((await page.locator(LINK).getAttribute("href"))!, SENT);
    await t.look(page, "device-allowed");
    await page.context().close();
    await out.context().close();
  });

  await step("不說是哪一種電腦：伺服器只知道有一台電腦的 App 要登入", async () => {
    const page = await member("iv"), jar = await page.context().storageState();
    for (const userAgent of AGENTS) for (const storageState of [undefined, jar]) {
      const p = await (await t.browser.newContext({ userAgent, storageState })).newPage();
      await p.goto(at);
      const s = (await words(p)).replace(/\s+/g, "");
      assert.match(s, /有一台電腦的OpenSaidApp要登入/);
      assert.match(s, /數字要和這裡一樣/);
      assert.doesNotMatch(s, /Mac|Windows|這台/);
      await p.context().close();
    }
    await page.context().close();
  });

  await step("屬於好幾家公司：先選公司，回到同一次請求；允許的是選的那一家", async () => {
    const page = await member("both");
    await page.goto(at);
    await page.getByRole("button", { name: two }).waitFor();
    assert.equal(await allow(page).count(), 0, "還沒選公司就能允許");
    await page.getByRole("button", { name: two }).click();
    await allow(page).waitFor();
    assert.equal(page.url(), at);
    await allow(page).click();
    const link = new URL((await page.locator(LINK).getAttribute("href"))!).searchParams;
    assert.equal(link.get("state"), ST);
    assert.ok(Buffer.from(link.get("code")!.split(".")[0]!, "base64url").toString().includes(b.tenant), "代碼不是選的那一家");
    await page.context().close();
  });

  await step("在另一個分頁換了公司：舊的這頁按允許要被擋", async () => {
    const page = await member("both");
    await page.goto(at);
    await page.getByRole("button", { name: one }).click();
    await allow(page).waitFor();
    const tab = await page.context().newPage();
    await tab.goto(at);
    await tab.getByRole("button", { name: two }).click();
    await tab.locator("li", { hasText: two }).waitFor();
    await allow(page).click();
    await page.getByRole("alert").filter({ hasText: /公司/ }).first().waitFor();
    assert.equal(await page.locator(LINK).count(), 0);
    await page.context().close();
  });

  await step("challenge 或 state 出現兩次：當作不完整", async () => {
    const page = await member("iv"), out = await visitor();
    for (const p of [page, out]) for (const more of [`&challenge=${CODES[1][0]}`, `&challenge=${CH}`, "&state=x", `&state=${ST}`]) {
      await p.goto(at + more);
      await p.locator("h1").waitFor();
      assert.equal(await allow(p).count() + await p.locator('a[href*="/api/google"]').count(), 0, more);
      assert.doesNotMatch(await words(p), /\d{3} \d{3}/);
    }
    await page.context().close();
    await out.context().close();
  });

  await step("連結一分鐘就收回，說明過期，可以再允許一次", async () => {
    const page = await member("iv");
    await page.clock.install();
    await page.goto(at);
    await allow(page).click();
    await page.locator(LINK).waitFor();
    await page.clock.runFor(40_000);
    assert.equal(await page.locator(LINK).count(), 1, "還沒過期就收掉");
    await page.clock.runFor(20_000);
    await page.locator(LINK).waitFor({ state: "detached" });
    await page.getByRole("alert").filter({ hasText: /過期/ }).waitFor();
    await allow(page).click();
    await page.locator(LINK).waitFor();
    await page.context().close();
  });

  await step("App 的本機頁：等登入時顯示核對碼；取消、10 分鐘、登入失敗回來都收掉", async () => {
    const page = await visitor(), ui = join(import.meta.dirname, "../../desktop/app/ui"), home = "https://app.example.com/index.html";
    assert.ok(existsSync(ui), "還沒有本機頁");
    await page.route("https://app.example.com/**", (r) => {
      const name = new URL(r.request().url()).pathname.slice(1);
      return r.fulfill({ contentType: name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html; charset=utf-8", body: readFileSync(join(ui, name), "utf8") });
    });
    await page.clock.install();
    await page.addInitScript(`window.asked = []; window.__TAURI__ = { core: { invoke: async (name, args) => { asked.push([name, args]); if (name === "desk_open") throw "signed_out"; return null; } } };`);
    const shown = page.getByText(CODE), login = page.getByRole("button", { name: /登入/ }).first();
    const opened = () => page.evaluate(() => (window as unknown as { asked: [string][] }).asked.filter((a) => a[0] === "desk_open").length);
    const wait = async () => {
      await page.goto(`${home}?wait=${CODE.replace(" ", "")}`);
      await shown.waitFor();
      assert.equal(await opened(), 0, "一打開就把這次登入取消了");
      assert.ok((await words(page)).includes(ALLOW), `要說網頁上真的有的按鈕：「${ALLOW}」`);
    };
    await page.goto(home);
    await login.waitFor();
    assert.equal(await shown.isVisible(), false);
    await wait();
    for (const [width, height] of [[360, 560], [1100, 760]] as const) {
      await page.setViewportSize({ width, height });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight));
      await page.screenshot({ path: `shots/app-waiting-${width}.png` });
    }
    await page.getByRole("button", { name: "取消" }).click();
    await login.waitFor();
    assert.deepEqual([await shown.isVisible(), await opened()], [false, 1], "取消要讓 App 丟掉那一次");
    await wait();
    await page.clock.runFor(9 * 60_000);
    assert.ok(await shown.isVisible(), "還在等就收掉了");
    await page.clock.runFor(2 * 60_000);
    await login.waitFor();
    assert.deepEqual([await shown.isVisible(), await opened()], [false, 1]);
    await page.goto(`${home}?failed`);
    await login.waitFor();
    assert.equal(await shown.isVisible(), false);
    for (const odd of ["?wait=12345", "?wait=<b>1</b>", "?wait=1234567"]) {
      await page.goto(home + odd);
      await login.waitFor();
      assert.doesNotMatch(await words(page), /1234|<b>/);
    }
    await page.context().close();
  });

  await step("App 的本機頁：收音時每一種樣子都看得到「正在收音」與「停止收音」；登出前先問、登出後說清楚", async () => {
    const page = await visitor(), ui = join(import.meta.dirname, "../../desktop/app/ui"), home = "https://app.example.com/index.html";
    await page.route("https://app.example.com/**", (r) => {
      const name = new URL(r.request().url()).pathname.slice(1);
      return r.fulfill({ contentType: name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html; charset=utf-8", body: readFileSync(join(ui, name), "utf8") });
    });
    await page.addInitScript(`window.asked = []; window.__TAURI__ = { core: { invoke: async (name, args) => { asked.push([name, args]); if (name === "desk_open") throw location.hash === "#off" ? "offline" : "signed_out"; return null; } } };`);
    const stop = page.getByText("停止收音", { exact: true }), on = page.getByText("正在收音", { exact: true });
    const FULL = "?unsent=1234&ending=5&others=6789&others_ending=3&closing";
    const states = { wait: `?wait=${CODE.replace(" ", "")}`, failed: "?failed", "signed-out": "", offline: "#off", leaving: "?leaving", unsent: "?unsent=12", full: FULL };
    for (const [name, at] of Object.entries(states)) {
      await page.goto("about:blank");
      await page.goto(home + at);
      assert.equal(await stop.isVisible(), false, `${name}：沒有收音`);
      // App 在每一頁載好後、收音開始與停止時都會叫 listening
      await page.evaluate("listening(true)");
      for (const [width, height] of [[320, 560], [375, 667]] as const) {
        await page.setViewportSize({ width, height });
        for (const e of [on, stop]) {
          const box = (await e.boundingBox())!;
          assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, `${name} ${width}：不在畫面裡`);
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} ${width}：可以橫向捲動`);
        await page.screenshot({ path: `shots/app-${name}-${width}.png` });
      }
      // App 攔下這個網址就停止（src/lib.rs 的 STOP）
      assert.equal(await stop.evaluate((e) => (e.closest("a") as HTMLAnchorElement).href), "https://app.example.com/stop");
      await page.evaluate("listening(false)");
      assert.equal(await stop.isVisible() || await on.isVisible(), false);
    }
    // 授權頁很長：捲到中間、捲到底，都還看得到、按得到
    await page.goto("https://app.example.com/licenses.html");
    await page.evaluate("document.getElementById('mic').hidden = false");
    for (const [width, height] of [[320, 560], [375, 667]] as const) for (const part of [0, 0.5, 1]) {
      await page.setViewportSize({ width, height });
      await page.evaluate((x) => scrollTo(0, document.documentElement.scrollHeight * x), part);
      const at = await stop.evaluate((e) => { const b = e.getBoundingClientRect(); return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === e; });
      assert.ok(at, `授權頁 ${width}：捲到 ${part * 100}% 按不到停止收音`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `授權頁 ${width}：可以橫向捲動`);
      await page.screenshot({ path: `shots/app-licenses-${width}-${part * 100}.png` });
    }
    const asked = () => page.evaluate(() => (window as unknown as { asked: unknown[] }).asked);
    await page.goto(`${home}?unsent=12`);
    assert.match(await words(page), /12 句/);
    assert.deepEqual(await asked(), [], "還沒回答");
    await page.getByRole("button", { name: "還是要登出" }).click();
    assert.deepEqual(await asked(), [["desk_sign_out", { anyway: true }]]);
    await page.goto(`${home}?unsent=12`);
    await page.getByRole("button", { name: "取消" }).click();
    assert.doesNotMatch(JSON.stringify(await asked()), /sign_out/);
    // 刪掉待送的結束，公司那邊就一直是進行中，要說
    const STAYS = /一直顯示「進行中」.*按「結束面試」/;
    assert.doesNotMatch(await words(page), STAYS);
    // 沒有的事不用說：待送的結束面試、別的帳號的、還沒收完
    for (const [at, has, not] of [
      ["?unsent=0&ending=1", [/1 場.*結束|結束.*1 場/, STAYS], /0 句|另一個帳號/], ["?unsent=12&ending=2", [/12 句/, /2 場/, STAYS], /另一個帳號/],
      ["?unsent=0&others=7", [/另一個帳號或公司.*7 句/], /0 句|場|進行中/], ["?unsent=0&others_ending=4", [/另一個帳號或公司.*4 場/, STAYS], /0 句/],
      ["?unsent=0&closing", [/還沒收完/], /0 句|另一個帳號/], [FULL, [/1234 句/, /5 場/, /另一個帳號或公司.*6789 句/, /3 場/, STAYS, /還沒收完/], /(?<!\d)0 句/]
    ] as const) {
      await page.goto(home + at);
      const s = await words(page);
      for (const h of has) assert.match(s, h, at);
      assert.doesNotMatch(s, not, at);
      for (const n of ["取消", "還是要登出"]) await page.getByRole("button", { name: n, exact: true }).waitFor();
      assert.deepEqual(await asked(), [], at);
    }
    // 要說的最多時：放得下，捲得到最下面的按鈕
    await page.goto(home + FULL);
    for (const [width, height] of [[320, 560], [375, 667]] as const) {
      await page.setViewportSize({ width, height });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `登出詢問 ${width}：可以橫向捲動`);
      await page.evaluate(() => scrollTo(0, 0));
      assert.ok((await page.getByRole("heading").first().boundingBox())!.y >= 0, `登出詢問 ${width}：捲到頂還看不到標題`);
      const last = page.getByRole("button", { name: "還是要登出" });
      await last.scrollIntoViewIfNeeded();
      const box = (await last.boundingBox())!;
      assert.ok(box.y >= 0 && box.y + box.height <= height, `登出詢問 ${width}：捲不到按鈕`);
      await page.screenshot({ path: `shots/app-sign-out-${width}.png`, fullPage: true });
    }
    for (const [at, has] of [["?out", null], ["?out=token", /30 天/], ["?out=cookie", /失效/], ["?out=both", /30 天.*12 小時/s]] as const) {
      await page.goto(home + at);
      const s = await words(page);
      assert.match(s, /已經登出|已在這台電腦登出/);
      // 沒通知到網站才說，而且要說怎麼辦：到瀏覽器把這一台登出，不叫人停用帳號
      const untold = at === "?out=token" || at === "?out=both";
      for (const h of [/已在這台電腦登出，但沒能通知公司網站/, /瀏覽器.*「登入的電腦」.*登出/]) assert[untold ? "match" : "doesNotMatch"](s, h, at);
      assert.doesNotMatch(s, /撤銷|停用|重新啟用/, at);
      if (untold) for (const [width, height] of [[320, 560], [375, 667]] as const) {
        await page.setViewportSize({ width, height });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at} ${width}：可以橫向捲動`);
        await page.getByRole("button", { name: "登入" }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: `shots/app-${at.replace("?out=", "out-")}-${width}.png`, fullPage: true });
      }
      if (has) assert.match(s, has); else assert.doesNotMatch(s, /天|小時/);
      // 憑證作廢了，換出去的網頁登入跟著失效
      if (at === "?out=cookie") assert.doesNotMatch(s, /小時|30 天/);
      assert.doesNotMatch(JSON.stringify(await asked()), /desk_open/, "剛登出就又想進網站");
    }
    await page.context().close();
  });
  assert.deepEqual(failed, []);
}
export default strict(liveLogin);
