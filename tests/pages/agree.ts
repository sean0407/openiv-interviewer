// 第一次使用前的說明與條款（CONTRACT.md「使用者的說明與條款」）。伺服器的規則在 tests/agree.test.ts；這裡看畫面。文字是編的。
//   每一頁    還沒同意就轉到 /agree；頁面從 app/ 自動找，只有 agree-kit 的 OPEN_PAGES 不用
//   /agree    全文與版本直接看得到；勾選框（欄位 user、company）有標籤、都沒先勾；按鈕「同意並繼續」「不同意，登出」；錯誤是 role=alert
//   管理員    多一份公司的約定，寫「我有權代表公司」，還有停止使用的連結；面試官沒有
//   等管理員  說要等管理員，沒有勾選框
//   App       代表公司的那一份請在瀏覽器操作；不同意是登出這台電腦
//   /legal    不用登入；文字沒準備好時兩頁都說還沒準備好，不露出占位
//   註冊      欄位 agreed 沒先勾，旁邊有 /legal 的連結
//   不用同意  下面的 free()：/agree 有路走到結案與刪除、登入的電腦、付款；那幾頁的內容裡沒有會被轉回 /agree 的連結
//     /closing/<id>  每一項同意是一個 group（名稱含「逐字稿」「AI」「留用」），有同意的才有「登記撤回」；每個有效的連結有「作廢」（欄位 invite）
//     /pay           看得到場數、購買紀錄、按得到「退款」；沒有「前往付款」，寫出先同意才能購買
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { C1, hasTable, legalFile, OPEN_PAGES, texts, under, V1, V2 } from "../agree-kit.ts";
import { closingKit } from "../closing-kit.ts";
import { strict } from "../pages-strict.ts";
import { ENV } from "../pay-kit.ts";
import { mailTo, taxId } from "../signup-kit.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";

/** 很長、又沒有地方可以斷行的一段，窄畫面不能撐破。 */
const LONG = `https://opensaid.example.com/${"very-long-address".repeat(12)}`;
const wide = (user = V1, company = C1) => { const t = texts(user, company); t.user.privacy += `\n\n${LONG}\n\n${"這一段很長。".repeat(120)}`; return t; };

