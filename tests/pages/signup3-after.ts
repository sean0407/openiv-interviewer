// 公司註冊審查後補的畫面檢查。斷線會有瀏覽器錯誤，所以全部用另外開的瀏覽器，不混進共用的錯誤紀錄。畫面的約定見 signup.ts。
import assert from "node:assert/strict";
import { chromium, type Page, type Route } from "playwright";
import type { Pages } from "../../scripts/pages-kit.ts";
import { unpack } from "../../core/signup.ts";
import { codeIn, mailTo, taxId } from "../signup-kit.ts";

const NAMES = ["company", "tax", "email", "name"] as const;

export default async function after(t: Pages) {
  const dev = async (body: { reset?: true; mode?: "ok" | "fail" }) => assert.equal((await fetch(`${t.base}/signup/dev`, { method: "POST", body: JSON.stringify(body) })).status, 204);
  const codeFor = async (to: string) => codeIn(((await (await fetch(`${t.base}/signup/dev`)).json()) as { mails: { to: string; text: string }[] }).mails.filter((m) => m.to === to).at(-1)?.text ?? "");
  const field = (p: Page, name: string) => p.locator(`input[name="${name}"]:not([type=hidden])`);
  const button = (p: Page, name: RegExp) => p.getByRole("button", { name });
  const alert = (p: Page, has: RegExp) => p.getByRole("alert").filter({ hasText: has }).first().waitFor();
  const login = (p: Page) => p.locator('main a.button[href="/login"]').waitFor();
  const cookie = async (p: Page) => (await p.context().cookies(`${t.base}/signup`)).find((c) => c.name === "iv_signup")?.value;
  const blank = async (p: Page) => { for (const n of NAMES) assert.equal(await field(p, n).inputValue(), "", n); };
  const ready = (p: Page) => p.locator('form[aria-busy="true"]').waitFor({ state: "detached" });
  const posts = (p: Page, run: (r: Route) => Promise<void>) => p.route((u) => u.pathname.startsWith("/signup"), (r) => (r.request().method() === "POST" ? run(r) : r.continue()));
  /** 由這裡代送到網站，瀏覽器不會自動收下回覆裡的 cookie。 */
  const relay = async (r: Route, jar: string) => {
    const { host: _h, connection: _c, "content-length": _l, ...headers } = await r.request().allHeaders();
    return fetch(r.request().url(), { method: "POST", headers: { ...headers, cookie: `iv_signup=${jar}` }, body: new Uint8Array(r.request().postDataBuffer()!), redirect: "manual" });
  };

  const browser = await chromium.launch({ channel: "chrome" });
  const apply = async () => {
    const f = { company: "虛構門市股份有限公司", tax: taxId(), email: mailTo(), name: "王測試" };
    const p = await (await browser.newContext({ viewport: { width: 375, height: 700 } })).newPage();
    await p.goto(`${t.base}/signup`);
    for (const n of NAMES) await field(p, n).fill(f[n]);
    await button(p, /驗證碼/).click();
    await p.waitForURL(`${t.base}/signup/code`);
    await field(p, "code").waitFor();
    // 還沒按確認也看得到：之前按過、關掉又回來的人才知道可以去登入
    const hint = p.locator("main p").filter({ hasText: /之前按過確認卻沒看到結果？公司可能已經開好了，請先試著登入。/ });
    await hint.waitFor({ timeout: 5000 });
    assert.equal(await hint.locator("a").getAttribute("href"), "/login");
    return { f, p };
  };
  const companies = async (tax: string) => (await t.db("select 1 from iv.tenants where tax_id = $1", [tax])).length;

  try {
    // 開通了，但回覆沒送到瀏覽器
    await dev({ reset: true });
    {
      const { f, p } = await apply(), jar = (await cookie(p))!;
      await posts(p, async (r) => { await (await relay(r, jar)).text(); await r.abort(); });
      await field(p, "code").fill(await codeFor(f.email));
      await button(p, /^確認/).click();
      await alert(p, /可能已經開好/);
      await login(p);
      assert.equal(await p.getByText("還沒有儲存").count(), 0);
      assert.equal(await companies(f.tax), 1);
      await t.look(p, "signup-after-lost");
      await p.unrouteAll();
      await button(p, /^確認/).click();
      await alert(p, /失效[\s\S]*可能已經開好/);
      await login(p);
      await t.look(p, "signup-after-again");
      await button(p, /重寄/).click();
      await p.getByRole("status").filter({ hasText: /寄/ }).waitFor();
      await field(p, "code").fill(await codeFor(f.email));
      await button(p, /^確認/).click();
      await alert(p, /剛剛開通的，直接登入/);
      await login(p);
      await t.look(p, "signup-after-taken");
      assert.equal(await companies(f.tax), 1);
    }

    // 兩個分頁同時按確認：慢的那個送出時，另一個還沒開通完
    {
      const { f, p } = await apply(), jar = (await cookie(p))!, slow = await p.context().newPage(), code = await codeFor(f.email);
      let go!: () => void, caught!: () => void;
      const gate = new Promise<void>((r) => { go = r; }), sent = new Promise<void>((r) => { caught = r; });
      await posts(slow, async (r) => {
        caught();
        await gate;
        const back = await relay(r, jar);
        await r.fulfill({ status: back.status, headers: Object.fromEntries([...back.headers].filter(([k]) => !/^(?:content-encoding|content-length|transfer-encoding|set-cookie)$/.test(k))), body: Buffer.from(await back.arrayBuffer()) });
      });
      await slow.goto(`${t.base}/signup/code`);
      for (const x of [slow, p]) await field(x, "code").fill(code);
      await button(slow, /^確認/).click();
      await sent;
      await button(p, /^確認/).click();
      await p.getByText("已開通").first().waitFor();
      go();
      await alert(slow, /可能已經開好/);
      await login(slow);
      assert.equal(await companies(f.tax), 1);
      // 開通後 cookie 只剩畫面要用的 Email
      assert.deepEqual(unpack(await cookie(p)), { done: f.email });
      await t.look(p, "signup-after-done");
      await button(p, /清除/).click();
      await p.waitForURL(`${t.base}/signup`);
      await field(p, "company").waitFor();
      assert.equal(await cookie(p), undefined);
    }

    // 信沒寄出又輸錯碼：兩件事都看得到；重寄時斷線也不說「還沒有儲存」
    await dev({ mode: "fail" });
    {
      const { p } = await apply();
      await alert(p, /沒有寄出/);
      await field(p, "code").fill("12345");
      await button(p, /^確認/).click();
      await alert(p, /不正確/);
      await alert(p, /沒有寄出/);
      await t.look(p, "signup-after-unsent");
      await button(p, /重寄/).click();
      await p.getByRole("alert").filter({ hasText: /不正確/ }).waitFor({ state: "detached" });
      await ready(p);
      assert.equal(await p.getByRole("alert").filter({ hasText: /沒有寄出/ }).count(), 1, "同一句不用說兩次");
      await p.context().setOffline(true);
      await button(p, /重寄/).click();
      await alert(p, /連線中斷[\s\S]*重寄/);
      assert.equal(await p.getByText("還沒有儲存").count(), 0);
      await p.context().setOffline(false);
    }
    await dev({ mode: "ok" });

    // 共用電腦：輸入碼那頁與帶回資料的表單都能清掉
    {
      const { f, p } = await apply();
      await button(p, /清除/).click();
      await p.waitForURL(`${t.base}/signup`);
      await field(p, "company").waitFor();
      await blank(p);
      assert.equal(await cookie(p), undefined);
      const { f: g, p: q } = await apply();
      await q.locator('main a[href="/signup"]').click();
      await q.waitForURL(`${t.base}/signup`);
      assert.deepEqual(await Promise.all(NAMES.map((n) => field(q, n).inputValue())), NAMES.map((n) => g[n]));
      await t.look(q, "signup-after-back");
      await button(q, /清除/).click();
      await button(q, /清除/).waitFor({ state: "detached" });
      await blank(q);
      assert.equal(await cookie(q), undefined);
      await q.reload();
      await blank(q);
      assert.equal((await companies(f.tax)) + (await companies(g.tax)), 0);
    }
  } finally {
    await browser.close();
  }
}
