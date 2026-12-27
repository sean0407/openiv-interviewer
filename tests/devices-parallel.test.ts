// 換裝置憑證和停用、停權、登出同時發生。真的 Postgres、多條連線、真的 core/live.ts。規則在 CONTRACT.md「登入的電腦」。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before } from "node:test";
import { as } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import * as h from "../core/hiring.ts";
import { deskCode, deskToken, deviceOwner } from "../core/live.ts";
import { sha } from "./candidates-kit.ts";
import { checks, hold, openPay, overlap, type Pg, type World } from "./pay-kit.ts";
import { settle } from "./quota-kit.ts";

process.env.AUTH_SECRET = "k".repeat(32);
const kept = globalThis as unknown as { ivDb?: unknown };
let pg: Pg;
before(async () => { pg = await openPay(); });
after(() => pg?.close());
const check = checks(() => pg);

type Who = World["c"]["iv"];
/** 用代碼換憑證，走指定的連線。 */
async function exchange(who: Who, on: unknown) {
  const verifier = randomBytes(32).toString("base64url"), code = deskCode(who, createHash("sha256").update(verifier).digest("base64url"));
  const was = kept.ivDb;
  kept.ivDb = Promise.resolve(on);
  try { return deskToken(code, verifier); } finally { kept.ivDb = was; }
}
const owns = (token: string) => { kept.ivDb = Promise.resolve(pg.app); return deviceOwner(`Bearer ${token}`); };
const version = async (w: World, who: Who) => (await w.sys("select version from iv.memberships where tenant_id = $1 and account_id = $2", [who.tenant, who.me]))[0]!.version;
const active = async (w: World, yes: boolean, on = pg.app) => { const v = await version(w, w.c.iv); return as(w.c.admin, (q) => h.editPerson(q, w.c.iv.me, v, false, false, yes), on); };
const left = (w: World) => w.sys("select 1 from iv.devices where tenant_id = $1 and account_id = $2 and revoked_at is null", [w.c.tenant, w.c.iv.me]);

check("正在停用、還沒提交，剛好換憑證：換不到；重新啟用後沒有漏掉的一張", async (w) => {
  const held = hold(pg.app, "none", w.c.tenant, /update iv\.memberships/);
  const [a, b] = await overlap(pg, held, active(w, false, held.db), () => exchange(w.c.iv, pg.app));
  assert.equal(a.error, undefined);
  assert.equal(codeOf(b.error), "state", "要說登入逾時，請再試一次");
  await active(w, true);
  assert.deepEqual(await left(w), []);
});

check("剛換到憑證、還沒提交，剛好停用：停用要等，那一張也一起作廢；重新啟用後不能用", async (w) => {
  const held = hold(pg.app, "none", w.c.tenant, /insert into iv\.devices/);
  const [a, b] = await overlap(pg, held, exchange(w.c.iv, held.db), () => active(w, false));
  assert.deepEqual([a.error, b.error], [undefined, undefined]);
  assert.deepEqual(await left(w), []);
  await active(w, true);
  assert.equal(codeOf((await settle(owns(a.value!.token))).error), "signed_out");
});

check("公司停權的兩種先後也一樣", async (w) => {
  const set = (to: string, on = pg.owner) => on.tx((q) => q("update iv.tenants set status = $2 where id = $1", [w.c.tenant, to]));
  const first = hold(pg.owner, "none", w.c.tenant, /update iv\.tenants/);
  const [, late] = await overlap(pg, first, set("suspended", first.db), () => exchange(w.c.iv, pg.app));
  assert.equal(codeOf(late.error), "state");
  await set("active");
  const second = hold(pg.app, "none", w.c.tenant, /insert into iv\.devices/);
  const [a, b] = await overlap(pg, second, exchange(w.c.iv, second.db), () => set("suspended"));
  assert.deepEqual([a.error, b.error], [undefined, undefined]);
  await set("active");
  assert.deepEqual(await left(w), []);
});

check("停用、啟用、換憑證、使用、登出全部擠在一起：沒有互相卡死；最後停用的話一張都不剩", async (w) => {
  const iv = w.c.iv;
  for (let round = 0; round < 12; round++) {
    const token = randomBytes(32).toString("base64url");
    const [d] = await w.sys("insert into iv.devices (tenant_id, account_id, token_hash, seen_at) values ($1, $2, $3, now() - interval '1 hour') returning id", [iv.tenant, iv.me, sha(token)]);
    const out = (who: Who) => as(who, (q) => q("select iv.sign_out_device($1)", [d!.id]), pg.app);
    const all = await Promise.all([exchange(iv, pg.app), active(w, false), owns(token), out(iv), out(w.c.admin), exchange(iv, pg.app), owns(token), active(w, false)].map((p) => settle<unknown>(p as Promise<unknown>)));
    for (const { error } of all) if (error) assert.ok(["state", "signed_out", "not_found", "changed"].includes(codeOf(error)), `${codeOf(error)}：${error.message}`);
    assert.deepEqual(await left(w), []);
    await active(w, true);
    assert.deepEqual(await left(w), []);
  }
});

check("營運先鎖公司、再停用成員，同時管理員在「成員」停用同一個人：先後都不會互相卡死，兩邊都成功或說得出是別人剛改過", async (w) => {
  const iv = w.c.iv;
  for (const first of ["ops", "admin"] as const) {
    await exchange(iv, pg.app);
    let go!: () => void, got!: () => void;
    const gate = new Promise<void>((f) => { go = f; }), reached = new Promise<void>((f) => { got = f; });
    // 和 0011 的 iv.ops_set_member 同一個順序：公司 → 成員。先做的那次停在兩個鎖中間，等管理員也卡住才往下
    const ops = (stop: boolean) => pg.owner.tx(async (q) => {
      await q("select 1 from iv.tenants where id = $1 for no key update", [iv.tenant]);
      if (stop) { got(); await gate; }
      await q("select 1 from iv.memberships where tenant_id = $1 and account_id = $2 for no key update", [iv.tenant, iv.me]);
      await q("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [iv.tenant, iv.me]);
    });
    const held = hold(pg.app, "none", iv.tenant, /update iv\.memberships/);
    const both = first === "ops" ? await overlap<unknown, unknown>(pg, { db: pg.owner, reached, go }, ops(true), () => active(w, false)) : await overlap<unknown, unknown>(pg, held, active(w, false, held.db), () => ops(false));
    const [a, b] = both.map(({ error }) => error && codeOf(error));
    assert.equal(a, undefined, "先到的要成功");
    assert.ok(b === undefined || b === "changed", `後到的：${b}`);
    assert.deepEqual(await left(w), []);
    await active(w, true);
    assert.deepEqual(await left(w), []);
  }
});