async function agree(t: Pages) {
  assert.ok(await hasTable(t.db), "還沒有 db/0018_agree.sql");
  const tag = randomUUID().slice(0, 8), at = (n: string) => `${n}.${tag}@agree.test`, site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = closingKit(() => site);
  const { tenant, ids } = await openCompany(site, `名稱很長的零售股份有限公司 ${tag}`, [{ email: at("admin"), name: "管理員", admin: true, hire: true }, { email: at("lead"), name: "負責人", hire: true }, { email: at("iv"), name: "面試官" }, { email: at("no"), name: "不同意的人" }]);
  const [admin, lead, iv] = ids.map((me) => ({ me, tenant })) as [{ me: string; tenant: string }, { me: string; tenant: string }, { me: string; tenant: string }];
  await openCompany(site, `隔壁公司 ${tag}`, [{ email: at("next"), name: "隔壁管理員", admin: true }, { email: at("no"), name: "不同意的人" }]);
  const job = await openJob(t, tenant, lead.me, "門市主管"), c = await k.company({ tenant, admin, lead, other: lead, onJob: iv, iv, job, job2: job });
  const live = await k.interview(c, { status: "live", team: [iv], talk: [["candidate", "先前的一句"]] as never });
  const records = async () => (await t.db("select m.email, a.kind, a.version from iv.agreements a join iv.memberships m using (tenant_id, account_id) where a.tenant_id = $1 order by a.at, a.kind desc", [tenant])).map((r) => `${String(r.email).split(".")[0]} ${r.kind} ${r.version}`);

  const file = legalFile();
  file.put(wide());
  await t.set("IV_FAKE_LEGAL", file.path);
  try {
    const main = (p: Page) => p.locator("main"), box = (p: Page, name: string) => p.locator(`input[type=checkbox][name="${name}"]`), yes = (p: Page) => p.getByRole("button", { name: "同意並繼續" }), no = (p: Page) => p.getByRole("button", { name: "不同意，登出" });
    const here = (p: Page) => new URL(p.url()).pathname, at_ = async (p: Page, path: string) => { await p.goto(t.base + path); return here(p); };
    /** 全文直接看得到，不用點開。 */
    const shows = async (p: Page, ...parts: string[]) => { for (const x of parts) await p.getByText(x).first().waitFor({ state: "visible" }); };
    const boxes = async (p: Page, ...names: string[]) => {
      assert.deepEqual(await p.locator("main input[type=checkbox]").evaluateAll((all) => all.map((x) => (x as HTMLInputElement).name)), names);
      for (const n of names) assert.deepEqual(await box(p, n).evaluate((x) => [(x as HTMLInputElement).checked, ((x as HTMLInputElement).labels?.[0]?.innerText ?? "").trim().length > 4]), [false, true], `${n} 不能先勾好，也要有標籤`);
    };

    // ---- 每一頁：還沒同意就轉走，內容一個字都不送 ----
    const person = await t.as(at("iv"));
    assert.equal(here(person), "/agree", "登入後先到這一頁");
    /** 被轉到 /agree 的那幾頁。直接看伺服器的回答，不等瀏覽器。 */
    const turned = async (ctx: BrowserContext) => {
      const out: string[] = [];
      for (const f of under(/(^|\/)page(\.dev)?\.tsx$/)) {
        const path = `/${f.split("/").slice(1, -1).join("/")}`, res = await ctx.request.get(t.base + path.replace(/\[\w+\]/g, live.id) + (path === "/dev/ask" ? `?job=${job}` : ""), { maxRedirects: 0 });
        if (res.status() === 307 && new URL(res.headers().location!, t.base).pathname === "/agree") out.push(path);
        else if (!OPEN_PAGES.includes(path)) assert.fail(`${path} 沒有擋：${res.status()}`);
        assert.ok(!(await res.text()).includes("先前的一句") || path === "/interviews/[id]", path);
      }
      return out;
    };
    const blocked = await turned(person.context());
    assert.ok(blocked.length >= 13, `只擋了 ${blocked.length} 頁`);
    assert.deepEqual(blocked.filter((p) => OPEN_PAGES.includes(p)), [], "這幾頁不能擋");

    // ---- 面試官 ----
    await shows(person, `測試用隱私說明 ${V1}`, "第二段：這是編的。", `測試用服務條款 ${V1}`, "第二段：這也是編的。");
    assert.match(await main(person).innerText(), new RegExp(V1), "看得到是哪一版");
    assert.equal(await main(person).getByText("測試用資料處理約定").count(), 0);
    assert.equal(await main(person).locator('a[href="/leave"]').count(), 0);
    await boxes(person, "user");
    await t.look(person, "agree-interviewer");
    await box(person, "user").check();
    await yes(person).click();
    await main(person).getByText(/等.*管理員/).first().waitFor();
    await boxes(person);
    assert.deepEqual([await records(), here(person), await yes(person).count(), await person.getByRole("button", { name: /登出/ }).count()], [[`iv user ${V1}`], "/agree", 0, 1]);
    await t.look(person, "agree-waiting");
    assert.equal(await at_(person, "/interviews"), "/agree");

    // ---- 不同意：登出，什麼都不記；下次再問；別家公司可以換 ----
    const never = await t.as(at("no"));
    await never.getByRole("button", { name: new RegExp(`^名稱很長.*${tag}`) }).click();
    await never.waitForURL(`${t.base}/agree`);
    await main(never).locator('a[href="/choose"]').waitFor();
    await no(never).click();
    await never.waitForURL(/\/login$/);
    assert.deepEqual([await records(), await at_(never, "/")], [[`iv user ${V1}`], "/login"]);
    assert.equal((await t.db("select active from iv.memberships where email = $1 and tenant_id = $2", [at("no"), tenant]))[0]!.active, true);

    // ---- 管理員在 App 裡：自己的可以，公司的要到瀏覽器 ----
    const token = randomBytes(32).toString("base64url");
    await k.f.add("devices", { tenant_id: tenant, account_id: admin.me, token_hash: createHash("sha256").update(token).digest("hex") });
    const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200, "App 要能換登入，才看得到這一頁");
    const ctx = await t.browser.newContext();
    await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);
    const app = await ctx.newPage();
    await app.addInitScript(BRIDGE);
    assert.equal(await at_(app, "/interviews"), "/agree");
    await boxes(app, "user");
    await main(app).getByText(/瀏覽器/).first().waitFor();
    assert.deepEqual([await app.locator('a[href="tauri://localhost/sign-out"]').count(), await no(app).count()], [1, 0], "App 用自己的登出");
    await t.look(app, "agree-app");
    await ctx.close();

    // ---- 管理員：兩份，先勾一份也記得住 ----
    const boss = await t.as(at("admin"));
    await shows(boss, `測試用隱私說明 ${V1}`, `測試用服務條款 ${V1}`, `測試用資料處理約定 ${C1}`, "第二段：還是編的。");
    await boxes(boss, "user", "company");
    await main(boss).getByText(/有權代表/).first().waitFor();
    await main(boss).locator('a[href="/leave"]').waitFor();
    await t.look(boss, "agree-admin");
    await t.look(boss, "agree-admin", true);
    await box(boss, "user").check();
    await yes(boss).click();
    await box(boss, "user").waitFor({ state: "detached" });
    await boxes(boss, "company");
    await box(boss, "company").check();
    await yes(boss).click();
    await boss.waitForURL(`${t.base}/`);
    assert.deepEqual(await records(), [`iv user ${V1}`, `admin user ${V1}`, `admin company ${C1}`]);
    // 公司那一份好了，等的人就能用
    assert.deepEqual([await at_(person, "/interviews"), await at_(boss, "/members")], ["/interviews", "/members"]);
    assert.equal(await at_(person, "/agree"), "/agree");
    await main(person).getByText(/已經同意/).first().waitFor();
    await boxes(person);

    // ---- 換新版：進行中的那一場還能用，其他都先看新版；開著舊畫面按下去要重看 ----
    file.put(wide(V2));
    assert.deepEqual([await at_(person, `/interviews/${live.id}`), await at_(person, "/interviews")], [`/interviews/${live.id}`, "/agree"]);
    await shows(person, `測試用隱私說明 ${V2}`);
    file.put(wide("2026-04-09"));
    await box(person, "user").check();
    await yes(person).click();
    await person.getByRole("alert").filter({ hasText: /新版|更新/ }).waitFor();
    assert.equal((await records()).length, 3);
    await person.reload();
    await box(person, "user").check();
    await yes(person).click();
    await person.waitForURL(`${t.base}/`);

    // ---- 不用登入就能重看；註冊前要勾 ----
    const guest = await (await t.browser.newContext()).newPage();
    assert.equal(await at_(guest, "/legal"), "/legal");
    await shows(guest, "測試用隱私說明 2026-04-09", "測試用服務條款 2026-04-09", `測試用資料處理約定 ${C1}`);
    await t.look(guest, "legal");
    await fetch(`${t.base}/signup/dev`, { method: "POST", body: JSON.stringify({ reset: true }) });
    await guest.goto(`${t.base}/signup`);
    await boxes(guest, "agreed");
    await main(guest).locator('a[href="/legal"]').waitFor();
    await t.look(guest, "agree-signup");
    for (const [n, v] of Object.entries({ company: "虛構公司", tax: taxId(), email: mailTo(), name: "王測試" })) await guest.locator(`input[name="${n}"]`).fill(v);
    await box(guest, "agreed").check();
    await guest.getByRole("button", { name: /驗證碼/ }).click();
    await guest.waitForURL(`${t.base}/signup/code`);

    // ---- 文字沒準備好 ----
    file.put({ user: { ...texts().user, terms: "【待填】" }, company: texts().company });
    assert.equal(await at_(boss, "/members"), "/agree");
    await guest.goto(`${t.base}/legal`);
    for (const p of [boss, guest]) {
      await main(p).getByText(/還沒準備好/).first().waitFor();
      assert.doesNotMatch(await p.content(), /待填|測試用/);
      assert.equal(await p.locator("main input[type=checkbox]").count(), 0);
    }
    await t.look(boss, "agree-missing");
    await guest.goto(`${t.base}/signup`);
    assert.equal(await guest.locator('input[name="company"]').count(), 0, "不能註冊");
    assert.equal(await at_(boss, "/closing"), "/closing", "還是能刪除與匯出");
  } finally { await t.set("IV_FAKE_LEGAL", undefined); file.done(); }
}

