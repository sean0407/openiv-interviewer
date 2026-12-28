// 正式版的安全規則（CSP）。執行：node tests/csp-verify.ts（會真的建置一次）。全過才印 VERIFY 那一行，否則結束碼是 1。約定在 CONTRACT.md「網頁的安全規則」。
// 平常的頁面檢查跑的是開發模式，規則比較寬；'unsafe-eval'、行內樣式、快取、存起來的頁面只有這裡看得到。
// 先不接資料庫（登入前的頁面、錯誤頁），再接本機的假資料資料庫，走過登入後的每一頁。都用 Chrome 和 WebKit（桌面 App 與 iPhone 的核心）各跑一次；
// 沒有 WebKit 時印出略過，雲端不准略過（IV_NEED_WEBKIT、IV_WEBKIT_FROM 見 tests/pages/signup.ts）。不連到外面、不寄信、不收錢。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright";
import { ALIVE, attack, ATTACKS, ECPAY, LISTEN, nonceOf, wrong, type Page as Seen } from "./csp-kit.ts";
import { seal } from "../core/token.ts";
import { dbAt, type Pages } from "../scripts/pages-kit.ts";
import { filled, TOLD, told } from "./pages/csp.ts";
import { safari } from "./pages/signup.ts";
import { ENV } from "./pay-kit.ts";
import { CRON, crowd } from "./pay-pages.ts";
import { taxId } from "./signup-kit.ts";

const next = "node_modules/next/dist/bin/next", AUTH_SECRET = randomBytes(32).toString("hex");
const port = await new Promise<number>((ok, no) => {
  const x = createServer().once("error", no);
  x.listen(0, "127.0.0.1", () => { const p = (x.address() as AddressInfo).port; x.close(() => ok(p)); });
});
const base = `http://127.0.0.1:${port}`, kept = readFileSync("next-env.d.ts", "utf8");
// 建置時沒有收款設定，啟動時才給：換模式不必重新建置，也不會忘了
const env = { ...process.env, NODE_ENV: "production" as const, DATABASE_URL: "", ECPAY_MODE: "", AUTH_SECRET };
const built = spawnSync("node", [next, "build"], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
writeFileSync("next-env.d.ts", kept);
assert.equal(built.status, 0, `正式版建不起來：${built.stdout.slice(-800)}${built.stderr.slice(-800)}`);
let n = 0;
const ok = (what: string) => { n++; console.log(`  ok ${what}`); };

// ---- 沒有先存好的頁面：存起來的會帶著同一個舊 nonce。_global-error 是 Next 一定會產的，實際打開時不會用到它（下面有試） ----
const saved = readdirSync(".next/server/app", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".html"));
assert.deepEqual(saved.filter((f) => f !== "_global-error.html"), [], "這些頁面在建置時就存好了，要改成每次產生");
ok("沒有先存好的頁面");

