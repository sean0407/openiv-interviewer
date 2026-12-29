// 開放前檢查補的畫面（真瀏覽器）。由 npm run test:pages 執行。約定見 CONTRACT.md「開放前檢查補的」。寫功能的人不能改這個檔。
//
// 畫面的約定（其他文案、排版不限）：
//   /choose 與選單的「切換公司」   同名（空白、看不見的字、全形半形、大小寫都不算差別）的每一家，按鈕的名稱都有統編，沒有登記的有「沒有登記統編」；不同名的不寫
//   /interviews/device             選公司的按鈕、確認時的「公司」，同名的一樣有統編
//   /leave                        同名的（含停權的）：列表的連結、最上面的公司名稱、輸入名稱的說明、刪除前的「確定嗎」都有統編；要輸入的還是只有名稱
//   /interviews/<id>              指派給自己、開始過也結束了的：連結「去評分」到 /scores/<id>。別人沒有，還沒結束、沒開始就取消的也沒有；App 裡一樣
//   /compare/<職缺>/<應徵者>      理由不夠長：role="alert" 說太短、至少 5 個字，不問「確定送出」；夠長才問
//   /c/<token>                    要求太長：role="alert" 說太長、最多 4,000 字
//   .brand、/agree                同名的公司名稱旁有統編，看得到整串、不超出畫面；不同名的不寫；App 只有一家也一樣
//   每一頁                        有 link[rel=icon]，不用登入就拿得到 SVG
//   .head                         320 寬、名稱最長：h1 至少有整列的七成寬，右邊的換到下一行；放得下就在同一行
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { Page } from "playwright";
import type { Db } from "../../core/db.ts";
import type { Staff } from "../../core/scores.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { decisionKit, WHY } from "../decisions-kit.ts";
import { taxId } from "../signup-kit.ts";
import { legalFile, under } from "../agree-kit.ts";
import { sha } from "../candidates-kit.ts";
import { openJob } from "./candidates.ts";
import { BRIDGE } from "./live.ts";
import { strict } from "../pages-strict.ts";

const WIDTHS = [320, 1366];
const alert = (page: Page, has: RegExp) => page.getByRole("alert").filter({ hasText: has }).first().waitFor({ timeout: 8000 });

