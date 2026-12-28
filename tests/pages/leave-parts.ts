// 匯出整家公司的畫面：份數很多、公司不只一份、一個人佔好幾份、產生之後資料變了、舊分頁裡的舊檔。由 npm run test:pages 執行；其他畫面在 leave.ts。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import { FRESH, open, seal } from "../../core/token.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { openJob } from "./candidates.ts";
import { strict } from "../pages-strict.ts";

async function parts(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const tag = randomUUID().slice(0, 8), mail = `admin.${tag}@leave.test`;
  const name = `名字特別長的分份下載測試股份有限公司台灣北區分公司VeryLongEnglishCompanyNameWithoutAnySpaces ${tag}`;
  const { tenant, ids } = await openCompany(site, name, [{ email: mail, name: "公司管理員", admin: true }, { email: `lead.${tag}@leave.test`, name: "負責人", hire: true }]);
  const job = await openJob(t, tenant, ids[1]!, "門市主管（分份測試）");
  // 公司的部分超過一份；900 位應徵者；最後一位自己就要好幾份
  await t.db(`insert into iv.jobs (id, tenant_id, title, description, created_by) select gen_random_uuid(), $1::uuid, '職缺' || n, repeat('說', 19000), $2::uuid from generate_series(1, 70) n
    where set_config('app.me', $3, true) is not null and set_config('app.tenant', $4, true) is not null`, [tenant, ids[1], ids[1], tenant]);
  await t.db("insert into iv.candidates (tenant_id, job_id, name, email) select $1, $2, '分份測試' || n, 'p@example.com' from generate_series(1, 900) n", [tenant, job]);
  const big = (await t.db("insert into iv.candidates (tenant_id, job_id, name, email, created_at) values ($1, $2, '資料很多的人', 'p@example.com', now() + interval '1 hour') returning id", [tenant, job]))[0]!.id as string;
  const more = (n: number) => t.db("insert into iv.requests (tenant_id, candidate_id, kind, body, result, handled_by) select $1, $2, 'correct', repeat('字', 4000), repeat('字', 4000), $3 from generate_series(1, $4::int)", [tenant, big, ids[1], n]);
  await more(300);

  const box = (page: Page) => page.getByRole("region", { name: "匯出整家公司的資料" });
  const files = (page: Page) => box(page).getByRole("button", { name: /^下載第/ });
  const make = async (page: Page, what: string) => { await box(page).getByLabel(/^輸入公司名稱/).fill(name); await box(page).getByRole("button", { name: what }).click(); };
  const last = async () => (await t.db("select id, company, (select max(x) from unnest(parts) x)::int + company as parts from iv.leave_exports where tenant_id = $1 order by made_at desc limit 1", [tenant]))[0]!;

  // 瀏覽器會把 4xx 印成錯誤，所以用自己開的瀏覽器
  const own = await chromium.launch({ channel: "chrome" });
  try {
    const from = await t.as(mail), page = await (await own.newContext({ storageState: await from.context().storageState(), viewport: { width: 1366, height: 800 } })).newPage();
    await page.goto(`${t.base}/leave`);
    await make(page, "產生匯出檔");
    await files(page).first().waitFor();
    const e = await last(), labels = await files(page).allInnerTexts();
    assert.ok(e.company >= 2 && e.parts - e.company >= 20, JSON.stringify(e));
    assert.deepEqual(labels, Array.from({ length: e.parts }, (_, i) => `下載第 ${i + 1} 份，共 ${e.parts} 份${i < e.company ? "（公司）" : "（應徵者）"}`));
    const told = await box(page).innerText();
    assert.ok(told.includes(`第 1 到 ${e.company} 份是公司資料，第 ${e.company + 1} 到 ${e.parts} 份是應徵者`), told); assert.match(told, /一個人會分成連著的好幾份/);
    await t.look(page, "leave-parts");
    await t.look(page, "leave-parts", true);
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    assert.ok(await page.getByRole("button", { name: "登出" }).last().evaluate((b) => b.getBoundingClientRect().bottom <= innerHeight), "捲不到最下面");

    // 連線中斷：說明在按下的那一份旁邊，按鈕都還在，再按一次就好
    await page.route("**/leave/export", (r) => r.abort());
    await files(page).nth(4).click();
    const beside = box(page).getByRole("listitem").nth(4).getByRole("alert");
    await beside.filter({ hasText: "再試一次" }).waitFor();
    assert.equal(await files(page).count(), e.parts);
    await t.look(page, "leave-cut");
    await page.unroute("**/leave/export");
    await Promise.all([page.waitForEvent("download"), files(page).nth(4).click()]);
    await box(page).getByRole("button", { name: /^下載第 5 份.*已下載$/ }).waitFor();
    assert.equal(await box(page).getByRole("alert").count(), 0);

    // 另一個分頁停在這一次；這時資料變了
    const tab = await page.context().newPage();
    await tab.goto(`${t.base}/leave`);
    await files(tab).first().waitFor();
    await more(1);
    await files(page).last().click();
    const said = box(page).getByRole("alert").filter({ hasText: "資料有變" });
    await said.waitFor();
    assert.match(await said.innerText(), /重新產生/); assert.match(await said.innerText(), /已經下載的 1 份請不要和新的混在一起用/);
    assert.equal(await files(page).count(), 0, "這一次的檔接不起來，不能再讓人一份一份下載");
    assert.ok(await said.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), "說明在畫面外");
    assert.equal(await box(page).getByRole("button", { name: "重新產生" }).count(), 1);
    assert.equal(await box(page).getByRole("status").count(), 0, "上次的「已準備好」還留著，和說明相反");
    assert.doesNotMatch(await box(page).innerText(), /以前可以下載|請下載每一份/);
    await t.look(page, "leave-changed");
    await make(page, "重新產生");
    await files(page).first().waitFor();
    await box(page).getByRole("status").filter({ hasText: "已準備好" }).waitFor();
    assert.notEqual((await last()).id, e.id);
    await Promise.all([page.waitForEvent("download"), files(page).last().click()]);

    // 舊分頁：說得出是舊檔，按一下就換成最新的
    await files(tab).first().click();
    await box(tab).getByRole("alert").filter({ hasText: /舊檔，已經不能下載/ }).waitFor();
    assert.equal(await files(tab).count(), 0);
    await t.look(tab, "leave-old");
    await box(tab).getByRole("button", { name: "看最新的檔案" }).click();
    await files(tab).first().waitFor();
    await Promise.all([tab.waitForEvent("download"), files(tab).first().click()]);

    // 沒有剛登入時資料變了：重新產生要先重新登入，那裡有連結
    const secret = process.env.AUTH_SECRET;
    if (secret) {
      const mine = (await tab.context().cookies()).find((c) => open(c.value, secret))!;
      await tab.context().addCookies([{ ...mine, value: seal({ ...open(mine.value, secret)!, at: Date.now() - FRESH - 60_000 }, secret) }]);
      await tab.goto(`${t.base}/leave`);
      await more(1);
      await files(tab).last().click();
      await box(tab).getByRole("alert").filter({ hasText: "資料有變" }).waitFor();
      assert.match(await box(tab).innerText(), /重新產生要先重新登入/);
      assert.equal(await box(tab).getByRole("link", { name: "重新登入" }).count(), 1);
      await t.look(tab, "leave-changed-again");
    } else console.log("tests/pages/leave-parts.ts：沒有 AUTH_SECRET 環境變數，沒看「重新登入」的畫面");
  } finally { await own.close(); }
}

export default strict(parts);
