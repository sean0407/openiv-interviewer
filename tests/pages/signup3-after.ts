// 公司註冊審查後補的畫面檢查，Chrome 與 WebKit 各走一遍。全部用另外開的瀏覽器：斷線一定會有瀏覽器錯誤，不混進共用的錯誤紀錄；
// 不該有錯誤的項目另外核對。每一項都跑完才一起報告，看得到全部沒過的。畫面的約定與 WebKit 怎麼開見 signup.ts。
import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";
import { watch, type Pages } from "../../scripts/pages-kit.ts";
import { unpack } from "../../core/signup.ts";
import { codeIn, mailTo, taxId } from "../signup-kit.ts";
import { safari } from "./signup.ts";
import { strict } from "../pages-strict.ts";

const NAMES = ["company", "tax", "email", "name"] as const;

/** 回傳做完幾項。 */
async function walk(t: Pages, browser: Browser, engine: "chrome" | "webkit"): Promise<number> {
  const dev = async (body: { reset?: true; mode?: "ok" | "fail" }) => assert.equal((await fetch(`${t.base}/signup/dev`, { method: "POST", body: JSON.stringify(body) })).status, 204);
  const mails = async (to: string) => ((await (await fetch(`${t.base}/signup/dev`)).json()) as { mails: { to: string; text: string }[] }).mails.filter((m) => m.to === to);
  const codeFor = async (to: string) => codeIn((await mails(to)).at(-1)?.text ?? "");
  const field = (p: Page, name: string) => p.locator(`input[name="${name}"]:not([type=hidden])`);
  const button = (p: Page, name: RegExp) => p.getByRole("button", { name });
  const sure = (p: Page) => button(p, /^確認/);
  const alert = (p: Page, has: RegExp) => p.getByRole("alert").filter({ hasText: has }).first().waitFor();
  const toLogin = (p: Page) => p.locator('main a.button[href="/login"]');
  const cookie = async (p: Page) => (await p.context().cookies(`${t.base}/signup`)).find((c) => c.name === "iv_signup")?.value;
  const values = (p: Page) => Promise.all(NAMES.map((n) => field(p, n).inputValue()));
  const blank = async (p: Page) => assert.deepEqual(await values(p), ["", "", "", ""]);
  const ready = (p: Page) => p.locator('form[aria-busy="true"]').waitFor({ state: "detached" });
  const posts = (p: Page, run: (r: Route) => Promise<void>) => p.route((u) => u.pathname.startsWith("/signup"), (r) => (r.request().method() === "POST" ? run(r) : r.continue()));
  /** 由這裡代送到網站，瀏覽器不會自動收下回覆裡的 cookie。 */
  const relay = async (r: Route, jar: string) => {
    const { host: _h, connection: _c, "content-length": _l, ...headers } = await r.request().allHeaders();
    return fetch(r.request().url(), { method: "POST", headers: { ...headers, cookie: `iv_signup=${jar}` }, body: new Uint8Array(r.request().postDataBuffer()!), redirect: "manual" });
  };
  /** 扣住送出去的表單，go() 才放行。 */
  const hold = async (p: Page, send: (r: Route) => Promise<void> = (r) => r.continue()) => {
    let go!: () => void, caught!: () => void;
    const gate = new Promise<void>((r) => { go = r; }), sent = new Promise<void>((r) => { caught = r; });
    await posts(p, async (r) => { caught(); await gate; await send(r); });
    return { go, sent };
  };
  const open: BrowserContext[] = [];
  const apply = async () => {
    const f = { company: "虛構門市股份有限公司", tax: taxId(), email: mailTo(), name: "王測試" };
    const ctx = await browser.newContext({ viewport: { width: 375, height: 700 } });
    ctx.setDefaultTimeout(12_000);
    open.push(ctx);
    const p = await ctx.newPage();
    await p.goto(`${t.base}/signup`);
    for (const n of NAMES) await field(p, n).fill(f[n]);
    await button(p, /驗證碼/).click();
    await p.waitForURL(`${t.base}/signup/code`);
    await field(p, "code").waitFor();
    return { f, p };
  };
  /** 每一家送了幾場；沒開是空的。 */
  const companies = async (tax: string) => (await t.db("select (select coalesce(sum(amount), 0)::int from iv.quota_ledger l where l.tenant_id = t.id) as credits from iv.tenants t where tax_id = $1", [tax])).map((r) => r.credits as number);
  const tab = async (p: Page, path: string) => {
    const x = await p.context().newPage();
    await x.goto(t.base + path);
    await x.locator("h1").waitFor();
    return x;
  };
  const opened = (p: Page) => p.getByText("已開通").first().waitFor();
  const clear = async (p: Page) => {
    await button(p, /清除/).click();
    await p.waitForURL(`${t.base}/signup`);
    await button(p, /清除/).waitFor({ state: "detached" });
    await field(p, "company").waitFor();
    assert.equal(await cookie(p), undefined, "cookie 還在");
  };

  const errors: string[] = [], failed: string[] = [];
  watch(browser, errors);
  let done = 0;
  /** cut：這一項故意斷線，瀏覽器一定會有錯誤。 */
  const step = async (what: string, run: () => Promise<void>, cut = false) => {
    await dev({ reset: true });
    errors.length = 0;
    try {
      await run();
      if (!cut) assert.deepEqual(errors, [], "瀏覽器有錯誤");
      done += 1;
    } catch (e) {
      failed.push(`[${engine}] ${what}：${(e as Error).message.split("\n").slice(0, 12).join("\n    ")}`);
    }
    await Promise.all(open.splice(0).map((c) => c.close()));
  };

  await step("還沒按確認就看得到：之前按過、關掉又回來的人可以先試著登入", async () => {
    const { p } = await apply();
    const hint = p.locator("main p").filter({ hasText: /之前按過確認卻沒看到結果？公司可能已經開好了，請先試著登入。/ });
    await hint.waitFor();
    assert.equal(await hint.locator("a").getAttribute("href"), "/login");
  });

  await step("開通了但回覆沒送到瀏覽器：說可能已經開好、給登入；再按、重寄也一樣，不會多開", async () => {
    const { f, p } = await apply(), jar = (await cookie(p))!;
    await posts(p, async (r) => { await (await relay(r, jar)).text(); await r.abort(); });
    await field(p, "code").fill(await codeFor(f.email));
    await sure(p).click();
    await alert(p, /公司|連線/);
    assert.deepEqual(await companies(f.tax), [3], "前提：公司真的開好了");
    await alert(p, /可能已經開好/);
    await toLogin(p).waitFor();
    assert.equal(await p.getByText("還沒有儲存").count(), 0);
    await t.look(p, `signup-after-lost-${engine}`);
    await p.unrouteAll();
    await sure(p).click();
    await alert(p, /失效[\s\S]*可能已經開好/);
    await toLogin(p).waitFor();
    await t.look(p, `signup-after-again-${engine}`);
    await button(p, /重寄/).click();
    await p.getByRole("status").filter({ hasText: /寄/ }).waitFor();
    await field(p, "code").fill(await codeFor(f.email));
    await sure(p).click();
    await alert(p, /剛剛開通的，直接登入/);
    await toLogin(p).waitFor();
    await t.look(p, `signup-after-taken-${engine}`);
    assert.deepEqual(await companies(f.tax), [3]);
  }, true);

  await step("核對或開通那一步在網站上就失敗：不說可能已經開好，也不叫人去登入；恢復後再按就能開通", async () => {
    const { f, p } = await apply();
    await field(p, "code").fill(await codeFor(f.email));
    for (const [name, args] of [["signup_check", "text, text"], ["signup_open", "text, text"]] as const) {
      await t.db(`alter function iv.${name}(${args}) rename to ${name}_away`);
      try {
        await sure(p).click();
        await alert(p, /暫時無法使用/);
        await ready(p);
        assert.equal(await p.getByRole("alert").filter({ hasText: /可能已經開好/ }).count(), 0, name);
        assert.equal(await toLogin(p).count(), 0, name);
      } finally {
        await t.db(`alter function iv.${name}_away(${args}) rename to ${name}`);
      }
      assert.deepEqual(await companies(f.tax), []);
      // 換一句話，下一輪才不會看到上一輪留下的
      await button(p, /重寄/).click();
      await p.getByRole("status").filter({ hasText: /寄/ }).waitFor();
      await field(p, "code").fill(await codeFor(f.email));
    }
    await sure(p).click();
    await opened(p);
    assert.deepEqual(await companies(f.tax), [3]);
  });

  await step("輸入錯誤：不叫人去登入", async () => {
    const { f, p } = await apply();
    await field(p, "code").fill(String((Number(await codeFor(f.email)) + 1) % 1_000_000).padStart(6, "0"));
    await sure(p).click();
    await alert(p, /不正確/);
    assert.equal(await toLogin(p).count(), 0);
  });

  await step("兩個分頁的確認真的同時送到：只開一家、只送一次，兩邊都知道下一步", async () => {
    const { f, p } = await apply(), other = await tab(p, "/signup/code"), code = await codeFor(f.email), both = [p, other];
    const held = await Promise.all(both.map((x) => hold(x)));
    for (const x of both) await field(x, "code").fill(code);
    for (const x of both) await sure(x).click();
    await Promise.all(held.map((h) => h.sent));
    for (const h of held) h.go();
    const ends = await Promise.all(both.map(async (x) => {
      const end = x.getByText("已開通").or(x.getByRole("alert").filter({ hasText: /可能已經開好/ })).first();
      await end.waitFor();
      return (await x.getByText("已開通").count()) ? "open" : "unsure";
    }));
    assert.ok(ends.includes("open"), ends.join());
    for (const [i, x] of both.entries()) if (ends[i] === "unsure") await toLogin(x).waitFor();
    assert.deepEqual(await companies(f.tax), [3]);
  });

  await step("慢的分頁在另一個開通之後才送到：說可能已經開好；開通後 cookie 只剩 Email，也清得掉", async () => {
    const { f, p } = await apply(), jar = (await cookie(p))!, slow = await tab(p, "/signup/code"), code = await codeFor(f.email);
    // 帶著開通前的 cookie 送
    const held = await hold(slow, async (r) => {
      const back = await relay(r, jar);
      await r.fulfill({ status: back.status, headers: Object.fromEntries([...back.headers].filter(([k]) => !/^(?:content-encoding|content-length|transfer-encoding|set-cookie)$/.test(k))), body: Buffer.from(await back.arrayBuffer()) });
    });
    for (const x of [slow, p]) await field(x, "code").fill(code);
    await sure(slow).click();
    await held.sent;
    await sure(p).click();
    await opened(p);
    held.go();
    await alert(slow, /可能已經開好/);
    await toLogin(slow).waitFor();
    assert.deepEqual(await companies(f.tax), [3]);
    assert.deepEqual(unpack(await cookie(p)), { done: f.email });
    await t.look(p, `signup-after-done-${engine}`);
    await clear(p);
    await p.goto(`${t.base}/signup/code`);
    assert.equal(await p.getByText(f.email).count(), 0);
  });

  await step("信沒寄出又輸錯碼：兩件事都看得到；重寄時斷線不說「還沒有儲存」", async () => {
    await dev({ mode: "fail" });
    const { p } = await apply();
    await alert(p, /沒有寄出/);
    await field(p, "code").fill("12345");
    await sure(p).click();
    await alert(p, /不正確/);
    await alert(p, /沒有寄出/);
    await t.look(p, `signup-after-unsent-${engine}`);
    await button(p, /重寄/).click();
    await p.getByRole("alert").filter({ hasText: /不正確/ }).waitFor({ state: "detached" });
    await ready(p);
    assert.equal(await p.getByRole("alert").filter({ hasText: /沒有寄出/ }).count(), 1, "同一句不用說兩次");
    await p.context().setOffline(true);
    await button(p, /重寄/).click();
    await alert(p, /連線中斷[\s\S]*重寄/);
    assert.equal(await p.getByText("還沒有儲存").count(), 0);
  }, true);

  await step("共用電腦：輸入碼那頁與帶回資料的表單都清得掉，重新整理也不會回來", async () => {
    const { f, p } = await apply();
    await clear(p);
    await blank(p);
    const { f: g, p: q } = await apply();
    await q.locator('main a[href="/signup"]').click();
    await q.waitForURL(`${t.base}/signup`);
    await field(q, "company").waitFor();
    assert.deepEqual(await values(q), NAMES.map((n) => g[n]));
    await t.look(q, `signup-after-back-${engine}`);
    await clear(q);
    await blank(q);
    await q.reload();
    await blank(q);
    assert.deepEqual([...(await companies(f.tax)), ...(await companies(g.tax))], []);
  });

  await step("清除後按上一頁：看不到剛才填的；從那裡再送出也不會出錯或開公司", async () => {
    const { f, p } = await apply();
    await clear(p);
    await p.goBack();
    await p.locator("h1").waitFor();
    // 瀏覽器或 Next 可能拿出記住的舊畫面，等它重畫完再看
    await p.waitForTimeout(800);
    const shown = `${await p.locator("body").innerText()} ${(await p.locator("input").evaluateAll((all) => all.map((e) => (e as HTMLInputElement).value))).join(" ")}`;
    for (const n of NAMES) assert.ok(!shown.includes(f[n]), `上一頁還看得到${n}：${new URL(p.url()).pathname}`);
    if (await field(p, "code").count()) {
      await field(p, "code").fill(await codeFor(f.email));
      await sure(p).click();
      await p.getByRole("heading", { name: /重新申請/ }).waitFor();
    }
    assert.deepEqual(await companies(f.tax), []);
  });

  await step("清除後舊分頁再送出：確認與重寄都請他重新申請，不開公司、不寄信；開通後才清除的也不會多開", async () => {
    const { f, p } = await apply(), code = await codeFor(f.email), olds = [await tab(p, "/signup/code"), await tab(p, "/signup/code")] as const;
    for (const x of olds) await field(x, "code").fill(code);
    await clear(p);
    await sure(olds[0]).click();
    await button(olds[1], /重寄/).click();
    for (const x of olds) {
      await x.getByRole("heading", { name: /重新申請/ }).waitFor();
      assert.equal(await field(x, "code").count(), 0);
      await x.locator('main a[href="/signup"]').waitFor();
    }
    assert.deepEqual([await companies(f.tax), (await mails(f.email)).length, await cookie(p)], [[], 1, undefined]);

    const { f: g, p: q } = await apply(), late = await tab(q, "/signup/code"), again = await codeFor(g.email);
    for (const x of [q, late]) await field(x, "code").fill(again);
    await sure(q).click();
    await opened(q);
    await clear(q);
    await sure(late).click();
    await late.getByRole("heading", { name: /重新申請/ }).waitFor();
    await late.locator('main a[href="/login"]').first().waitFor();
    assert.deepEqual([await companies(g.tax), (await mails(g.email)).length], [[3], 1]);
  });

  if (failed.length) assert.fail(`${failed.length} 項沒過：\n${failed.join("\n")}`);
  return done;
}

/** 做完幾項；給 tests/signup-verify.ts。 */
export async function bothAfter(t: Pages): Promise<number> {
  const failed: string[] = [];
  let n = 0;
  for (const [engine, launch] of [["chrome", () => chromium.launch({ channel: "chrome" })], ["webkit", safari]] as const) {
    const browser = await launch();
    if (!browser) continue;
    try { n += await walk(t, browser, engine); } catch (e) { failed.push((e as Error).message); } finally { await browser.close(); }
  }
  if (failed.length) assert.fail(failed.join("\n"));
  return n;
}
async function after(t: Pages) { await bothAfter(t); }
export default strict(after);
