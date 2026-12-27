// 證明 Pages 的每個成員都能用。也是寫頁面測試的範例：自己開公司、自己加人，不依賴別的檔案。
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { ai, AiOff } from "../../core/ai.ts";
import { localDb, type Db } from "../../core/db.ts";
import { openCompany } from "../../core/tenants.ts";
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";

async function kit(t: Pages) {
  // db：擁有者身分，看得到所有公司；型別照原樣回來，錯誤帶著代碼
  const site: Db = { tx: (run) => run(t.db), end: async () => {} };
  const { tenant } = await openCompany(site, "頁面工具測試公司", [{ email: "boss@kit.test", name: "工具測試管理員", admin: true }, { email: "lead@kit.test", name: "工具測試負責人", hire: true }]);
  const [row] = await t.db("select name, created_at, (select count(*)::int from iv.tenants) as n from iv.tenants where id = $1", [tenant]);
  assert.equal(row!.name, "頁面工具測試公司");
  assert.ok(row!.created_at instanceof Date && row!.n >= 3);
  await assert.rejects(t.db("select * from iv.no_such_table"), { code: "42P01" });

  // as：不在登入頁清單上的人也能登入，而且網站真的看到剛才加的資料
  const lead = await t.as("lead@kit.test");
  assert.equal(new URL(lead.url()).pathname, "/");
  assert.equal(await lead.locator(".brand", { hasText: "頁面工具測試公司" }).count(), 1);
  await assert.rejects(t.as("nobody@kit.test"), /could not log in/);

  // look：三種寬度都有新的截圖
  const start = Date.now();
  await t.look(lead, "kit");
  for (const width of [320, 375, 1366]) assert.ok(statSync(`shots/kit-${width}.png`).mtimeMs >= start - 1000);

  // browser、base：沒登入的人
  const visitor = await (await t.browser.newContext()).newPage();
  await visitor.goto(t.base);
  assert.equal(new URL(visitor.url()).pathname, "/login");

  // answer：和網站同一個設定，每次呼叫重新讀；拿掉就等於 AI 失敗
  const on = await localDb();
  try {
    const { tenant, ids } = await openCompany(on, "替身測試", [{ email: "boss@kit.test", name: "管理員", admin: true }]);
    const ask = () => ai(on)!.ask({
      who: { me: ids[0]!, tenant }, purpose: "standard", system: "測試", material: [],
      schema: { json: { type: "object", properties: { n: { type: "number" } }, required: ["n"] }, parse: (v) => (v as { n: number }).n }
    });
    t.answer("standard", { n: 1 });
    assert.equal(await ask(), 1);
    t.answer("standard", { n: 2 });
    assert.equal(await ask(), 2);
    t.answer("standard", undefined);
    await assert.rejects(ask(), (e) => e instanceof AiOff && e.why === "failed");
  } finally {
    await on.end();
  }
}
export default strict(kit);
