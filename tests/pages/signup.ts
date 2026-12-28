// 公司註冊（真瀏覽器，不登入）：Chrome 與 WebKit（iPhone 的瀏覽器）各走一遍，截圖在 shots/signup-*。
// 本機沒有這一版 Playwright 的 WebKit 時，可以用環境變數 IV_WEBKIT_FROM 指到另一個裝了相符版本的專案資料夾（不下載）；
// 都開不了就印出略過，設了 IV_NEED_WEBKIT=1 則算沒通過。
//
// 畫面的約定（其他文案、排版不限）：
//   /signup：欄位 name 是 company、tax、email、name，都有標籤；送出的按鈕名稱含「驗證碼」
//   /signup/code：欄位 name="code"；按鈕「確認…」與名稱含「重寄」或「重新寄」的；有連結回 /signup 改資料
//     隱藏欄位 name="email" 放這個畫面上寫的 Email，和 cookie 的不同就回 signup_other，不算一次
//   送出中 form 有 aria-busy="true"（components/form.tsx 已經有）；錯誤是 role=alert，成功是 role=status；開通後的畫面有「已開通」「3 場」、Email 與連到 /api/google/start 的連結，沒有驗證碼欄位
//   /signup/dev（只有本機）：假信箱與開關，見 app/signup/dev/route.dev.ts
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium, webkit, type Browser, type BrowserContext, type Page } from "playwright";
import { watch, type Pages } from "../../scripts/pages-kit.ts";
import { codeIn, mailTo, taxId, wrong } from "../signup-kit.ts";
import { strict } from "../pages-strict.ts";

type Filled = { company: string; tax: string; email: string; name: string };
const filled = (more: Partial<Filled> = {}): Filled => ({ company: "虛構門市股份有限公司", tax: taxId(), email: mailTo(), name: "王測試", ...more });
const NAMES = ["company", "tax", "email", "name"] as const;