/** more：多給的環境變數；load：先載入的檔案。 */
async function site(mode: "test" | "live" | "", run: () => Promise<void>, more: Record<string, string> = {}, load: string[] = []) {
  const server = spawn("node", [...load.map((f) => `--import=${f}`), next, "start", "-H", "127.0.0.1", "-p", String(port)], { env: { ...env, ECPAY_MODE: mode, ...more }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { log += d; });
  try {
    for (let i = 0; !(await fetch(`${base}/login`).catch(() => null)); i++) {
      assert.ok(i < 100 && server.exitCode === null, "正式版沒有啟動");
      await new Promise((r) => setTimeout(r, 200));
    }
    await run();
    return log;
  } finally {
    const gone = new Promise((done) => server.once("exit", done));
    if (server.exitCode === null && server.kill()) await gone;
  }
}
// ---- 瀏覽器 ----
const webkit = await safari("正式版的安全規則");
const engines: [string, () => Promise<Browser>][] = [["Chrome", () => chromium.launch({ channel: "chrome" })], ...(webkit ? [["WebKit", () => safari("") as Promise<Browser>] as [string, () => Promise<Browser>]] : [])];
await webkit?.close();
const each = async (run: (browser: Browser, engine: string) => Promise<void>) => {
  for (const [engine, launch] of engines) {
    const browser = await launch();
    try { await run(browser, engine); } finally { await browser.close(); }
  }
};
/** 有登入的樣子。 */
const signed = (me: string, tenant: string | null) => ({ cookies: [{ name: "iv_session", value: seal({ me, tenant, exp: Date.now() + 3600_000 }, AUTH_SECRET), domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const }], origins: [] });
/** 這個視窗的主控台錯誤、程式錯誤與安全規則的訊息。 */
const errors = (ctx: BrowserContext) => {
  const out: string[] = [];
  // 網站沒有放 favicon.ico，是瀏覽器自己去要的；其他的 404 都算
  ctx.on("console", (m) => { if (m.location().url !== `${base}/favicon.ico` && (m.type() === "error" || /Content Security Policy/i.test(m.text()))) out.push(`${m.text().slice(0, 300)} ${m.location().url}`); });
  ctx.on("weberror", (e) => out.push(String((e.error() as Error)?.message ?? e.error()).slice(0, 300)));
  return out;
};
/** 打開並等到沒有請求在跑。等不到時說出卡在哪裡：哪些請求沒結束、頁面載到哪、伺服器還回不回。 */
const quiet = async (page: Page, path: string) => {
  const open = new Map<Request, string>(), seen: string[] = [], from = Date.now(), at = () => `${Date.now() - from}ms`;
  const name = (r: Request) => `${r.method()} ${r.resourceType()} ${r.url().replace(base, "")}`;
  page.on("request", (r) => { open.set(r, at()); });
  page.on("response", (r) => { seen.push(`${at()} ${r.status()} ${name(r.request())}`); });
  for (const e of ["requestfinished", "requestfailed"] as const) page.on(e as "requestfinished", (r) => { open.delete(r); });
  try {
    return (await page.goto(base + path, { waitUntil: "networkidle" }))!;
  } catch (e) {
    const state = await Promise.race([page.evaluate(() => `${document.readyState} ${location.pathname}`).catch(String), new Promise((r) => setTimeout(r, 3000, "頁面沒有回應"))]);
    const alive = await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status, String);
    throw new Error(`${path} 等不到安靜：${(e as Error).message.split("\n")[0]}\n頁面：${state}；伺服器：${alive}\n沒結束：${[...open].map(([r, t]) => `${t} ${name(r)}`).join("\n") || "沒有"}\n回過：${seen.join("\n")}`);
  }
};
/** 自己的程式有跑、沒有東西被擋，eval 不行。 */
const healthy = async (page: Page, what: string) => {
  await page.waitForFunction(ALIVE, undefined, { timeout: 15_000 }).catch(() => assert.fail(`${what}：頁面自己的程式沒有跑起來`));
  assert.deepEqual(await page.evaluate(() => { const w = window as unknown as Seen; return [w.refused, w.hits]; }), [[], []], what);
  // 晚一點才跑：Playwright 直接執行的那一段不受 CSP 限制
  assert.equal(await page.evaluate(() => new Promise((done) => setTimeout(() => { try { done((0, eval)("1")); } catch { done("擋住"); } }))), "擋住", `${what}：eval 要擋住`);
  await page.evaluate(() => { (window as unknown as Seen).refused.length = 0; });
};
const nonces: string[] = [];
const get = async (path: string, init: RequestInit = {}, pay: string[] = []) => {
  const r = await fetch(base + path, { redirect: "manual", ...init }), csp = r.headers.get("content-security-policy"), body = await r.text(), nonce = nonceOf(csp)!;
  assert.deepEqual(wrong(csp, { pay }), [], `${init.method ?? "GET"} ${path}`);
  nonces.push(nonce);
  if (/text\/html/.test(r.headers.get("content-type") ?? "")) {
    assert.match(r.headers.get("cache-control") ?? "", /no-store/, `${path} 可能被存起來重用`);
    const tags = body.match(/<script\b[^>]*>/g) ?? [];
    assert.deepEqual(tags.filter((t) => !t.includes(`nonce="${nonce}"`)), [], `${path}：程式標籤沒有這一次的 nonce`);
    assert.doesNotMatch(body.replace(/<script\b[\s\S]*?<\/script>/g, ""), /<style\b|\sstyle="/, `${path}：有行內樣式`);
  }
  return r;
};
const token = "A".repeat(32);
const log = await site("live", async () => {
  // ---- 標頭：登入前、錯誤頁、404、應徵者頁、API、轉址、送出 ----
  const evil = "ZXZpbGV2aWxldmlsZXZpbGV2aWw=";
  for (const [path, status] of [["/login", 200], ["/login?error=x", 200], ["/signup", 200], ["/signup/code", 200], ["/", 307], ["/nope", 404], ["/%E0%A4%A", 404], [`/c/${token}`, 500], ["/api/google/start", 303], ["/api/desk/session", 405], ["/pay/sweep", 401]] as const)
    for (const headers of [{}, { "content-security-policy": `script-src 'nonce-${evil}'` }, { "next-router-prefetch": "1", rsc: "1" }] as Record<string, string>[]) {
      const r = await get(path, { headers });
      if (!headers.rsc && path !== "/pay/sweep" && path !== "/api/google/start") assert.equal(r.status, status, path);
    }
  for (const path of ["/login", "/nope", "/api/desk/session", "/pay/notify"]) await get(path, { method: "POST", body: "x=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.ok(!nonces.includes(evil), "瀏覽器自己帶來的 nonce 被拿去用");
  assert.equal(new Set(nonces).size, nonces.length, "nonce 重複");
  const c = (await get(`/c/${token}`)).headers;
  assert.deepEqual([c.get("referrer-policy"), c.get("x-robots-tag"), c.get("cache-control")], ["no-referrer", "noindex, nofollow", "no-store"]);
  ok("每一種回應都有規則，nonce 每次不同");
  await get("/pay", {}, [ECPAY.live]);
  assert.match((await get("/pay", {}, [ECPAY.live])).headers.get("content-security-policy")!, /form-action 'self' https:\/\/payment\.ecpay\.com\.tw(?:;|$)/);
  ok("付款照啟動時的 ECPAY_MODE 放行");
  const chunk = /\/_next\/static\/[^"]+\.js/.exec(await (await fetch(`${base}/login`)).text())![0], file = (await fetch(base + chunk)).headers.get("content-security-policy") ?? "";
  assert.ok(file && !/unsafe|nonce/.test(file), "程式與樣式檔也要有規則");
  ok("程式與樣式檔");

  // ---- 真瀏覽器 ----
  await each(async (browser, engine) => {
    // 有登入的樣子但沒有資料庫，所以每一頁都會是錯誤頁
    const me = signed("00000000-0000-4000-8000-000000000001", null);
    const views = [["/login", undefined], ["/signup", undefined], ["/nope", undefined], [`/c/${token}`, undefined], ["/", me], ["/closing", me]] as const;
    for (const [path, state] of views) {
      const ctx = await browser.newContext({ storageState: state }), page = await ctx.newPage(), bad = errors(ctx);
      await ctx.addInitScript(LISTEN);
      await page.goto(base + path);
      await healthy(page, `${engine} ${path}`);
      assert.deepEqual(bad.filter((x) => /Content Security Policy/i.test(x) && !/eval/i.test(x)), [], `${engine} ${path}`);
      if (path === "/closing") await page.getByRole("heading", { name: "暫時無法使用" }).waitFor();
      await ctx.close();
      assert.deepEqual((await attack(browser, base + path, { state })).hits, [], `${engine} ${path} 擋不住`);
    }
    assert.deepEqual([...(await attack(browser, `${base}/login`, { strip: true })).hits].sort(), [...ATTACKS].sort(), `${engine}：沒有規則時應該全部跑得起來，不然檢查不算數`);
    assert.deepEqual((await attack(browser, `${base}/login`, { right: true })).hits, ["正確的nonce"], engine);
    ok(`${engine}：頁面照常，塞進來的都不跑，eval 也不行`);

    // 最外層的錯誤頁（app/global-error.tsx）：第一次聽通知就丟錯，按「再試一次」要能恢復
    const ctx = await browser.newContext(), page = await ctx.newPage();
    await ctx.addInitScript(LISTEN);
    await ctx.addInitScript(`(() => { let first = true; window.__TAURI__ = { core: { invoke: async () => null }, event: { listen: async () => () => {} } };
      const was = window.__TAURI__.event.listen; window.__TAURI__.event.listen = (...a) => { if (first) { first = false; throw new Error("故意的"); } return was(...a); }; })()`);
    await page.goto(`${base}/login`);
    await page.getByRole("heading", { name: "暫時無法使用" }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as Seen).refused), [], `${engine} 最外層的錯誤頁`);
    await page.getByRole("button", { name: "再試一次" }).click();
    await page.getByRole("heading", { name: "面試官" }).waitFor();
    await ctx.close();
    ok(`${engine}：最外層的錯誤頁按得動`);
  });
});

// ---- 登入後、有資料的每一頁 ----
// 正式版不會自己開本機資料庫（core/db.ts 要有 DATABASE_URL），所以先替它開好放在 globalThis.ivDb：在記憶體裡，網站關掉就沒了。網址是假的，用不到。
const dir = mkdtempSync(join(tmpdir(), "iv-csp-")), socket = join(dir, "db.sock"), at = (f: string) => pathToFileURL(join(import.meta.dirname, "..", f)).href;
const open = `data:text/javascript,${encodeURIComponent(`import { localDb } from "${at("core/db.ts")}"; globalThis.ivDb = localDb(); await globalThis.ivDb;`)}`;
const FAKE = "postgres://nobody:nobody@127.0.0.1:1/none";
// 編的收款設定，付款頁才會有表單。這裡不按「前往付款」，所以不會問綠界
const shop = { ...ENV, ECPAY_MODE: "live", ECPAY_SELLER_NAME: "虛構收款有限公司", ECPAY_SELLER_TAX_ID: taxId(), CRON_SECRET: CRON };
let more = "";
try {
  more = await site("live", async () => {
    const t = { db: dbAt(socket) }, email = "csp@csp.test", { lead, pages } = await filled(t, email, true), state = signed(lead.me, lead.tenant);
    await crowd(t as Pages, email, 6);
    for (const path of ["/", "/members", "/pay"]) assert.ok(pages.includes(path));
    for (const path of pages) assert.equal((await get(path, { headers: { cookie: `iv_session=${state.cookies[0]!.value}` } }, path === "/pay" ? [ECPAY.live] : [])).status, 200, path);
    ok(`登入後的 ${pages.length} 頁：標頭與原始碼`);
    // 臨時：一條一條拿掉樣式，找出 WebKit 開評分頁為什麼會卡，查完就拿掉
    if (webkit) {
      const path = pages.find((x) => /^\/scores\/./.test(x))!;
      const html = await (await fetch(base + path, { headers: { cookie: `iv_session=${state.cookies[0]!.value}` } })).text(), files = [...new Set([...html.matchAll(/\/_next\/static\/[^"\\]+?\.css/g)].map((m) => m[0]))];
      const blocks = (css: string) => { const out: string[] = []; let deep = 0, from = 0; for (let i = 0; i < css.length; i++) { if (css[i] === "{") deep++; else if (css[i] === "}" && --deep === 0) { out.push(css.slice(from, i + 1).trim()); from = i + 1; } } return out; };
      const flat = (css: string): string[] => blocks(css).flatMap((x) => { const m = /^(@(?:media|supports|layer)[^{]*)\{([\s\S]*)\}$/.exec(x); return m ? flat(m[2]!).map((y) => `${m[1]}{${y}}`) : [x]; });
      // 每條前面記是哪個檔案的，放回原本那個檔案
      const all = (await Promise.all(files.map(async (f, i) => flat(await (await fetch(base + f)).text()).map((x) => `${i}|${x}`)))).flat(), began = Date.now();
      let tries = 0;
      const one = async (items: string[] | null, more: { js?: boolean; noScript?: boolean } = {}) => {
        tries++;
        const b = (await safari(""))!, ctx = await b.newContext({ storageState: state, javaScriptEnabled: more.js !== false }), page = await ctx.newPage();
        if (items) await ctx.route(/\.css/, (r) => { const n = files.indexOf(new URL(r.request().url()).pathname); return r.fulfill({ contentType: "text/css; charset=utf-8", body: items.filter((x) => x.startsWith(`${n}|`)).map((x) => x.slice(x.indexOf("|") + 1)).join("\n") }); });
        if (more.noScript) await ctx.route(/\.js/, (r) => r.abort());
        const ok = await page.goto(base + path, { waitUntil: "load", timeout: 5000 }).then(() => Promise.race([page.evaluate(() => 1).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(r, 2000, false))]), () => false);
        await Promise.race([b.close(), new Promise((r) => setTimeout(r, 2000))]);
        return !ok;
      };
      // 會卡的試一次就知道；沒卡的多試一次，免得看錯
      const once = async (items: string[]) => (await one(items)) || (await one(items));
      for (const [name, items, more] of [["照舊", null, {}], ["樣式由這裡給", all, {}], ["不跑 JS", null, { js: false }], ["擋掉 JS 檔", null, { noScript: true }], ["沒有樣式", [], {}]] as const) console.log(`  probe ${name}：${await one(items as string[] | null, more) ? "卡" : "沒卡"} ${await one(items as string[] | null, more) ? "卡" : "沒卡"}`);
      if (!(await once(all))) throw new Error("臨時：樣式由這裡給就不卡，縮不了");
      const small = async (items: string[], bad: (x: string[]) => Promise<boolean>) => {
        for (let n = 2; items.length > 1 && Date.now() - began < 720_000;) {
          const size = Math.ceil(items.length / n); let cut = false;
          for (let i = 0; i < items.length; i += size) { const rest = [...items.slice(0, i), ...items.slice(i + size)]; if (await bad(rest)) { items = rest; n = Math.max(n - 1, 2); cut = true; break; } }
          if (!cut) { if (size === 1) break; n = Math.min(n * 2, items.length); }
        }
        return items;
      };
      let rules = await small(all, (x) => once(x));
      console.log(`  probe 最少的樣式（試了 ${tries} 次）：\n${rules.map((x) => `  probe   ${x}`).join("\n")}`);
      for (let i = 0; i < rules.length; i++) {
        const m = /^([\s\S]*\{)([^{}]*)(\}+)$/.exec(rules[i]!); if (!m) continue;
        const say = (d: string[]) => m[1] + d.join(";") + m[3], d = await small(m[2]!.split(";").filter(Boolean), (x) => once(rules.map((r, j) => (j === i ? say(x) : r))));
        rules = rules.map((r, j) => (j === i ? say(d) : r));
      }
      console.log(`  probe 最少的宣告（試了 ${tries} 次）：\n${rules.map((x) => `  probe   ${x}`).join("\n")}`);
      throw new Error("臨時：查完了，停在這裡");
    }
    await each(async (browser, engine) => {
      const shown = new Set<string>();
      for (const path of pages) {
        const ctx = await browser.newContext({ storageState: state }), page = await ctx.newPage(), bad = errors(ctx);
        await ctx.addInitScript(LISTEN);
        const got = await quiet(page, path);
        assert.deepEqual([got.status(), new URL(page.url()).pathname], [200, new URL(base + path).pathname], `${path} 沒有真的打開`);
        // 先看錯誤再試 eval：被擋下來的 eval 自己也會印一行
        await page.waitForFunction(ALIVE, undefined, { timeout: 15_000 }).catch(() => {});
        assert.deepEqual(bad, [], `${engine} ${path} 主控台有錯誤`);
        await healthy(page, `${engine} ${path}`);
        for (const what of await told(page)) shown.add(what);
        await ctx.close();
        assert.deepEqual((await attack(browser, base + path, { state })).hits, [], `${engine} ${path} 擋不住`);
      }
      assert.deepEqual(TOLD.filter((x) => !shown.has(x)), [], `${engine}：這些資料沒有出現在任何一頁，等於沒檢查到`);
      ok(`${engine}：登入後的 ${pages.length} 頁有資料、沒有違規、沒有主控台錯誤，塞進來的都不跑`);

      // 按選單換頁；最後到付款頁，表單送得到綠界（由這裡接住；萬一沒接到，代理是壞的，也連不出去）
      const ctx = await browser.newContext({ storageState: state, viewport: { width: 1366, height: 800 }, proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1" } }), page = await ctx.newPage(), bad = errors(ctx);
      await ctx.addInitScript(LISTEN);
      await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => (r.request().url().startsWith(`${ECPAY.live}/`) ? r.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>fake</title><link rel=icon href=data:,><h1>fake payment page</h1>" }) : r.abort()));
      await page.goto(base);
      const menu = page.getByRole("navigation", { name: "主選單" }).getByRole("link");
      for (const name of ["應徵者", "面試", "評分", "職缺", "成員", "購買場次"]) {
        const link = menu.filter({ hasText: new RegExp(`^${name}$`) }), to = await link.getAttribute("href");
        await link.click();
        await page.waitForURL((u) => u.pathname === to);
        await page.waitForLoadState("networkidle");
        assert.deepEqual([await page.evaluate(() => (window as unknown as Seen).refused), bad], [[], []], `${engine} 換到「${name}」`);
      }
      await page.getByRole("button", { name: "前往付款" }).waitFor();
      await page.evaluate((action) => { const f = Object.assign(document.createElement("form"), { method: "post", action }); document.body.append(f); f.submit(); }, `${ECPAY.live}/Cashier/AioCheckOut/V5`);
      await page.getByRole("heading", { name: "fake payment page" }).waitFor();
      assert.deepEqual(bad, [], `${engine} 送到綠界`);
      await ctx.close();
      ok(`${engine}：按選單換頁，付款表單送得到綠界`);
    });
  }, { DATABASE_URL: FAKE, PAY_DATABASE_URL: FAKE, IV_PAGES_SOCKET: socket, ...shop }, [at("scripts/pages-db.ts"), open]);
} finally { rmSync(dir, { recursive: true, force: true }); }
assert.doesNotMatch(more, /⨯|\[pay\]/, "登入後的頁面在伺服器上有錯誤");
assert.deepEqual(nonces.filter((x) => (log + more).includes(x)), [], "nonce 寫進紀錄了");
ok("nonce 沒有寫進紀錄");
for (const mode of ["test", ""] as const) await site(mode, async () => {
  const forms = /form-action ([^;]+)/.exec((await get("/pay", {}, mode ? [ECPAY[mode]] : [])).headers.get("content-security-policy")!)![1];
  assert.equal(forms, mode ? `'self' ${ECPAY[mode]}` : "'self'");
});
ok("測試環境只放測試網址，沒設定就不放");
console.log(`VERIFY cases=${n}`);
