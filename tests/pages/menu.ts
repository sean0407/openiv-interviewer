// 管理員沒加入任何職缺，但被指派面試某位應徵者：主選單要有「應徵者」。
import assert from "node:assert/strict";
import type { Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function menu(t: Pages) {
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const { tenant, ids } = await openCompany(site, "選單測試公司", [{ email: "boss@menu.test", name: "選單管理員", admin: true }, { email: "lead@menu.test", name: "選單負責人", hire: true }]);
  const lead = await t.as("lead@menu.test");
  await lead.goto(`${t.base}/jobs/new`);
  await lead.getByLabel("職缺名稱").fill("測試職缺");
  await lead.getByRole("button", { name: "建立職缺" }).click();
  await lead.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = lead.url().split("/").at(-1);

  const boss = await t.as("boss@menu.test");
  const items = () => boss.getByRole("navigation", { name: "主選單" }).getByRole("link").allTextContents();
  assert.deepEqual(await items(), [
    "職缺",
    "成員",
    "購買場次",
    "告知頁"
  ]);
  const [c] = await t.db("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, '測試應徵者', 'someone@example.com') returning id", [tenant, job]);
  await t.db("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [tenant, c!.id, ids[0]]);
  await boss.reload();
  assert.deepEqual(await items(), [
    "職缺",
    "應徵者",
    "面試",
    "成員",
    "購買場次",
    "告知頁"
  ]);
  await t.look(boss, "menu-assigned");
}
export default strict(menu);