/** 回傳做完幾項。 */
export async function walk(t: Pages, browser: Browser, engine: "chrome" | "webkit"): Promise<number> {
  const dev = async (body: { reset?: true; mode?: "ok" | "fail" | "off" }) => {
    const r = await fetch(`${t.base}/signup/dev`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(r.status, 204, "app/signup/dev 沒有作用");
  };
  const mails = async (to: string) => ((await (await fetch(`${t.base}/signup/dev`)).json()) as { mails: { to: string; subject: string; text: string }[] }).mails.filter((m) => m.to === to);
  const codeFor = async (to: string) => codeIn((await mails(to)).at(-1)?.text ?? "");
  const companies = async (tax: string) => (await t.db("select t.name, (select coalesce(sum(amount), 0)::int from iv.quota_ledger l where l.tenant_id = t.id) as credits from iv.tenants t where tax_id = $1", [tax])).map((r) => ({ ...r }));
  const tries = async (email: string) => (await t.db("select tries from iv.signups where email = $1", [email]))[0]?.tries;

  const field = (p: Page, name: string) => p.locator(`input[name="${name}"]:not([type=hidden])`);
  const send = (p: Page) => p.getByRole("button", { name: /驗證碼/ });
  const sure = (p: Page) => p.getByRole("button", { name: /^確認/ });
  const again = (p: Page) => p.getByRole("button", { name: /重寄|重新寄/ });
  const alert = (p: Page, has: RegExp) => p.getByRole("alert").filter({ hasText: has }).first().waitFor();
  const google = (p: Page) => p.locator('a[href="/api/google/start"]');
  const typed = (p: Page) => Promise.all(NAMES.map((n) => field(p, n).inputValue()));
  const fill = async (p: Page, f: Filled) => { for (const n of NAMES) await field(p, n).fill(f[n]); };
  const opened = async (p: Page) => { await p.getByText("已開通").first().waitFor(); await google(p).waitFor(); };

  const open: BrowserContext[] = [], bodies: Promise<[string, string]>[] = [], urls: string[] = [], elsewhere: string[] = [];
  const secrets = new Set<string>();
  const phone = async () => {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 700 } });
    open.push(ctx);
    ctx.on("request", (r) => { urls.push(r.url()); if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== t.base) elsewhere.push(r.url()); });
    ctx.on("response", (r) => { if (new URL(r.url()).pathname.startsWith("/signup")) bodies.push(r.text().then((x) => [r.url(), x], () => [r.url(), ""])); });
    return ctx.newPage();
  };
  const go = async (p: Page, path = "/signup") => { await p.goto(t.base + path); await p.locator("h1").waitFor(); };
  /** 按下去，等到這一次的回應處理完；不然會看到上一次留下的句子，或因為還在送出中而按不到。 */
  const press = async (p: Page, button: (p: Page) => ReturnType<Page["getByRole"]>) => {
    const back = p.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.startsWith("/signup"));
    await button(p).click();
    await (await back).finished();
    await p.locator('form[aria-busy="true"]').waitFor({ state: "detached" });
  };
  /** 填表送出，停在輸入驗證碼那一頁。 */
  const apply = async (f: Filled, p?: Page) => {
    const page = p ?? (await phone());
    await go(page);
    await fill(page, f);
    await press(page, send);
    await page.waitForURL(`${t.base}/signup/code`);
    await field(page, "code").waitFor();
    return page;
  };
  /** 扣住這一頁送出去的表單，放行之前畫面停在送出中。 */
  const hold = async (p: Page) => {
    let release!: () => void, caught!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), sent = new Promise<void>((r) => { caught = r; });
    await p.route((u) => u.pathname.startsWith("/signup"), async (r) => { if (r.request().method() === "POST") { caught(); await gate; } await r.continue(); });
    return { sent, release };
  };
  /** 欄位有看得見或讀得到的標籤。 */
  const labelled = (p: Page, name: string) => field(p, name).evaluate((e) => ((e as HTMLInputElement).labels?.[0]?.innerText ?? e.getAttribute("aria-label") ?? "").trim().length > 1);

  let done = 0;
  const step = async (what: string, run: () => Promise<void>) => {
    await dev({ reset: true });
    try { await run(); } catch (e) {
      const seen = await Promise.all(open.flatMap((c) => c.pages()).map((p) => p.locator("body").innerText({ timeout: 2000 }).catch(() => "（讀不到）")));
      throw new Error(`[${engine}] ${what}：${(e as Error).message}\n當時的畫面：\n${seen.join("\n---\n")}`, { cause: e });
    }
    await Promise.all(open.splice(0).map((c) => c.close()));
    done += 1;
  };

  await step("填表前就說清楚；欄位有標籤、適合手機輸入", async () => {
    const p = await phone();
    await go(p);
    const text = await p.locator("main").innerText();
    for (const [what, need] of [["之後用這個 Email 以 Google 登入", /Google[\s\S]{0,30}登入/], ["不能用個人信箱", /個人信箱/], ["試用 3 場", /3 ?場/], ["同一統編一次", /(?:統編|統一編號)[^。\n]{0,15}一次/]] as const) assert.match(text, need, what);
    for (const n of NAMES) assert.ok(await labelled(p, n), `${n} 沒有標籤`);
    assert.equal(await field(p, "tax").getAttribute("inputmode"), "numeric");
    assert.equal(await field(p, "email").getAttribute("autocomplete"), "email");
    assert.ok(await field(p, "email").evaluate((e) => (e as HTMLInputElement).type === "email" || e.getAttribute("inputmode") === "email"));
    await t.look(p, `signup-form-${engine}`);
    await t.look(p, `signup-form-${engine}`, true);
  });

  await step("填錯：說得出哪裡錯，打的字都在；送出中改的字也不會被清掉", async () => {
    const p = await phone(), f = filled({ email: "boss@gmail.com" });
    await go(p);
    await fill(p, f);
    const held = await hold(p);
    await send(p).click();
    await held.sent;
    await field(p, "company").fill("送出中改的名字");
    held.release();
    await alert(p, /公司 Email|個人信箱/);
    assert.deepEqual(await typed(p), ["送出中改的名字", f.tax, f.email, f.name]);
    await field(p, "email").fill(mailTo());
    await field(p, "tax").fill("12345678");
    await press(p, send);
    await alert(p, /統(?:一編號|編)/);
    assert.equal(await field(p, "tax").inputValue(), "12345678");
    await t.look(p, `signup-form-error-${engine}`);
  });

  await step("連點送出只寄一封；轉到輸入驗證碼那頁，網址乾淨，cookie 只有伺服器讀得到", async () => {
    const f = filled(), p = await phone();
    await go(p);
    await fill(p, { ...f, email: ` ${f.email.toUpperCase()} ` });
    await send(p).dblclick();
    await p.waitForURL(`${t.base}/signup/code`);
    await field(p, "code").waitFor();
    assert.equal((await mails(f.email)).length, 1);
    const code = await codeFor(f.email);
    const jar = await p.context().cookies(`${t.base}/signup/code`), [c, ...more] = jar.filter((x) => x.name === "iv_signup");
    assert.ok(c && !more[0]);
    assert.deepEqual([c.httpOnly, c.path, ["Lax", "Strict"].includes(c.sameSite)], [true, "/signup", true]);
    assert.equal(await p.evaluate(() => document.cookie.includes("iv_signup")), false);
    assert.ok(!decodeURIComponent(c.value).includes(code) && !Buffer.from(c.value, "base64url").toString().includes(code));
    // 重新整理還在同一步，看得到寄到哪裡
    await p.reload();
    await p.getByText(f.email).first().waitFor();
    assert.ok(await labelled(p, "code"));
    assert.deepEqual([await field(p, "code").getAttribute("autocomplete"), await field(p, "code").getAttribute("inputmode")], ["one-time-code", "numeric"]);
    assert.match(await p.locator("main").innerText(), /10 ?分鐘/);
    assert.ok(await p.locator('main a[href="/signup"]').count(), "填錯 Email 時回得去");
    await t.look(p, `signup-code-${engine}`);
  });

  await step("輸入錯誤 → 重寄（途中打的字還在）→ 舊的不行、新的可以 → 連點確認也只開一家 → 用同一個 Email 登入", async () => {
    const f = filled(), p = await apply(f), first = await codeFor(f.email);
    await field(p, "code").fill(wrong(first));
    await press(p, sure);
    await alert(p, /不正確/);
    assert.deepEqual(await companies(f.tax), []);
    const held = await hold(p);
    await again(p).click();
    await held.sent;
    await field(p, "code").fill("12");
    held.release();
    await p.getByRole("status").filter({ hasText: /寄/ }).first().waitFor();
    assert.equal(await field(p, "code").inputValue(), "12", "重寄時打的字被清掉");
    assert.equal((await mails(f.email)).length, 2);
    const code = await codeFor(f.email);
    if (code !== first) {
      await field(p, "code").fill(first);
      await press(p, sure);
      await alert(p, /不正確/);
      assert.deepEqual(await companies(f.tax), []);
    }
    await field(p, "code").fill(code);
    await sure(p).dblclick();
    await opened(p);
    const text = await p.locator("main").innerText();
    assert.ok(/3 ?場/.test(text) && text.includes(f.email), text);
    assert.equal(await field(p, "code").count(), 0);
    assert.deepEqual(await companies(f.tax), [{ name: f.company, credits: 3 }]);
    await t.look(p, `signup-done-${engine}`);
    // 重新整理、上一頁再回來：還是已開通，不會多開
    await p.reload();
    await opened(p);
    await p.goBack();
    await field(p, "company").waitFor();
    await p.goto(`${t.base}/signup/code`);
    await opened(p);
    assert.deepEqual(await companies(f.tax), [{ name: f.company, credits: 3 }]);
    const boss = await t.as(f.email);
    assert.equal(await boss.locator(".brand").innerText(), f.company);
    await boss.context().close();
  });

  await step("另一個分頁已經開通：舊分頁再按，帶他去登入，不會多開也不會卡在重寄", async () => {
    const f = filled(), p = await apply(f), code = await codeFor(f.email);
    const old = await p.context().newPage(), older = await p.context().newPage();
    for (const x of [old, older]) { await go(x, "/signup/code"); await field(x, "code").fill(code); }
    await field(p, "code").fill(code);
    await press(p, sure);
    await opened(p);
    await press(old, sure);
    await opened(old);
    await press(older, again);
    await opened(older);
    assert.equal((await mails(f.email)).length, 1, "已經開通就不用再寄");
    assert.deepEqual(await companies(f.tax), [{ name: f.company, credits: 3 }]);
  });

  await step("兩個分頁申請不同的 Email：舊分頁送出時說清楚，不用掉次數；重新整理就能繼續", async () => {
    const a = filled(), b = filled(), p = await apply(a), code = await codeFor(a.email);
    await apply(b, await p.context().newPage());
    await field(p, "code").fill(code);
    await press(p, sure);
    await alert(p, /重新整理/);
    assert.deepEqual([await tries(a.email), await tries(b.email)], [0, 0]);
    await press(p, again);
    await alert(p, /重新整理/);
    assert.equal((await mails(b.email)).length, 1, "不能替畫面上沒寫的那個 Email 重寄");
    await p.reload();
    await p.getByText(b.email).first().waitFor();
    await field(p, "code").fill(await codeFor(b.email));
    await press(p, sure);
    await opened(p);
    assert.deepEqual([(await companies(a.tax)).length, (await companies(b.tax)).length], [0, 1]);
  });

  await step("上一頁改 Email 再送：寄到新的那個，能開通", async () => {
    const f = filled(), p = await apply(f), next = mailTo();
    await p.locator('main a[href="/signup"]').first().click();
    await p.waitForURL(`${t.base}/signup`);
    await field(p, "company").waitFor();
    await fill(p, { ...f, email: next });
    await press(p, send);
    await p.waitForURL(`${t.base}/signup/code`);
    await p.getByText(next).first().waitFor();
    await field(p, "code").fill(await codeFor(next));
    await press(p, sure);
    await opened(p);
    assert.equal((await companies(f.tax)).length, 1);
  });

  await step("驗證碼過期、錯 5 次：說原因，重寄之後就能開通", async () => {
    for (const how of ["過期", "錯 5 次"]) {
      const f = filled(), p = await apply(f), code = await codeFor(f.email);
      if (how === "過期") await t.db("update iv.signups set created_at = created_at - interval '11 minutes' where email = $1", [f.email]);
      else await t.db("update iv.signups set tries = 5 where email = $1", [f.email]);
      await field(p, "code").fill(code);
      await press(p, sure);
      await alert(p, /失效|過期/);
      if (how === "錯 5 次") await t.look(p, `signup-code-error-${engine}`);
      await press(p, again);
      await p.getByRole("status").filter({ hasText: /寄/ }).first().waitFor();
      await field(p, "code").fill(await codeFor(f.email));
      await press(p, sure);
      await opened(p);
    }
  });

  await step("統編已被註冊：驗證後才說，指向管理員與登入", async () => {
    const f = filled(), p = await apply(f);
    await field(p, "code").fill(await codeFor(f.email));
    await press(p, sure);
    await opened(p);
    const g = filled({ tax: f.tax }), q = await apply(g);
    assert.equal(await q.getByText("已經註冊").count(), 0);
    await field(q, "code").fill(await codeFor(g.email));
    await press(q, sure);
    await alert(q, /管理員/);
    assert.ok(await q.locator('main a[href="/login"], main a[href="/api/google/start"], main a[href="/signup"]').count());
    assert.deepEqual(await companies(f.tax), [{ name: f.company, credits: 3 }]);
    await t.look(q, `signup-taken-${engine}`);
  });

  await step("cookie 不見：說找不到申請、怎麼重來，沒有卡住的欄位", async () => {
    const f = filled(), p = await apply(f), code = await codeFor(f.email);
    await p.context().clearCookies();
    await field(p, "code").fill(code);
    await press(p, sure);
    await p.locator("main").getByText(/重新(?:填|申請|開始)|再填一次/).first().waitFor();
    assert.deepEqual(await companies(f.tax), []);
    await go(p, "/signup/code");
    await p.locator("main").getByText(/重新(?:填|申請|開始)|再填一次/).first().waitFor();
    assert.equal(await field(p, "code").count(), 0);
    await t.look(p, `signup-lost-${engine}`);
    await p.locator('main a[href="/signup"]').first().click();
    await field(p, "company").waitFor();
  });

  await step("信寄不出去：直接說沒寄出，重新整理也還在；恢復後重寄就能開通", async () => {
    const f = filled(), p = await phone();
    await dev({ mode: "fail" });
    await apply(f, p);
    await alert(p, /沒有?寄出|寄不出|沒寄成/);
    await p.reload();
    await alert(p, /沒有?寄出|寄不出|沒寄成/);
    await t.look(p, `signup-unsent-${engine}`);
    await press(p, again);
    await alert(p, /沒有?寄出|寄不出|沒寄成/);
    assert.equal(await p.getByRole("status").filter({ hasText: /寄/ }).count(), 0, "沒寄出卻說寄了");
    assert.equal((await mails(f.email)).length, 0);
    await dev({ mode: "ok" });
    await press(p, again);
    await p.getByRole("status").filter({ hasText: /寄/ }).first().waitFor();
    assert.equal(await p.getByRole("alert").filter({ hasText: /沒有?寄出|寄不出|沒寄成/ }).count(), 0, "寄成功了，舊的錯誤還在");
    await field(p, "code").fill(await codeFor(f.email));
    await press(p, sure);
    await opened(p);
  });

  await step("還沒選寄信服務：說還沒開放、不能送出；先打開的頁面送出也一樣，字還在", async () => {
    const f = filled(), p = await phone(), before = await t.db("select count(*)::int as n from iv.signups");
    await go(p);
    await fill(p, f);
    await dev({ mode: "off" });
    await press(p, send);
    await alert(p, /還沒(?:有)?開放/);
    assert.deepEqual(await typed(p), NAMES.map((n) => f[n]));
    const q = await phone();
    await go(q);
    await q.locator("main").getByText(/還沒(?:有)?開放/).first().waitFor();
    assert.equal(await q.locator("main button:enabled").count(), 0);
    assert.equal(await q.locator("main input:not([type=hidden]):enabled").count(), 0);
    assert.deepEqual(await t.db("select count(*)::int as n from iv.signups"), before);
    await t.look(q, `signup-off-${engine}`);
  });

  await step("同一個來源一小時第 11 次申請被擋；每次換一個自填的 IP 標頭也沒用", async () => {
    const p = await phone(), f = filled({ tax: "12345678" });
    await go(p);
    await fill(p, f);
    for (let i = 1; i <= 11; i++) {
      await p.context().setExtraHTTPHeaders({ "x-forwarded-for": `198.51.100.${i}`, "x-real-ip": `198.51.100.${i}`, "x-vercel-forwarded-for": `198.51.100.${i}` });
      await press(p, send);
      await alert(p, i < 11 ? /統(?:一編號|編)/ : /小時|稍後/);
    }
    assert.deepEqual(await typed(p), NAMES.map((n) => f[n]));
  });

  await step("最長的公司名稱、姓名與 Email：每一頁都放得下", async () => {
    const f = filled({ company: "虛構".repeat(40), name: "長".repeat(60), email: mailTo(`very.long.mailbox.name.${"x".repeat(38)}`) });
    const p = await phone();
    await go(p);
    await fill(p, { ...f, tax: "12345678" });
    await press(p, send);
    await alert(p, /統(?:一編號|編)/);
    await t.look(p, `signup-long-form-${engine}`);
    await field(p, "tax").fill(f.tax);
    await press(p, send);
    await p.waitForURL(`${t.base}/signup/code`);
    await field(p, "code").waitFor();
    await t.look(p, `signup-long-code-${engine}`);
    await field(p, "code").fill(await codeFor(f.email));
    await press(p, sure);
    await opened(p);
    await t.look(p, `signup-long-done-${engine}`);
  });

  // 每個 mails() 看過的驗證碼，都不能出現在註冊頁的任何回應或網址
  await step("驗證碼不在任何回應或網址裡；沒有連到別的網站", async () => {
    const f = filled(), p = await apply(f), one = await codeFor(f.email);
    secrets.add(one);
    await press(p, again);
    await p.getByRole("status").filter({ hasText: /寄/ }).first().waitFor();
    const two = await codeFor(f.email);
    secrets.add(two);
    await p.reload();
    await field(p, "code").fill(two);
    await press(p, sure);
    await opened(p);
    const all = await Promise.all(bodies);
    assert.ok(all.filter(([, x]) => x).length > 5);
    for (const code of secrets) {
      const found = new RegExp(`(?<![\\d.])${code}(?![\\d.])`);
      for (const [url, body] of all) assert.ok(!found.test(body), `${url} 的回應裡有驗證碼`);
    }
    for (const url of urls) assert.ok(new URL(url).origin !== t.base || !/^\/signup/.test(new URL(url).pathname) || !/(?:token|email|code|company)=|@|%40/i.test(url), url);
    assert.deepEqual(elsewhere, []);
  });

  if (engine === "webkit") return done; // WebKit 預設不會用 Tab 走到按鈕；斷線要另外開瀏覽器

  await step("只用鍵盤走完", async () => {
    const f = filled(), p = await phone();
    await go(p);
    const tabTo = async (what: string, there: () => Promise<boolean>) => {
      for (let i = 0; i < 30; i++) { if (await there()) return; await p.keyboard.press("Tab"); }
      assert.fail(`鍵盤到不了${what}`);
    };
    const on = (n: string) => () => p.evaluate((n) => (document.activeElement as HTMLInputElement | null)?.name === n && (document.activeElement as HTMLInputElement).type !== "hidden", n);
    for (const n of NAMES) { await tabTo(n, on(n)); await p.keyboard.type(f[n]); }
    await p.keyboard.press("Enter");
    await p.waitForURL(`${t.base}/signup/code`);
    await field(p, "code").waitFor();
    await tabTo("驗證碼", on("code"));
    await p.keyboard.type(await codeFor(f.email));
    await p.keyboard.press("Enter");
    await opened(p);
    await tabTo("Google 登入", () => p.evaluate(() => document.activeElement?.getAttribute("href") === "/api/google/start"));
  });

  await step("斷線時送出：說沒有完成，字還在，恢復後再按就好", async () => {
    // 斷線一定會有瀏覽器錯誤，所以用另外開的瀏覽器，不混進共用的錯誤紀錄
    const other = await chromium.launch({ channel: "chrome" });
    try {
      const f = filled(), p = await (await other.newContext({ viewport: { width: 375, height: 700 } })).newPage();
      await go(p);
      await fill(p, f);
      await p.context().setOffline(true);
      await send(p).click();
      await alert(p, /\S/);
      assert.deepEqual(await typed(p), NAMES.map((n) => f[n]));
      await p.context().setOffline(false);
      await send(p).click();
      await p.waitForURL(`${t.base}/signup/code`);
      await field(p, "code").fill(await codeFor(f.email));
      await p.context().setOffline(true);
      await sure(p).click();
      await alert(p, /\S/);
      assert.match(await field(p, "code").inputValue(), /^\d{6}$/);
      await p.context().setOffline(false);
      await sure(p).click();
      await opened(p);
      assert.equal((await companies(f.tax)).length, 1);
    } finally {
      await other.close();
    }
  });
  return done;
}

/** what：沒有 WebKit 時，要說什麼沒有在上面測過。 */
export async function safari(what = "註冊頁"): Promise<Browser | null> {
  const from = process.env.IV_WEBKIT_FROM;
  try {
    return await webkit.launch();
  } catch (e) {
    if (from) return await (createRequire(`${resolve(from)}/`)("playwright") as typeof import("playwright")).webkit.launch();
    if (process.env.IV_NEED_WEBKIT === "1") throw e;
    console.log(`略過 WebKit（iPhone 的瀏覽器），${what}沒有在上面測過：${(e as Error).message.split("\n")[0]}`);
    return null;
  }
}

/** 做完幾項；給 tests/signup-verify.ts。 */
export async function both(t: Pages): Promise<number> {
  let n = await walk(t, t.browser, "chrome");
  const other = await safari();
  if (!other) return n;
  const problems: string[] = [];
  watch(other, problems);
  try {
    n += await walk(t, other, "webkit");
  } finally {
    await other.close();
  }
  assert.deepEqual(problems, []);
  return n;
}
async function signup(t: Pages) { await both(t); }
export default strict(signup);
