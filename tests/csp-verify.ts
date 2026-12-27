// 正式版的安全規則（CSP）。執行：node tests/csp-verify.ts（會真的建置一次）。全過才印 VERIFY 那一行，否則結束碼是 1。約定在 CONTRACT.md「網頁的安全規則」。
// 平常的頁面檢查跑的是開發模式，規則比較寬；'unsafe-eval'、行內樣式、快取、存起來的頁面只有這裡看得到。沒有資料庫，不連線、不寄信、不收錢。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { chromium } from "playwright";
import { ALIVE, attack, ATTACKS, ECPAY, LISTEN, nonceOf, wrong, type Page as Seen } from "./csp-kit.ts";
import { seal } from "../core/token.ts";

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

async function site(mode: "test" | "live" | "", run: () => Promise<void>) {
  const server = spawn("node", [next, "start", "-H", "127.0.0.1", "-p", String(port)], { env: { ...env, ECPAY_MODE: mode }, stdio: ["ignore", "pipe", "pipe"] });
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
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    // 有登入的樣子但沒有資料庫，所以每一頁都會是錯誤頁
    const me = { cookies: [{ name: "iv_session", value: seal({ me: "00000000-0000-4000-8000-000000000001", tenant: null, exp: Date.now() + 3600_000 }, AUTH_SECRET), domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const }], origins: [] };
    const views = [["/login", undefined], ["/signup", undefined], ["/nope", undefined], [`/c/${token}`, undefined], ["/", me], ["/closing", me]] as const;
    for (const [path, state] of views) {
      const ctx = await browser.newContext({ storageState: state }), page = await ctx.newPage(), blocked: string[] = [];
      page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) blocked.push(m.text()); });
      await ctx.addInitScript(LISTEN);
      await page.goto(base + path);
      await page.waitForFunction(ALIVE, undefined, { timeout: 15_000 }).catch(() => assert.fail(`${path}：頁面自己的程式沒有跑起來`));
      assert.deepEqual([await page.evaluate(() => (window as unknown as Seen).refused), blocked], [[], []], path);
      // 晚一點才跑：Playwright 直接執行的那一段不受 CSP 限制
      assert.equal(await page.evaluate(() => new Promise((done) => setTimeout(() => { try { done((0, eval)("1")); } catch { done("擋住"); } }))), "擋住", `${path}：eval 要擋住`);
      if (path === "/closing") await page.getByRole("heading", { name: "暫時無法使用" }).waitFor();
      await ctx.close();
      assert.deepEqual((await attack(browser, base + path, { state })).hits, [], `${path} 擋不住`);
    }
    assert.deepEqual([...(await attack(browser, `${base}/login`, { strip: true })).hits].sort(), [...ATTACKS].sort(), "沒有規則時應該全部跑得起來，不然檢查不算數");
    assert.deepEqual((await attack(browser, `${base}/login`, { right: true })).hits, ["正確的nonce"]);
    ok("頁面照常，塞進來的都不跑，eval 也不行");

    // 最外層的錯誤頁（app/global-error.tsx）：第一次聽通知就丟錯，按「再試一次」要能恢復
    const ctx = await browser.newContext(), page = await ctx.newPage();
    await ctx.addInitScript(LISTEN);
    await ctx.addInitScript(`(() => { let first = true; window.__TAURI__ = { core: { invoke: async () => null }, event: { listen: async () => () => {} } };
      const was = window.__TAURI__.event.listen; window.__TAURI__.event.listen = (...a) => { if (first) { first = false; throw new Error("故意的"); } return was(...a); }; })()`);
    await page.goto(`${base}/login`);
    await page.getByRole("heading", { name: "暫時無法使用" }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as Seen).refused), [], "最外層的錯誤頁");
    await page.getByRole("button", { name: "再試一次" }).click();
    await page.getByRole("heading", { name: "面試官" }).waitFor();
    await ctx.close();
    ok("最外層的錯誤頁按得動");
  } finally { await browser.close(); }
});
assert.deepEqual(nonces.filter((x) => log.includes(x)), [], "nonce 寫進紀錄了");
ok("nonce 沒有寫進紀錄");
for (const mode of ["test", ""] as const) await site(mode, async () => {
  const forms = /form-action ([^;]+)/.exec((await get("/pay", {}, mode ? [ECPAY[mode]] : [])).headers.get("content-security-policy")!)![1];
  assert.equal(forms, mode ? `'self' ${ECPAY[mode]}` : "'self'");
});
ok("測試環境只放測試網址，沒設定就不放");
console.log(`VERIFY cases=${n}`);
