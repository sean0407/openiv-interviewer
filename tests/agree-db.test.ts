// 誰同意了哪一版，資料庫這一層（CONTRACT.md「使用者的說明與條款」的「資料庫」）。檔案是 db/0018_agree.sql 與 db/rollback/0018_agree.sql。
// 不經過 core/ 與 app/，只用網站身分叫兩個函式。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { localDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { hasTable, V1, V2 } from "./agree-kit.ts";
import { leaveKit, NOBODY, script } from "./leave-kit.ts";
import { company, openPostgres } from "./quota-kit.ts";

let on: Db;
const k = leaveKit(() => on), { sys, run } = k;
before(async () => { on = await localDb(); });
after(() => on?.end());
const need = async (q: Query = sys) => assert.ok(await hasTable(q), "還沒有 db/0018_agree.sql");

const agree = (who: Who, kind: unknown, version: unknown) => run(who, (q) => q("select iv.agree($1, $2)", [kind, version]));
const said = (p: Promise<unknown>) => p.then(() => "好", codeOf);
const agreed = async (who: Who, user: string | null = V1, firm: string | null = V1) => (await run(who, (q) => q("select mine, company from iv.agreed($1, $2)", [user, firm]))).map((r) => `${r.mine} ${r.company}`);
const rows = (tenant: string) => sys("select account_id, kind, version, at from iv.agreements where tenant_id = $1 order by at, kind, version", [tenant]);

