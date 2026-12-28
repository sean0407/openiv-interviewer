// 統編被取消的公司看到什麼、註冊時寄到哪裡（真瀏覽器）。由 npm run test:pages 執行。約定見 CONTRACT.md「統編被別人先註冊」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import type { Db } from "../../core/db.ts";
import { MESSAGES } from "../../core/errors.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { ENV } from "../pay-kit.ts";
import { codeIn, mailTo, taxId } from "../signup-kit.ts";
import { strict } from "../pages-strict.ts";

async function tax(t: Pages) {
  assert.ok((await t.db("select to_regclass('iv.tax_claims') is not null as ok"))[0]!.ok, "還沒有 db/0019_tax.sql");
  const site: Db = { tx: (run) => run(t.db), end: async () => {} }, tag = randomUUID().slice(0, 8), mail = (who: string) => `${who}.${tag}@tax.test`, number = taxId();
  const { tenant } = await openCompany(site, `統編測試公司 ${tag}`, [{ email: mail("admin"), name: "管理員", admin: true }, { email: mail("lead"), name: "負責人", hire: true }]);
  await t.db("update iv.tenants set tax_id = $2 where id = $1", [tenant, number]);
  await t.db("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', 3)", [tenant]);
  const said = (p: Page) => p.locator("main").getByText(MESSAGES.tax_id_lost!, { exact: false });
  const admin = await t.as(mail("admin")), lead = await t.as(mail("lead"));
  for (const [n, v] of Object.entries(ENV)) await t.set(n, v);
  try {
    await admin.goto(`${t.base}/pay`);
    const buys = () => admin.locator('main input[name="plan"]').count();
    assert.equal(await said(admin).count(), 0);
    assert.ok((await buys()) > 0, "前提：原本看得到方案");
    await t.db("update iv.tenants set tax_id = null where id = $1", [tenant]);
    await t.db("insert into iv.tax_claims (tenant_id, tax_id, reserved, email_hash) values ($1, $2, true, iv.hash('real@tax.test'))", [tenant, number]);

    // 管理員：每一頁都有同一句；付款頁沒有方案可選，剩幾場與紀錄還在
    await admin.goto(`${t.base}/pay`);
    assert.equal(await said(admin).count(), 1);
    assert.equal(await buys(), 0);
    await admin.getByRole("heading", { name: "剩 3 場" }).waitFor();
    await admin.getByRole("heading", { name: /^購買紀錄/ }).waitFor();
    await t.look(admin, "tax-lost-pay");
    await t.look(admin, "tax-lost-pay", true);
    await admin.goto(`${t.base}/members`);
    assert.equal(await said(admin).count(), 1);
    await t.look(admin, "tax-lost-members");
    // 其他人看不到，照常工作
    await lead.goto(t.base);
    assert.equal(await said(lead).count(), 0);
    await lead.getByRole("link", { name: "開新職缺" }).waitFor();
  } finally { for (const n of Object.keys(ENV)) await t.set(n, undefined); }

  // 別人來註冊：說的和已經註冊一樣；有設信箱才說寄到哪裡
  const dev = `${t.base}/signup/dev`;
  await fetch(dev, { method: "POST", body: JSON.stringify({ reset: true }) });
  try {
    for (const to of [undefined, "claims@example.com"]) {
      await t.set("CLAIM_EMAIL", to);
      const p = await (await t.browser.newContext({ viewport: { width: 375, height: 700 } })).newPage(), email = mailTo();
      await p.goto(`${t.base}/signup`);
      for (const [n, v] of Object.entries({ company: "虛構公司", tax: number, email, name: "王測試" })) await p.locator(`input[name="${n}"]:not([type=hidden])`).fill(v);
      await p.getByRole("button", { name: /驗證碼/ }).click();
      await p.waitForURL(`${t.base}/signup/code`);
      const { mails } = (await (await fetch(dev)).json()) as { mails: { to: string; text: string }[] };
      await p.locator('input[name="code"]').fill(codeIn(mails.filter((m) => m.to === email).at(-1)!.text));
      await p.getByRole("button", { name: /^確認/ }).click();
      const alert = p.getByRole("alert").filter({ hasText: MESSAGES.tax_id_taken! }).first();
      await alert.waitFor();
      const text = await p.locator("main").innerText();
      assert.equal(text.includes("claims@example.com"), !!to, to ? "沒有說寄到哪裡" : "沒設信箱卻說了");
      assert.doesNotMatch(text, /保留/);
      await t.look(p, `tax-taken-${to ? "claim" : "plain"}`);
    }
  } finally { await t.set("CLAIM_EMAIL", undefined); }
}
export default strict(tax);