/** 沒同意也要做得到的：撤回、作廢、刪除、看登入的電腦、退款。三種狀況都要走得到、按得到，不會被轉回來。 */
async function free(t: Pages) {
  const tag = randomUUID().slice(0, 8), at = (n: string) => `${n}.${tag}@free.test`, site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = closingKit(() => site);
  const { tenant, ids } = await openCompany(site, `沒同意的公司 ${tag}`, [{ email: at("admin"), name: "管理員", admin: true }, { email: at("lead"), name: "負責人", hire: true }, { email: at("iv"), name: "面試官" }, { email: at("idle"), name: "還沒有職缺的人", hire: true }]);
  const [admin, lead, iv] = ids.map((me) => ({ me, tenant })) as [{ me: string; tenant: string }, { me: string; tenant: string }, { me: string; tenant: string }];
  const job = await openJob(t, tenant, lead.me, "門市主管"), c = await k.company({ tenant, admin, lead, other: lead, onJob: iv, iv, job, job2: job });
  const all = ["transcript", "ai_score", "keep"] as never;
  // 進行中、負責人自己欠分；已結案、本人要求刪除
  const open = await k.interview(c, { name: "打電話來的人", consent: all, team: [lead, iv] }), done = await k.interview(c, { name: "已經結案的人", consent: all, team: [iv] });
  // 這條連線一句一個交易，換不了身分，所以直接寫
  const agreed = (who: { me: string }, kind: string) => k.f.add("agreements", { tenant_id: tenant, account_id: who.me, kind, version: kind === "user" ? V1 : C1 });
  await t.db("update iv.candidates set status = 'closed' where id = $1", [done.candidate]);
  await t.db("insert into iv.closings (tenant_id, job_id, candidate_id, closed_at, keep_at) values ($1, $2, $3, now(), iv.keep_time($3))", [tenant, job, done.candidate]);
  await k.f.add("requests", { tenant_id: tenant, candidate_id: done.candidate, kind: "delete", body: "請刪除" });
  const no = `FREE${tag.toUpperCase()}`, order = (await k.f.add("pay_orders", { tenant_id: tenant, trade_no: no, plan: "pack20", credits: 20, amount: 2490, status: "paid", tax_id: taxId(), buyer_name: "虛構買受人", carrier: "ecpay", created_by: admin.me, ecpay_no: `T${no}`, paid_at: new Date(Date.now() - 3600_000) })).id;
  await k.f.add("quota_ledger", { tenant_id: tenant, kind: "trial", amount: 9 });
  await k.f.add("quota_ledger", { tenant_id: tenant, kind: "purchase", amount: 20, order_id: order });
  const live = async (r: { candidate: string }) => (await t.db("select id from iv.invites where candidate_id = $1 and revoked_at is null", [r.candidate])).map((x) => x.id as string);
  const granted = async (r: { candidate: string }, item: string) => (await t.db("select granted from iv.consents where candidate_id = $1 and item = $2 order by seq desc limit 1", [r.candidate, item]))[0]!.granted;

  const file = legalFile();
  await t.set("IV_FAKE_LEGAL", file.path);
  for (const [n, v] of Object.entries(ENV)) await t.set(n, v);
  try {
    const hrefs = (p: Page) => p.locator("main a[href]").evaluateAll((a) => [...new Set(a.map((x) => x.getAttribute("href")!))].filter((h) => h.startsWith("/")));
    /** 打開這一頁，回內容裡的連結；沒有一個會打不開或被轉回 /agree。「/」在 /agree 上是「再看一次」，本來就會轉回來。 */
    const visit = async (p: Page, path: string) => {
      await p.goto(t.base + path);
      assert.equal(new URL(p.url()).pathname, path, "被轉走了");
      const links = await hrefs(p), bad: string[] = [];
      for (const h of links.filter((x) => x !== "/agree" && !(path === "/agree" && x === "/"))) {
        const res = await p.request.get(new URL(h, t.base).href);
        if (!res.ok() || new URL(res.url()).pathname === "/agree") bad.push(`${h} → ${res.status()} ${new URL(res.url()).pathname}`);
      }
      assert.deepEqual(bad, [], `${path} 有走不通的連結`);
      return links;
    };
    const WAYS = ["/closing", "/devices", "/pay", "/leave"];
    const roads = async (p: Page, want: string[], what: string) => { const all = (await visit(p, "/agree")).map((h) => h.split("?")[0]); assert.deepEqual(WAYS.filter((w) => all.includes(w)), want, `/agree 上的路：${what}`); };
    const who = async (n: string) => { const p = await t.as(at(n)); p.on("dialog", (d) => void d.accept()); return p; };
    const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; !(await ok()); i++) { assert.ok(i < 100, what); await new Promise((r) => setTimeout(r, 100)); } };
    const withdraw = async (p: Page, r: { candidate: string }, name: RegExp, item: string) => {
      const press = p.getByRole("group", { name }).getByRole("button", { name: "登記撤回" });
      assert.equal(await granted(r, item), true);
      await press.click();
      await until(`${item} 沒有撤回`, async () => (await granted(r, item)) === false);
      await press.waitFor({ state: "detached" });
    };
    const revoke = async (p: Page, r: { candidate: string }) => {
      const [id] = await live(r);
      await p.locator(`form:has(input[name="invite"][value="${id}"])`).getByRole("button", { name: /^作廢/ }).click();
      await until("連結沒有作廢", async () => (await live(r)).length === 0);
    };
    const boss = await who("lead"), chief = await who("admin"), person = await who("iv"), idle = await who("idle");
    const one = (r: { candidate: string }) => `/closing/${r.candidate}`;
    const round = async (state: string) => {
      await roads(boss, ["/closing", "/devices"], `${state}，負責人`);
      await visit(boss, "/closing");
      await visit(boss, one(open));
      await visit(boss, one(done));
    };
    /** 管理員：看得到紀錄、按得到退款，買不了。這裡不按「確定退款」，不會連到綠界。 */
    const money = async (state: string) => {
      await roads(chief, WAYS, `${state}，管理員`);
      await visit(chief, "/closing");
      await visit(chief, "/pay");
      const row = chief.locator(`[data-order="${no}"]`);
      await row.getByText("已付款").waitFor();
      await chief.getByText(/先.*同意.*購買/).first().waitFor();
      assert.deepEqual([await chief.getByRole("button", { name: "前往付款" }).count(), await chief.locator('main input[name="plan"], main select[name="plan"]').count()], [0, 0], "還沒同意不能買");
      await row.getByRole("button", { name: "退款", exact: true }).click();
      await row.getByRole("button", { name: "確定退款" }).waitFor();
    };

    // ---- 從沒同意過 ----
    await round("從沒同意過");
    await boss.goto(t.base + one(open));
    await t.look(boss, "agree-free-closing");
    await withdraw(boss, open, /逐字稿/, "transcript");
    await revoke(boss, open);
    await money("從沒同意過");
    await t.look(chief, "agree-free-pay");
    await chief.goto(`${t.base}/agree`);
    await t.look(chief, "agree-free-admin");
    await roads(person, ["/devices"], "面試官");
    await roads(idle, ["/devices"], "沒有負責職缺的人打不開 /closing，不要給連結");
    assert.equal((await person.goto(`${t.base}/pay`))!.status(), 404);

    // ---- App 的視窗：登入的電腦、付款要在瀏覽器 ----
    const token = randomBytes(32).toString("base64url");
    await k.f.add("devices", { tenant_id: tenant, account_id: lead.me, token_hash: createHash("sha256").update(token).digest("hex") });
    const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } }), ctx = await t.browser.newContext();
    await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);
    const app = await ctx.newPage();
    await app.addInitScript(BRIDGE);
    await roads(app, ["/closing"], "App");
    await visit(app, one(open));
    await ctx.close();

    // ---- 自己好了，等管理員 ----
    await agreed(lead, "user");
    await round("等管理員");
    await withdraw(boss, done, /AI/, "ai_score");

    // ---- 文字還沒準備好 ----
    file.put("{");
    await round("還沒準備好");
    await withdraw(boss, done, /留用/, "keep");
    await revoke(boss, done);
    await t.look(boss, "agree-free-missing");
    await money("還沒準備好");
    await roads(person, ["/devices"], "還沒準備好，面試官");

    // ---- 都同意了：連結回來，表單還在，也能買 ----
    file.put(texts());
    for (const kind of ["user", "company"]) await agreed(admin, kind);
    assert.ok((await visit(boss, one(open))).includes(`/candidates/${open.candidate}`), "同意之後照舊連到應徵者頁");
    await boss.getByRole("group", { name: /留用/ }).getByRole("button", { name: "登記撤回" }).waitFor();
    await visit(chief, "/pay");
    await chief.getByRole("button", { name: "前往付款" }).waitFor();
  } finally { for (const n of ["IV_FAKE_LEGAL", ...Object.keys(ENV)]) await t.set(n, undefined); file.done(); }
}
export default strict(async (t) => { await agree(t); await free(t); });