describe("iv.agreements", () => {
  test("只有這五欄；外鍵帶公司、有 RLS；網站身分一點權限都沒有", async () => {
    await need();
    assert.deepEqual((await sys("select column_name || ' ' || is_nullable as c from information_schema.columns where table_schema = 'iv' and table_name = 'agreements' order by 1")).map((r) => r.c), ["account_id NO", "at NO", "kind NO", "tenant_id NO", "version NO"]);
    const rules = (await sys("select contype::text || ' ' || pg_get_constraintdef(oid) as d from pg_constraint where conrelid = 'iv.agreements'::regclass and contype in ('p', 'f') order by 1")).map((r) => String(r.d));
    assert.ok(rules.includes("p PRIMARY KEY (tenant_id, account_id, kind, version)"), rules.join("\n"));
    assert.ok(rules.some((d) => /^f FOREIGN KEY \(tenant_id, account_id\) REFERENCES iv\.memberships\(tenant_id, account_id\) ON DELETE CASCADE/.test(d)), rules.join("\n"));
    assert.equal((await sys("select relrowsecurity as r from pg_class where oid = 'iv.agreements'::regclass"))[0]!.r, true);
    const c = await k.small();
    await agree(c.admin, "user", V1);
    for (const sql of ["select 1 from iv.agreements", "select at from iv.agreements", `insert into iv.agreements (tenant_id, account_id, kind, version) values ('${c.tenant}', '${c.admin.me}', 'company', '${V1}')`, "update iv.agreements set version = '2099-01-01'", "delete from iv.agreements"])
      await assert.rejects(run(c.admin, (q) => q(sql)), { code: "42501" }, sql);
  });

  test("兩個函式用擁有者的權限、固定 search_path，只開放給網站", async () => {
    await need();
    const f = await sys(`select p.oid::regprocedure::text as name, p.prosecdef as definer, p.provolatile as v, p.proconfig::text as path, has_function_privilege('iv_app', p.oid, 'execute') as app,
      has_function_privilege('iv_pay', p.oid, 'execute') or has_function_privilege('iv_ops', p.oid, 'execute') or has_function_privilege('iv_job', p.oid, 'execute') as others
      from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname in ('agree', 'agreed') order by p.proname`);
    assert.deepEqual(f.map((r) => ({ ...r })), [["iv.agree(text,text)", "v"], ["iv.agreed(text,text)", "s"]].map(([name, v]) => ({ name, definer: true, v, path: '{"search_path=pg_catalog, pg_temp"}', app: true, others: false })));
  });

  test("記的是自己、這家公司、現在的時間；稽核有一筆，寫得出是誰，沒有多的內容", async () => {
    await need();
    const c = await k.small(), from = Date.now();
    await agree(c.admin, "user", V1);
    await agree(c.admin, "company", V1);
    await agree(c.iv, "user", V1);
    const got = await rows(c.tenant);
    assert.deepEqual(got.map((r) => `${r.account_id} ${r.kind} ${r.version}`).sort(), [`${c.admin.me} company ${V1}`, `${c.admin.me} user ${V1}`, `${c.iv.me} user ${V1}`].sort());
    for (const r of got) assert.ok(Math.abs((r.at as Date).getTime() - from) < 60_000);
    const log = await sys("select actor, target, detail::text as d from iv.audit where tenant_id = $1 and action = 'agreements.insert' order by id", [c.tenant]);
    assert.deepEqual(log.map((r) => [r.actor, String(r.target).includes(r.actor as string), r.d]), [c.admin, c.admin, c.iv].map((w) => [w.me, true, '{"changed": []}']));
  });

  test("再同意同一版：不算錯、不多一筆、時間不變、稽核也不多", async () => {
    await need();
    const c = await k.small();
    await agree(c.iv, "user", V1);
    const was = await rows(c.tenant), logs = async () => (await sys("select 1 from iv.audit where tenant_id = $1 and action like 'agreements%'", [c.tenant])).length, n = await logs();
    await agree(c.iv, "user", V1);
    assert.deepEqual([await rows(c.tenant), await logs()], [was, n]);
  });

  test("誰不能記：沒身分、別家、停用的人、停權的公司；不是管理員不能代表公司；亂寫的種類與版本", async () => {
    await need();
    const c = await k.small(), b = await k.small();
    for (const who of [NOBODY, { me: c.iv.me, tenant: null }, { me: null, tenant: c.tenant }, { me: b.admin.me, tenant: c.tenant }]) {
      for (const kind of ["user", "company"]) assert.equal(await said(agree(who, kind, V1)), "forbidden");
      assert.deepEqual(await agreed(who), []);
    }
    for (const who of [c.lead, c.iv, c.onJob]) assert.equal(await said(agree(who, "company", V1)), "forbidden");
    for (const [kind, version] of [["both", V1], ["", V1], [null, V1], ["user", null], ["user", ""], ["user", "1"], ["user", "2026-1-5"], ["user", `${V1} `], ["user", `${V1}\n`], ["user", "x".repeat(5000)], ["company", "draft"]]) assert.equal(await said(agree(c.admin, kind, version)), "refused", `${kind} ${String(version).slice(0, 20)}`);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me]);
    assert.equal(await said(agree(c.iv, "user", V1)), "forbidden");
    assert.deepEqual(await agreed(c.iv), []);
    await sys("update iv.tenants set status = 'suspended' where id = $1", [c.tenant]);
    assert.equal(await said(agree(c.admin, "user", V1)), "forbidden");
    assert.deepEqual([await agreed(c.admin), (await rows(c.tenant)).length, (await rows(b.tenant)).length], [[], 0, 0]);
  });

  test("擁有者也不能改或刪；平常刪成員也不會把紀錄帶走", async () => {
    await need();
    const c = await k.small();
    await agree(c.iv, "user", V1);
    const was = await rows(c.tenant);
    for (const sql of ["update iv.agreements set version = '2099-01-01'", "update iv.agreements set at = now()", "delete from iv.agreements", "truncate iv.agreements", `delete from iv.memberships where tenant_id = '${c.tenant}' and account_id = '${c.iv.me}'`]) await assert.rejects(sys(sql), /./, sql);
    assert.deepEqual(await rows(c.tenant), was);
  });
});

