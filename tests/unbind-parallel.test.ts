// 解除 Google 綁定和 App 換憑證同時發生。約定見 CONTRACT.md「解除 Google 綁定」。寫功能的人不能改這個檔。
// 檔名是 parallel，所以 tests/remote-verify.ts 也會在外部的 Postgres 上跑。其他的檢查在 tests/ops-unbind.test.ts。
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { as, type Db } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { deskCode, deskToken, deviceOwner } from "../core/live.ts";
import { act, begin, firm, openOps, type Firm, type World } from "./ops-kit.ts";
import { settle } from "./quota-kit.ts";

process.env.AUTH_SECRET = "k".repeat(32);
const kept = globalThis as unknown as { ivDb?: Promise<Db> };
let w: World;
before(async () => { w = await openOps(); }, { timeout: 60_000 });
after(() => w?.close());

type Who = Firm["iv"];
const key = (x: Who) => `${x.tenant}/${x.me}`;
const unbind = (x: Who) => act(w.sean, "member.unbind", key(x), "ops_unbind($1, $2, $3)", [key(x), false], "customer_request");
/** 第一次登入，綁上編的 Google 帳號。 */
async function bind(x: Who) {
  const email = (await w.sys("select email from iv.accounts where id = $1", [x.me]))[0]!.email;
  assert.equal((await as({ me: null, tenant: null }, (q) => q("select iv.sign_in($1, $2) as id", [email, `google-${randomUUID()}`]), w.app))[0]!.id, x.me);
}

/** 提交之前停住，直到 go()。 */
function stopped(db: Db) {
  let go!: () => void, got!: () => void;
  const gate = new Promise<void>((r) => { go = r; }), reached = new Promise<void>((r) => { got = r; });
  return { go, reached, db: { end: async () => {}, tx: (run) => db.tx(async (q) => { const r = await run(q); got(); await gate; return r; }) } as Db };
}
const stuck = async () => { for (let i = 0; !(await w.sys("select 1 from pg_locks where not granted")).length; i++) { assert.ok(i < 300, "第二個沒有等第一個"); await sleep(10); } };
function exchange(x: Who, on: Db) {
  const verifier = randomBytes(32).toString("base64url"), code = deskCode(x, createHash("sha256").update(verifier).digest("base64url"));
  kept.ivDb = Promise.resolve(on);
  return settle(deskToken(code, verifier));
}
test("App 換憑證和解除同時發生：不管誰先，舊的登入都換不到能用的憑證", { timeout: 60_000 }, async () => {
  const f = await firm(w);
  await bind(f.iv);
  // 換憑證先寫、還沒提交：解除要等它，等到之後一起作廢
  const a = stopped(w.app), got = exchange(f.iv, a.db);
  await a.reached;
  const off = unbind(f.iv); off.catch(() => {});
  try { await stuck(); } finally { a.go(); }
  await off;
  const { value } = await got;
  assert.ok(value, "先做的應該換得到");
  kept.ivDb = Promise.resolve(w.app);
  assert.equal(codeOf(await deviceOwner(`Bearer ${value.token}`).then(() => null, (e) => e)), "signed_out");
  // 解除先做、還沒提交：換憑證等到之後要被拒絕
  await bind(f.lead);
  const { run } = await begin(w.sean, "member.unbind", key(f.lead)), b = stopped(w.sean), first = b.db.tx((q) => q("select iv.ops_unbind($1, $2, false)", [run, key(f.lead)]));
  await b.reached;
  const late = exchange(f.lead, w.app);
  try { await stuck(); } finally { b.go(); }
  await first;
  assert.equal(codeOf((await late).error), "state");
  assert.deepEqual(await w.sys("select 1 from iv.devices where account_id = $1", [f.lead.me]), []);
});
