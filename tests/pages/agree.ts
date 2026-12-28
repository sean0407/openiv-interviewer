// 第一次使用前的說明與條款（CONTRACT.md「使用者的說明與條款」）。伺服器的規則在 tests/agree.test.ts；這裡看畫面。文字是編的。
//   每一頁    還沒同意就轉到 /agree；頁面從 app/ 自動找，只有 agree-kit 的 OPEN_PAGES 不用
//   /agree    全文與版本直接看得到；勾選框（欄位 user、company）有標籤、都沒先勾；按鈕「同意並繼續」「不同意，登出」；錯誤是 role=alert
//   管理員    多一份公司的約定，寫「我有權代表公司」，還有停止使用的連結；面試官沒有
//   等管理員  說要等管理員，沒有勾選框
//   App       代表公司的那一份請在瀏覽器操作；不同意是登出這台電腦
//   /legal    不用登入；文字沒準備好時兩頁都說還沒準備好，不露出占位
//   註冊      欄位 agreed 沒先勾，旁邊有 /legal 的連結
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { C1, hasTable, legalFile, OPEN_PAGES, texts, under, V1, V2 } from "../agree-kit.ts";
import { closingKit } from "../closing-kit.ts";
import { strict } from "../pages-strict.ts";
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
export default strict(agree);