async function beforeOpen(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} }, k = decisionKit(() => site), tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@open.test`;
  const { tenant, ids } = await openCompany(site, `開放前測試公司 ${tag}`, [
    { email: mail("admin"), name: "管理員", admin: true }, { email: mail("lead"), name: "負責人", hire: true }, { email: mail("other"), name: "別的負責人", hire: true }, { email: mail("on"), name: "職缺成員" }, { email: mail("iv"), name: "面試官" }
  ]);
  const [admin, lead, other, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff];
  const job = await openJob(t, tenant, lead.me, "店員"), job2 = await openJob(t, tenant, other.me, "會計"), c = await k.company({ tenant, admin, lead, other, onJob, iv, job, job2 });
  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (e) { failed.push(`${name}：${String((e as Error).message).split("\n").slice(0, 5).join(" ")}`); } };
  const boss = await t.as(mail("lead"));
  boss.setDefaultTimeout(8000);

  // 四家：兩家名稱完全一樣，一家只差空白、看不見的字、全形與大小寫（沒登記統編），一家不同名
  const same = `同名公司 Ab ${tag}`, twin = `同名\u200b公司\u3000ＡＢ${tag}`, only = `不同名公司 ${tag}`, [x, y, z] = [taxId(), taxId(), taxId()], me = { email: mail("many"), name: "兼任顧問", admin: true, hire: true };
  const [a, b, d, e] = [await openCompany(site, same, [me]), await openCompany(site, twin, [me]), await openCompany(site, only, [me]), await openCompany(site, same, [me])];
  await t.db("update iv.tenants set name = $2 where id = $1", [b.tenant, twin]); await t.db("update iv.tenants set tax_id = $2 where id = $1", [e.tenant, z]);
  await t.db("update iv.tenants set tax_id = $2 where id = $1", [a.tenant, x]); await t.db("update iv.tenants set tax_id = $2 where id = $1", [d.tenant, y]);
  await openJob(t, a.tenant, a.ids[0]!, `有統編的職缺 ${tag}`); await openJob(t, b.tenant, b.ids[0]!, `沒統編的職缺 ${tag}`);
  const many = await t.as(mail("many")), said = async () => Object.fromEntries(await many.locator('button[name="tenant"]').evaluateAll((all) => all.map((e) => [(e as HTMLButtonElement).value, (e as HTMLElement).innerText])));
  many.setDefaultTimeout(8000);
  const tells = async () => {
    const s = await said();
    assert.deepEqual(Object.keys(s).sort(), [a.tenant, b.tenant, d.tenant, e.tenant].sort());
    for (const [c, n] of [[a, x], [e, z]] as const) assert.ok(s[c.tenant]!.includes(same) && s[c.tenant]!.includes(n), `同名、有統編的那家：${s[c.tenant]}`);
    assert.ok(s[b.tenant]!.includes("沒有登記統編"), `看起來同名、沒登記的那家：${s[b.tenant]}`);
    assert.equal(s[d.tenant]!.trim(), only, "不同名的不用寫");
  };
  await step("1 選公司：同名的都寫統編，選到的就是那一家", async () => {
    assert.equal(new URL(many.url()).pathname, "/choose");
    await t.look(many, "before-open-choose");
    await tells();
    await many.locator(`button[value="${b.tenant}"]`).click();
    await many.getByRole("link", { name: `沒統編的職缺 ${tag}` }).waitFor();
  });
  await step("2 選單的切換公司：同名的也分得出來", async () => {
    if (new URL(many.url()).pathname === "/choose") { await many.locator(`button[value="${b.tenant}"]`).click(); await many.waitForURL(`${t.base}/`); }
    await many.locator("summary").click();
    await many.getByText("切換公司").waitFor();
    await tells();
    await t.look(many, "before-open-menu");
    await many.locator(`button[value="${a.tenant}"]`).click();
    await many.getByRole("link", { name: `有統編的職缺 ${tag}` }).waitFor();
  });

  await step("3 面試結束：指派給自己的有「去評分」，按了到那一場；別人、還沒結束的沒有；App 裡一樣", async () => {
    const over = await k.interview(c, { name: "結束的人", team: [iv] }), live = await k.interview(c, { name: "進行中的人", team: [iv], status: "live" }), never = await k.interview(c, { name: "沒開始就取消的人", team: [iv], status: "planned" });
    await t.db("update iv.interviews set status = 'ended' where id = $1", [never.id]);
    const page = await t.as(mail("iv")), app = await page.context().newPage();
    await app.addInitScript(BRIDGE);
    const go = (p: Page) => p.getByRole("link", { name: "去評分", exact: true });
    for (const [p, id, n, what] of [[page, over.id, 1, "指派的人"], [app, over.id, 1, "App 裡"], [page, live.id, 0, "還沒結束"], [app, live.id, 0, "App 裡還沒結束"], [page, never.id, 0, "沒開始就取消"], [app, never.id, 0, "App 裡沒開始就取消"], [boss, over.id, 0, "沒有指派的負責人"]] as const) {
      p.setDefaultTimeout(8000);
      await p.goto(`${t.base}/interviews/${id}`);
      await p.getByText(id === live.id ? "進行中" : "已結束", { exact: true }).first().waitFor();
      if (n) await go(p).waitFor();
      assert.equal(await go(p).count(), n, what);
      if (n) assert.equal(await go(p).getAttribute("href"), `/scores/${id}`, what);
    }
    await page.goto(`${t.base}/interviews/${over.id}`);
    await t.look(page, "before-open-ended");
    for (const p of [page, app]) {
      await p.goto(`${t.base}/interviews/${over.id}`);
      await go(p).click();
      await p.waitForURL(`${t.base}/scores/${over.id}`);
      assert.equal((await p.locator("h1").innerText()).trim(), "結束的人");
    }
  });

  await step("4 決定的理由太短：先說太短，不問確定；字還在、沒有寫入；夠長才問。App 裡一樣", async () => {
    const r = await k.interview(c, { name: "要決定的人", team: [iv] }), app = await boss.context().newPage();
    await app.addInitScript(BRIDGE);
    for (const page of [boss, app]) {
      let asked = 0;
      const box = page.locator("dialog.sure");
      // 換頁前問「還沒存」的那一種不算，直接離開
      page.on("dialog", (d) => { if (d.type() === "beforeunload") return void d.accept(); asked += 1; void d.dismiss(); });
      page.setDefaultTimeout(8000);
      for (const width of WIDTHS) for (const short of ["太短", "。。。！！！　　"]) {
        await page.setViewportSize({ width, height: 700 });
        await page.goto(`${t.base}/compare/${job}/${r.candidate}`);
        const choice = page.getByRole("combobox", { name: /^決定/ }), reason = page.getByRole("textbox", { name: /^理由/ }), send = page.getByRole("button", { name: /^送出決定/ });
        await choice.selectOption("no");
        await reason.fill(short);
        await send.click();
        await alert(page, /(?:太短|不夠)[\s\S]*5 個字|5 個字[\s\S]*(?:太短|不夠)/).catch((e) => { throw new Error(asked || page.isClosed() ? "理由太短，卻先問了確定" : `沒有說太短：${(e as Error).message}`); });
        assert.deepEqual([asked, await box.count(), await choice.inputValue(), await reason.inputValue()], [0, 0, "no", short], `${width}：問了幾次、欄位`);
        await page.screenshot({ path: `shots/before-open-short-${width}.png`, fullPage: true });
        await reason.fill(WHY);
        await send.click();
        if (page === app) { await box.getByRole("button", { name: "先不要" }).click(); await box.waitFor({ state: "detached" }); } else assert.equal(asked, 1, "夠長要問一次");
        asked = 0;
      }
    }
    assert.equal((await k.rows(r.candidate)).length, 0);
  });

  await step("5 應徵者的要求太長：說太長、最多幾個字；沒寫照舊；字還在、沒有存", async () => {
    const id = await k.f.candidate(tenant, job, "寫很長的人", "long@example.com"), { token } = await k.f.link(tenant, id, c.notice), page = await (await t.browser.newContext()).newPage();
    page.setDefaultTimeout(8000);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto(`${t.base}/c/${token}`);
      const body = page.locator('[name="body"]'), send = page.getByRole("button", { name: /^提出/ }), long = "字".repeat(4001);
      await page.locator('select[name="kind"]').selectOption("review");
      await send.click();
      await alert(page, /請寫下你的要求/);
      await body.fill(long);
      await send.click();
      await alert(page, /太長[\s\S]*4,000|4,000[\s\S]*太長/);
      assert.equal(await page.getByRole("alert").filter({ hasText: "請寫下你的要求" }).count(), 0);
      assert.equal(await body.inputValue(), long);
      await page.screenshot({ path: `shots/before-open-long-${width}.png`, fullPage: true });
    }
    assert.equal((await t.db("select 1 from iv.requests where candidate_id = $1", [id])).length, 0);
  });

  await step("6 登入過期：說可以另開分頁登入再回來送出；字還在，照著做真的存得進去", async () => {
    for (const width of WIDTHS) {
      const page = await t.as(mail("lead")), title = `登入過期前打的 ${tag} ${width}`;
      page.setDefaultTimeout(8000);
      await page.setViewportSize({ width, height: 700 });
      await page.goto(`${t.base}/jobs/new`);
      await page.getByLabel("職缺名稱").fill(title);
      await page.getByLabel("職缺內容").fill("打到一半的內容");
      await page.context().clearCookies();
      await page.getByRole("button", { name: "建立職缺" }).click();
      await alert(page, /登入已過期[\s\S]*另開[^。]*分頁[\s\S]*送出[\s\S]*複製[^。]*重新登入/);
      assert.deepEqual([await page.getByLabel("職缺名稱").inputValue(), await page.getByLabel("職缺內容").inputValue()], [title, "打到一半的內容"]);
      await page.screenshot({ path: `shots/before-open-expired-${width}.png`, fullPage: true });
      const tab = await page.context().newPage(), any = tab.locator("button[name=email]").first();
      await tab.goto(`${t.base}/login`);
      await any.evaluate((e, to) => { (e as HTMLButtonElement).value = to; }, mail("lead"));
      await any.click();
      await tab.getByRole("navigation", { name: "主選單" }).waitFor();
      await page.getByRole("button", { name: "建立職缺" }).click();
      await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
      assert.equal((await t.db("select description from iv.jobs where tenant_id = $1 and title = $2", [tenant, title]))[0]?.description, "打到一半的內容");
    }
  });

  await step("7 同一個職缺加兩次同一個人：說已經有了，字還在，只有一位", async () => {
    for (const again of [false, true]) {
      await boss.goto(`${t.base}/candidates/new`);
      await boss.locator('select[name="job"]').selectOption(job);
      await boss.getByLabel("姓名", { exact: true }).fill("重複的人");
      await boss.getByLabel("Email", { exact: true }).fill(again ? "Twice@Example.com" : "twice@example.com");
      await boss.getByRole("button", { name: /^新增/ }).click();
      if (!again) { await boss.waitForURL(/\/candidates\/[0-9a-f-]{36}$/); continue; }
      await alert(boss, /職缺[\s\S]*Email|Email[\s\S]*職缺/);
      assert.equal(await boss.getByLabel("Email", { exact: true }).inputValue(), "Twice@Example.com");
      await t.look(boss, "before-open-twice");
    }
    assert.equal((await t.db("select 1 from iv.candidates where job_id = $1 and lower(email) = 'twice@example.com'", [job])).length, 1);
  });

  await step("8 標題列：最長的名稱在 320 寬不會被擠窄，右邊的換到下一行；短的在同一行", async () => {
    const bad: string[] = [];
    for (const [kind, name] of [["中文", "長".repeat(120)], ["英文", "W".repeat(120)], ["短的", "店長"]] as const) {
      const at = await openJob(t, tenant, lead.me, name), r = await k.interview(c, { name, team: [lead] });
      await t.db("update iv.candidates set status = 'closed' where id = $1", [r.candidate]);
      for (const [where, path] of [["職缺", `/jobs/${at}`], ["應徵者", `/candidates/${r.candidate}`], ["面試", `/interviews/${r.id}`], ["評分", `/scores/${r.id}`], ["結案", `/closing/${r.candidate}`]] as const) {
        assert.equal((await boss.goto(t.base + path))!.status(), 200, path);
        for (const width of WIDTHS) {
          await boss.setViewportSize({ width, height: 700 });
          const m = await boss.locator(".head").first().evaluate((e) => {
            const [h, x, all] = [e.querySelector("h1")!, e.lastElementChild!, e].map((n) => n.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
            return { share: h.width / all.width, below: x.top >= h.bottom - 1, beside: x.top < h.bottom && x.left >= h.right - 1, out: x.right > innerWidth + 1 || document.documentElement.scrollWidth > innerWidth };
          });
          const what = `${where}、${kind}、${width} 寬`;
          if (m.out) bad.push(`${what}：超出畫面`);
          if (kind === "短的") { if (!m.beside) bad.push(`${what}：放得下卻換行`); continue; }
          if (m.share < 0.7) bad.push(`${what}：標題只有 ${Math.round(m.share * 100)}%`);
          if (width === 320 && !m.below) bad.push(`${what}：右邊的沒有換到下一行`);
        }
        if (kind === "中文" && where === "職缺") await t.look(boss, "before-open-head");
      }
    }
    assert.deepEqual(bad, []);
  });

  await step("9 App 登入那一頁：選公司的按鈕與確認時的公司，同名的都有統編", async () => {
    const page = await t.as(mail("many")), names = () => page.locator('button[name="tenant"]').evaluateAll((all) => Object.fromEntries(all.map((e) => [(e as HTMLButtonElement).value, (e as HTMLElement).innerText])));
    page.setDefaultTimeout(8000);
    await page.goto(`${t.base}/interviews/device?challenge=${"A".repeat(43)}&state=s`);
    await page.getByRole("heading", { level: 1, name: "選擇公司" }).waitFor();
    await t.look(page, "before-open-device-choose");
    const wrong: string[] = [], has = (where: string, text: string | undefined, id: string) => {
      if (id === d.tenant ? /統編/.test(text ?? "") : !text?.includes({ [a.tenant]: x, [e.tenant]: z }[id] ?? "沒有登記統編")) wrong.push(`${where}：${text}`);
    };
    const all = await names();
    assert.equal(Object.keys(all).length, 4);
    for (const [id, text] of Object.entries(all)) has("選公司", text, id);
    for (const at of [a, b, d]) {
      await page.locator(`button[value="${at.tenant}"]`).click();
      await page.locator(`button[value="${at.tenant}"]`).waitFor({ state: "detached" });
      await page.getByRole("heading", { level: 1, name: /允許這個 App 登入/ }).waitFor();
      has("確認", await page.getByRole("listitem").filter({ has: page.getByText("公司", { exact: true }) }).innerText(), at.tenant);
      for (const [id, text] of Object.entries(await names())) has("改用另一家", text, id);
      if (at === a) await t.look(page, "before-open-device-confirm");
    }
    assert.deepEqual(wrong, []);
  });
  await step("10 停止使用：同名的（一家停權）列表、最上面、輸入名稱與確認都有統編；要輸入的還是只有名稱", async () => {
    await t.db("update iv.tenants set status = 'suspended' where id = $1", [e.tenant]);
    const page = await t.as(mail("many")), asked: string[] = [], wrong: string[] = [];
    page.setDefaultTimeout(8000);
    page.on("dialog", (x) => { if (x.type() === "beforeunload") return void x.accept(); asked.push(x.message()); void x.dismiss(); });
    await page.goto(`${t.base}/leave`);
    const link = (id: string) => page.locator(`a[href="/leave?company=${id}"]`);
    await link(a.tenant).waitFor();
    await t.look(page, "before-open-leave-list");
    const need = (where: string, text: string, number: string) => { if (!text.includes(number)) wrong.push(`${where}沒有「${number}」：${text}`); };
    for (const [c, n] of [[a, x], [e, z], [b, "沒有登記統編"]] as const) need("列表", await link(c.tenant).innerText(), n);
    assert.doesNotMatch(await link(d.tenant).innerText(), /統編/);
    for (const [c, n, what] of [[a, x, "使用中"], [e, z, "停權"]] as const) {
      await page.goto(`${t.base}/leave?company=${c.tenant}`);
      const top = page.locator("main > div").filter({ has: page.locator("h1") }), wipe = page.getByRole("region", { name: "刪除整家公司的資料" }), field = wipe.getByLabel(/^輸入公司名稱/), go = wipe.getByRole("button", { name: "要求刪除" });
      need(`${what}，最上面`, await top.innerText(), n);
      for (const label of await page.locator("label").filter({ hasText: "輸入公司名稱" }).allInnerTexts()) need(`${what}，輸入名稱`, label, n);
      await field.fill(same);
      assert.ok(await go.isEnabled(), "只要輸入名稱，不用輸入統編");
      await go.click();
      need(`${what}，確認`, asked.pop() ?? "沒有問", n);
      await t.look(page, `before-open-leave-${c === a ? "active" : "suspended"}`);
    }
    assert.deepEqual(wrong, []);
    assert.equal((await t.db("select 1 from iv.leavings where tenant_id = any($1)", [[a.tenant, e.tenant]])).length, 0);
  });
  // 最長的名稱（80 字）也要看得到統編。步驟 10 把 e 停權了，a 和 b 還是同名
  const longest = "很".repeat(80), long = { email: mail("long"), name: "名稱很長的管理員", admin: true, hire: true }, [w1, w2] = [taxId(), taxId()];
  const [l1, l2] = [await openCompany(site, longest, [long]), await openCompany(site, longest, [long])];
  await t.db("update iv.tenants set tax_id = $2 where id = $1", [l1.tenant, w1]); await t.db("update iv.tenants set tax_id = $2 where id = $1", [l2.tenant, w2]);
  /** 登入、選這一家，停在轉過去的那一頁。 */
  const into = async (email: string, tenant: string) => {
    const page = await t.as(email);
    page.setDefaultTimeout(8000);
    await page.locator(`button[value="${tenant}"]`).click();
    await page.waitForURL((u) => u.pathname !== "/choose");
    return page;
  };
  /** 這一塊的公司名稱：寫著統編（不同名的不寫）；兩種寬度下整串看得到，沒有被切掉、蓋住或超出畫面。 */
  const names = async (page: Page, where: string, at: string, name: string, number: string | null) => {
    const wrong: string[] = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 700 });
      const box = page.locator(at).first(), text = await box.innerText(), what = `${where}，${width} 寬`;
      if (!text.includes(name)) wrong.push(`${what}沒有公司名稱：${text}`);
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) wrong.push(`${what}：整頁超出畫面`);
      if (number === null) { if (/統編/.test(text)) wrong.push(`${what}：不同名卻寫了統編`); continue; }
      if (!text.includes(number)) { wrong.push(`${what}沒有「${number}」：${text}`); continue; }
      const seen = await box.evaluate((e, number) => {
        const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT), r = document.createRange();
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.textContent!.includes(number)) r.selectNodeContents(n);
        const x = r.getBoundingClientRect(), all = e.getBoundingClientRect(), mid = (y: number) => e.contains(document.elementFromPoint(y, (x.top + x.bottom) / 2));
        return x.width > 0 && x.left >= all.left - 1 && x.right <= all.right + 1 && x.bottom <= all.bottom + 1 && x.right <= innerWidth + 1 && mid(x.left + 2) && mid(x.right - 2);
      }, number);
      if (!seen) wrong.push(`${what}：統編沒有整串看得到`);
    }
    return wrong;
  };
  await step("11 最上面那一列與 /agree 的公司名稱：同名的寫統編，不同名的不寫；App 裡只有一家也一樣", async () => {
    const cases = [["同名", mail("many"), a.tenant, same, x], ["沒登記", mail("many"), b.tenant, `ＡＢ${tag}`, "沒有登記統編"], ["不同名", mail("many"), d.tenant, only, null], ["最長", long.email, l1.tenant, longest, w1]] as const, wrong: string[] = [];
    for (const [what, email, tenant, name, number] of cases) {
      const page = await into(email, tenant);
      await page.locator("header .brand").waitFor();
      wrong.push(...await names(page, `${what}，最上面`, "header .brand", name, number));
      await t.look(page, `before-open-brand-${tenant === a.tenant ? "same" : tenant === b.tenant ? "none" : tenant === d.tenant ? "only" : "long"}`);
      await page.context().close();
    }
    // 只在一家公司的人，沒有同名的
    await boss.goto(t.base);
    wrong.push(...await names(boss, "只有一家", "header .brand", `開放前測試公司 ${tag}`, null));
    // App 的登入只有一家，還是要和本人的其他家比
    const token = randomBytes(32).toString("base64url"), at = { tenant_id: a.tenant, account_id: a.ids[0]! };
    await k.f.add("devices", { ...at, token_hash: sha(token) });
    const r = await fetch(`${t.base}/api/desk/session`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    const ctx = await t.browser.newContext();
    await ctx.addCookies([{ name: "iv_session", value: /^iv_session=([^;]+)/.exec(r.headers.get("set-cookie")!)![1]!, url: t.base }]);
    const app = await ctx.newPage();
    app.setDefaultTimeout(8000);
    await app.addInitScript(BRIDGE);
    await app.goto(t.base);
    await app.locator("header .brand").waitFor();
    wrong.push(...await names(app, "App 裡", "header .brand", same, x));

    // 還沒同意：登入、選公司後停在 /agree
    const file = legalFile();
    await t.set("IV_FAKE_LEGAL", file.path);
    try {
      const top = "main > div:has(h1)";
      for (const [what, email, tenant, name, number] of cases) {
        const page = await into(email, tenant);
        await page.getByRole("button", { name: "不同意，登出" }).waitFor();
        assert.equal(new URL(page.url()).pathname, "/agree", what);
        wrong.push(...await names(page, `${what}，/agree`, top, name, number));
        await t.look(page, `before-open-agree-${tenant === a.tenant ? "same" : tenant === b.tenant ? "none" : tenant === d.tenant ? "only" : "long"}`);
        await page.context().close();
      }
      await app.goto(`${t.base}/agree`);
      await app.getByRole("heading", { level: 1 }).waitFor();
      wrong.push(...await names(app, "App 裡，/agree", top, same, x));
    } finally { await t.set("IV_FAKE_LEGAL", undefined); file.done(); }
    assert.deepEqual(wrong, []);
  });

  await step("12 網站圖示：每一頁都有，不用登入就拿得到 SVG", async () => {
    const r = await k.interview(c, { name: "看圖示的人", team: [lead] }), one = await k.f.candidate(tenant, job, "看圖示的應徵者", "icon@example.com"), { token } = await k.f.link(tenant, one, c.notice);
    const chief = await t.as(mail("admin")), out = await (await t.browser.newContext()).newPage(), icons = new Set<string>(), bad: string[] = [];
    chief.setDefaultTimeout(8000); out.setDefaultTimeout(8000);
    const look = async (page: Page, path: string) => {
      const status = (await page.goto(t.base + path))!.status(), icon = page.locator('link[rel="icon"]').first();
      if (status !== 200) return status;
      await icon.waitFor({ state: "attached" }).then(async () => { icons.add((await icon.getAttribute("href"))!); }, () => { bad.push(`${path} 沒有圖示`); });
      return status;
    };
    // 頁面從 app/ 自動找，新加的也會看到
    const ids: Record<string, string> = { jobs: job, candidates: r.candidate, closing: r.candidate, interviews: r.id, scores: r.id, c: token };
    const pages = under(/(^|\/)page(\.dev)?\.tsx$/).map((f) => `/${f.split("/").slice(1, -1).join("/")}`);
    assert.ok(pages.length >= 25, `只找到 ${pages.length} 頁`);
    for (const p of pages) {
      const path = p.replace("[job]", job).replace("[candidate]", r.candidate).replace(/\[\w+\]/, ids[p.split("/")[1]!] ?? "") + (p === "/dev/ask" ? `?job=${job}` : "");
      // 有的只給負責人，有的只給管理員
      const first = await look(boss, path);
      if (first !== 200 && (await look(chief, path)) !== 200) bad.push(`${path} 打不開：${first}`);
    }
    for (const path of ["/login", "/signup", "/legal", `/c/${token}`]) assert.equal(await look(out, path), 200, `${path} 沒登入`);
    assert.deepEqual(bad, []);
    assert.ok(icons.size > 0);
    for (const href of icons) {
      const res = await out.context().request.get(new URL(href, t.base).href, { maxRedirects: 0 });
      assert.deepEqual([res.status(), (res.headers()["content-type"] ?? "").split(";")[0]], [200, "image/svg+xml"], href);
      assert.match(await res.text(), /<svg[\s>]/);
    }
  });
  assert.deepEqual(failed, []);
}
export default strict(beforeOpen);
