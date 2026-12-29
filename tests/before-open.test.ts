// 開放前檢查補的：選公司要的統編（iv.my_tax_ids）、應徵者的要求太長、登入過期的句子。約定見 CONTRACT.md「開放前檢查補的」。
// 畫面在 tests/pages/before-open.ts，同一個職缺重複加人在 candidates-twice-parallel.test.ts。寫功能的人不能改這個檔。
// 約定沒寫欄位名稱，以這裡為準：iv.my_tax_ids() → tenant_id, tax_id（沒有登記是 null）。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { submitRequest } from "../core/candidates.ts";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import { openCompany } from "../core/tenants.ts";
import { fixtures, shop } from "./candidates-kit.ts";
import { taxId } from "./signup-kit.ts";

let on: Db;
const sys: Query = (sql, params) => on.tx((q) => q(sql, params)), f = fixtures(sys);
before(async () => { on = await localDb(); });
after(() => on?.end());

describe("選公司：iv.my_tax_ids()", () => {
  const mine = async (who: Who) => Object.fromEntries((await as(who, (q) => q("select * from iv.my_tax_ids()"), on)).map((r) => { assert.deepEqual(Object.keys(r).sort(), ["tax_id", "tenant_id"], "只回這兩欄"); return [r.tenant_id, r.tax_id]; }));
  /** 同名的兩家，我都在；第三家沒有我。 */
  async function three() {
    const tag = randomUUID().slice(0, 8), me = { email: `me.${tag}@tax.test`, name: "兼任" }, name = `同名公司 ${tag}`, [x, z] = [taxId(), taxId()];
    const boss = (n: number) => ({ email: `boss${n}.${tag}@tax.test`, name: "管理員", admin: true });
    const a = await openCompany(on, name, [boss(1), me]), b = await openCompany(on, name, [boss(2), me]), c = await openCompany(on, name, [boss(3)]);
    for (const [t, n] of [[a, x], [c, z]] as const) await sys("update iv.tenants set tax_id = $2 where id = $1", [t.tenant, n]);
    return { a: a.tenant, b: b.tenant, c: c.tenant, x, z, me: a.ids[1]!, boss: c.ids[0]! };
  }
  test("只有我所在的公司，沒登記的是 null；選公司前後、切到哪一家都一樣；別人只看得到他的", async () => {
    const t = await three(), all = { [t.a]: t.x, [t.b]: null };
    for (const tenant of [null, t.a, t.b, t.c]) assert.deepEqual(await mine({ me: t.me, tenant }), all, "冒用沒有我的公司也不會多");
    assert.deepEqual(await mine({ me: t.boss, tenant: null }), { [t.c]: t.z });
  });
  test("沒有登入的、不存在的人都是空的；我被停用的、停權而我只是成員的公司不列", async () => {
    const t = await three();
    for (const who of [{ me: null, tenant: null }, { me: null, tenant: t.a }, { me: randomUUID(), tenant: t.a }]) assert.deepEqual(await mine(who), {});
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [t.a, t.me]);
    assert.deepEqual(await mine({ me: t.me, tenant: t.a }), { [t.b]: null });
    await sys("update iv.tenants set status = 'suspended' where id = $1", [t.b]);
    assert.deepEqual(await mine({ me: t.me, tenant: null }), {});
  });
  test("自己管理的公司，停權、正在刪除的也列（停止使用頁看得到幾家就有幾家）；刪完的、別人管理的不列；我被停用或不再是管理員就沒有", async () => {
    const t = await three(), who: Who = { me: t.me, tenant: null }, all = { [t.a]: t.x, [t.b]: null };
    const status = (id: string, v: string) => sys("update iv.tenants set status = $2 where id = $1", [id, v]), me = (id: string, set: string) => sys(`update iv.memberships set ${set} where tenant_id = $1 and account_id = $2`, [id, t.me]);
    for (const id of [t.a, t.b]) await me(id, "is_admin = true");
    await status(t.a, "suspended"); await status(t.c, "suspended");
    for (const tenant of [null, t.a, t.b, t.c]) assert.deepEqual(await mine({ me: t.me, tenant }), all, "停權，我管理");
    assert.deepEqual(await mine({ me: t.boss, tenant: null }), { [t.c]: t.z }, "別人只有他管理的");
    assert.deepEqual(await mine({ me: null, tenant: t.a }), {});
    const listed = (await as(who, (q) => q("select tenant_id from iv.leave_companies()"), on)).map((r) => r.tenant_id as string);
    assert.deepEqual(Object.keys(await mine(who)).sort(), listed.sort());
    await me(t.a, "active = false");
    assert.deepEqual(await mine(who), { [t.b]: null }, "我被停用");
    await me(t.a, "active = true, is_admin = false");
    assert.deepEqual(await mine(who), { [t.b]: null }, "停權，我只是成員");
    await me(t.a, "is_admin = true"); await status(t.a, "deleting");
    assert.deepEqual(await mine(who), all, "正在刪除");
    await status(t.a, "deleted");
    assert.deepEqual(await mine(who), { [t.b]: null }, "刪完了");
  });
  test("只有網站身分能叫；唯讀、固定 search_path", async () => {
    assert.deepEqual(await sys(`select p.provolatile as v, p.pronargs::int as n, p.proconfig::text as set, array(select r from unnest(array['iv_app', 'iv_pay', 'iv_job', 'iv_ops', 'public']) r where has_function_privilege(r, p.oid, 'execute')) as who
      from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname = 'my_tax_ids'`), [{ v: "s", n: 0, set: '{"search_path=pg_catalog, pg_temp"}', who: ["iv_app"] }]);
  });
});

test("應徵者的要求太長：說太長、最多 4,000 字，不說「請寫下你的要求」；沒寫照舊；都不留下半筆", async () => {
  const s = await shop(on), id = await f.candidate(s.tenant, s.job), { token } = await f.link(s.tenant, id, await f.notice(s.tenant));
  const why = (kind: string, body: string) => as({ me: null, tenant: null }, (q) => submitRequest(q, token, kind, body), on).then(() => "ok", codeOf);
  for (const [kind, body] of [["review", "字".repeat(4001)], ["correct", "😀".repeat(4001)], ["delete", "字".repeat(9000)]] as const) {
    const says = MESSAGES[await why(kind, body)] ?? "";
    assert.match(says, /太長/, kind); assert.match(says, /4,000/, kind); assert.doesNotMatch(says, /請寫下|履歷|AI/, kind);
  }
  for (const body of ["", " 　\n"]) assert.equal(await why("review", body), "empty_request");
  assert.match(MESSAGES.empty_request!, /請寫下你的要求/);
  assert.equal((await sys("select 1 from iv.requests where candidate_id = $1", [id])).length, 0);
  assert.equal(await why("review", "😀".repeat(4000)), "ok", "剛好 4,000 字可以");
});

test("登入過期：說沒有儲存、可以另開分頁登入再回來送出；不能開分頁時先複製、再重新登入", () => {
  assert.match(MESSAGES.signed_out!, /^登入已過期/);
  assert.match(MESSAGES.signed_out!, /沒有儲存/);
  assert.match(MESSAGES.signed_out!, /另開[^。]*分頁[^。]*登入[\s\S]*回來[\s\S]*送出/);
  // 桌面 App 沒有分頁
  assert.match(MESSAGES.signed_out!, /(?:不能|沒辦法|無法|開不了|沒有)[^。]*分頁[\s\S]*複製[\s\S]*重新登入/);
});