describe("iv.agreed", () => {
  test("自己與公司各看各的：這一版、只有舊版、從來沒有", async () => {
    await need();
    const c = await k.small();
    assert.deepEqual(await agreed(c.iv), ["no no"]);
    await agree(c.admin, "user", V1);
    assert.deepEqual([await agreed(c.admin), await agreed(c.iv)], [["yes no"], ["no no"]], "代表自己不等於代表公司");
    await agree(c.admin, "company", V1);
    assert.deepEqual([await agreed(c.admin), await agreed(c.iv), await agreed(c.second)], [["yes yes"], ["no yes"], ["no yes"]]);
    await agree(c.iv, "user", V1);
    assert.deepEqual([await agreed(c.iv, V2, V1), await agreed(c.iv, V1, V2), await agreed(c.iv, V2, V2), await agreed(c.iv, null, null)], [["old yes"], ["yes old"], ["old old"], ["old old"]]);
    await agree(c.iv, "user", V2);
    assert.deepEqual([await agreed(c.iv, V2, V1), await agreed(c.iv, V1, V1)], [["yes yes"], ["yes yes"]]);
  });

  test("代表公司同意過的管理員降權或停用，公司那一份還算數；停用再恢復的人不用重來；別家不受影響", async () => {
    await need();
    const c = await k.small(), b = await k.small();
    await agree(c.admin, "company", V1);
    await agree(c.iv, "user", V1);
    await sys("update iv.memberships set is_admin = false where tenant_id = $1 and account_id = $2", [c.tenant, c.admin.me]);
    assert.deepEqual(await agreed(c.iv), ["yes yes"]);
    await sys("update iv.memberships set active = false where tenant_id = $1 and account_id = any($2)", [c.tenant, [c.admin.me, c.iv.me]]);
    await sys("update iv.memberships set active = true where tenant_id = $1 and account_id = $2", [c.tenant, c.iv.me]);
    assert.deepEqual([await agreed(c.iv), await agreed(b.iv), await agreed(b.admin)], [["yes yes"], ["no no"], ["no no"]]);
  });
});

test("公司真的刪除時，同意紀錄一起不見，也沒有留下是誰", async () => {
  await need();
  const c = await k.small(), b = await k.small();
  for (const x of [c, b]) { await agree(x.admin, "company", V1); for (const who of [x.admin, x.iv]) await agree(who, "user", V1); }
  await k.asks(c);
  await k.due(c);
  for (let i = 0; i < 20 && (await k.once()).more; i++);
  assert.equal(await k.status(c), "deleted");
  assert.deepEqual([(await rows(c.tenant)).length, (await rows(b.tenant)).length], [0, 3]);
  assert.deepEqual(await k.where([c.iv.me]), []);
});

test("回復檔拿掉表與函式，其他不變；再套用就能用", { timeout: 120_000 }, async () => {
  await need();
  const db = await localDb(), q: Query = (sql, params) => db.tx((x) => x(sql, params)), file = (f: string) => readFileSync(`db/${f}`, "utf8");
  const shape = async () => (await q(`select oid::regprocedure::text || md5(pg_get_functiondef(oid)) || coalesce(proacl::text, '') as v from pg_proc where pronamespace = 'iv'::regnamespace
    union all select relname || coalesce(relacl::text, '') from pg_class where relnamespace = 'iv'::regnamespace
    union all select tgrelid::regclass || tgname from pg_trigger where tgrelid::regclass::text like 'iv.%' and not tgisinternal order by 1`)).map((r) => r.v as string);
  try {
    const first = await shape(), mine = leaveKit(() => db), c = await mine.small();
    await mine.run(c.iv, (x) => x("select iv.agree('user', $1)", [V1]));
    await db.tx((x) => script(x, file("rollback/0018_agree.sql")));
    const back = await shape();
    assert.equal(await hasTable(q), false);
    assert.deepEqual(back.filter((v) => !first.includes(v)), [], "回復時改到別的東西");
    assert.ok(!back.some((v) => /agree/.test(v)), "還有留下來的");
    await db.tx((x) => script(x, file("0018_agree.sql")));
    assert.deepEqual(await shape(), first);
    await mine.run(c.iv, (x) => x("select iv.agree('user', $1)", [V1]));
  } finally { await db.end(); }
});

test("真的 Postgres：同一個人連按很多次、兩位管理員同時代表公司，都成功，每人每版一筆", { timeout: 120_000 }, async () => {
  await need();
  const pg = await openPostgres();
  try {
    const c = await company(pg.owner, 0), boss = await c.person({ is_admin: true }), go = (who: Who, kind: string) => [who, (q: Query) => q("select iv.agree($1, $2)", [kind, V1])] as [Who, (q: Query) => Promise<unknown>];
    const all = await pg.together([...Array.from({ length: 8 }, () => go(c.iv, "user")), ...Array.from({ length: 4 }, () => go(c.admin, "company")), ...Array.from({ length: 4 }, () => go(boss, "company"))]);
    assert.deepEqual(all.filter((r) => r.error).map((r) => r.error!.message), []);
    assert.deepEqual((await c.sys("select kind, count(*)::int as n from iv.agreements where tenant_id = $1 group by 1 order by 1", [c.tenant])).map((r) => `${r.kind} ${r.n}`), ["company 2", "user 1"]);
  } finally { await pg.close(); }
});
