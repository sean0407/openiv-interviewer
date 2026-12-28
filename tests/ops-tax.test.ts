// 統編被別人先註冊（db/0019_tax.sql、scripts/ops.ts 的 tax-release 與 tax-set）。約定見 CONTRACT.md「統編被別人先註冊」。寫功能的人不能改 tests/ops*。
// 同時發生的在 tests/tax-parallel.test.ts；註冊頁說的話在 tests/signup-claim.test.ts；畫面在 tests/pages/tax.ts。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { as, type Db, type Query } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { view } from "../core/leave.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal, readJournal } from "../scripts/restore-journal.ts";
import { install, open, redo, SAY, shut } from "../scripts/restore.ts";
import { KEY, leaveKit } from "./leave-kit.ts";
import { act, begin, clean, failing, firm, log, openOps, order, paid, type Firm, type World } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";
import { mailTo, taxId } from "./signup-kit.ts";
import { LOST, taxKit } from "./tax-kit.ts";

let w: World, has = false;
before(async () => { w = await openOps(); await w.sys("grant iv_job to current_user with inherit false, set true"); has = (await w.sys("select to_regclass('iv.tax_claims') is not null as ok"))[0]!.ok; }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>, timeout = 60_000) => test(name, { timeout }, async () => { assert.ok(has, "還沒有 db/0019_tax.sql"); await f(); });
const t = taxKit(() => w), k = leaveKit(() => w.owner, () => w.app), { WHY } = t;
const credits = async (id: string) => (await w.sys("select kind, amount from iv.quota_ledger where tenant_id = $1", [id])).map((r) => `${r.kind} ${r.amount}`);
const text = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
/** 不能做：預覽和真的做說同一個原因，什麼都沒變。 */
async function refused(args: string[], code: string, secrets: string[] = []) {
  const was = await w.sys("select id, tax_id, status from iv.tenants order by id"), claims = await w.sys("select * from iv.tax_claims order by id");
  for (const yes of [[], ["--yes"]]) {
    const r = await t.run([...args, ...WHY, ...yes]);
    assert.deepEqual([r.exit, r.log.at(-1)![3]], [1, code], r.text);
    assert.ok(MESSAGES[code] && r.text.includes(MESSAGES[code]), `${code} 沒有句子`);
    assert.ok(!r.text.includes("--yes"), "做不到就不提示加 --yes");
    clean("拒絕時印的", r.text, secrets);
  }
  assert.deepEqual([await w.sys("select id, tax_id, status from iv.tenants order by id"), await w.sys("select * from iv.tax_claims order by id")], [was, claims]);
}

check("取消：先看再做；統編拿掉、保留；只有指定的 Email 開通得了，拿到自己的 3 場；做兩次不會動到真正的公司", async () => {
  const f = await firm(w, 3), a = await paid(w, f), real = mailTo(), args = ["tax-release", f.tenant, f.tax, real], secrets = [...f.secrets, real];
  const see = await t.run([...args, ...WHY]);
  assert.deepEqual([see.exit, await t.taxOf(f.tenant), see.log], [0, f.tax, [["tax.release", f.tenant, "customer_request", null], ["tax.release", f.tenant, null, "preview"]]], see.text);
  for (const need of ["--yes", f.tenant, "23", "保留", "不能購買"]) assert.ok(see.text.includes(need), `預覽沒有「${need}」`);
  const go = await t.run([...args, ...WHY, "--yes"]);
  assert.deepEqual([go.exit, await t.taxOf(f.tenant), go.log], [0, null, [["tax.release", f.tenant, "customer_request", null], ["tax.release", f.tenant, null, "done"]]], go.text);
  assert.deepEqual(await t.audits(f.tenant), LOST);
  assert.equal((await w.sys("select count(*)::int as n from iv.audit where tenant_id = $1 and action like 'tax_claims.%'", [f.tenant]))[0]!.n, 1, "新的表也要有稽核");
  clean("印出來的與紀錄", [see.text, go.text, await log(w), await w.sys("select action, target, detail from iv.audit where tenant_id = $1", [f.tenant])], secrets);
  assert.ok(!JSON.stringify(await w.sys("select * from iv.tax_claims")).includes(real), "Email 只能存雜湊");
  // 誰都搶不走：原本的管理員、第三者。說的話和一般已經註冊的一樣
  const [admin] = await w.sys("select email from iv.memberships where tenant_id = $1 and account_id = $2", [f.tenant, f.admin.me]);
  assert.deepEqual([await t.signUp(f.tax, admin!.email), await t.signUp(f.tax)], ["tax_id_taken", "tax_id_taken"]);
  await refused(args, "ops_same", secrets);
  // Email 打錯可以換；舊的就不行了
  const right = mailTo();
  await t.release(f.tenant, f.tax, right);
  assert.equal(await t.signUp(f.tax, real), "tax_id_taken");
  const same = await k.all(f.tenant);
  assert.equal(await t.signUp(f.tax, right), true);
  const owner = await t.holder(f.tax);
  assert.ok(owner && owner !== f.tenant);
  assert.deepEqual(await credits(owner), ["trial 3"]);
  // 真正的公司裡沒有任何原本那家的東西；原本那家也看不出對方來了沒
  clean("真正的公司", await k.all(owner), [f.tenant, f.name, f.admin.me, f.lead.me, a.no]);
  const now = await k.all(f.tenant);
  for (const x of [same, now]) delete x.tax_claims;
  assert.deepEqual(now, same, "真正的公司開通時，原本那家的資料或稽核變了");
  // 忘記做過了，又做一次
  await refused(["tax-release", f.tenant, f.tax, right], "tax_id_other", secrets);
  await refused(["tax-release", f.tenant, f.tax, mailTo()], "tax_id_other", secrets);
  assert.equal(await t.holder(f.tax), owner);
});

check("理由、錯字、少寫、打成別的識別：指令打錯不碰資料庫；Email 要真的能註冊", async () => {
  const f = await firm(w), no = (await paid(w, f)).no, mail = mailTo();
  for (const args of [["tax-release", f.tenant, f.tax], ["tax-release", f.tax, f.tax, mail], ["tax-release", no, f.tax, mail], ["tax-release", f.tenant, f.tax, "abc"], ["tax-release", f.tenant, "1234567", mail], ["tax-release", f.tenant, f.tax, mail, "x"], ["tax-set", f.tenant], ["tax-set", f.tax, taxId()], ["tax-set", f.tenant, taxId(), mail]]) {
    const r = await t.run([...args, ...WHY, "--yes"]);
    assert.deepEqual([r.exit, r.log], [2, []], args[0]);
  }
  for (const [cmd, bad] of [[["tax-release", f.tenant, f.tax, mail], "duplicate"], [["tax-set", f.tenant, taxId()], "abuse"], [["tax-set", f.tenant, taxId()], "王小明說的"]] as const) for (const more of [[], ["--reason", bad]]) {
    const r = await t.run([...cmd, ...more, "--yes"]);
    assert.deepEqual([r.exit, r.log.at(-1)![3]], [1, "reason_code"]);
    clean("理由錯的", [r.text, r.log], [mail, "王小明"]);
  }
  await refused(["tax-release", f.tenant, f.tax, "someone@gmail.com"], "free_email");
  await refused(["tax-release", f.tenant, f.tax, "a@b"], "bad_signup_email");
  await refused(["tax-release", f.tenant, taxId(), mail], "tax_id_other");
  await refused(["tax-release", randomUUID(), f.tax, mail], "not_found");
  await refused(["tax-set", f.tenant, "12345678"], "bad_tax_id");
  await refused(["tax-set", f.tenant, f.tax], "ops_same");
  assert.equal(await t.taxOf(f.tenant), f.tax);
});

check("原本那家：資料、成員、場次、面試、匯出、停止使用照常；不能購買，自己填統編也不行；只有管理員看得到說明。本來就沒有統編的公司照常買", async () => {
  const f = await firm(w, 5), old = await firm(w);
  await w.sys("update iv.tenants set tax_id = null where id = $1", [old.tenant]);
  await w.sys("update iv.pay_state set swept_at = now()");
  await t.buy(f); // 前提：之前可以買
  assert.equal(await t.lost(f.admin), false);
  const was = await k.all(f.tenant);
  await t.release(f.tenant, f.tax, mailTo());
  const now = await k.all(f.tenant);
  for (const x of [was, now]) for (const table of ["tenants", "audit", "tax_claims"]) delete x[table];
  assert.deepEqual(now, was);
  assert.equal((await w.sys("select status from iv.tenants where id = $1", [f.tenant]))[0]!.status, "active");
  assert.deepEqual([await t.lost(f.admin), await t.lost(f.lead), await t.lost(f.iv), await t.lost(old.admin)], [true, false, false, false]);
  for (const tax of [null, f.tax, taxId()]) await assert.rejects(t.buy(f, tax), /tax_id_lost|bad_tax_id/);
  await assert.rejects(t.buy(f, taxId()), /tax_id_lost/);
  assert.ok((await t.buy(old, taxId())).id);
  // 面試照常開始、停止使用照常要求與取消
  const { id } = await f.planned([f.iv]);
  await as(f.iv, (q) => q("select iv.start_interview($1, 'room')", [id]), w.app);
  await k.asks({ ...f, name: f.name });
  assert.ok((await as(f.admin, view, w.app))?.due_at);
  assert.match(MESSAGES.tax_id_lost!, /統一編號.*取消.*不能購買.*(證明文件).*聯絡/);
  assert.doesNotMatch(MESSAGES.tax_id_lost!, /別家|別人|真正|檢舉|申訴/, "不能透露有人來說這個統編是他的");
});

check("付款與發票：能退的照退，開好的發票和訂單一個字都不變；還沒開的不會自動開，也不擋別人的；退款後的作廢照常；拿回統編就接著開", async () => {
  const f = await firm(w), g = await firm(w), next = async () => (await as2("select order_id, work, tax_id from iv.pay_invoice_next(now())"))[0];
  const as2 = async (sql: string) => { await w.sys("update iv.pay_invoices set tried_at = null"); return w.sys(sql); };
  await w.sys("update iv.pay_invoices set status = 'issued', number = 'AB' || lpad((row_number)::text, 8, '0'), issued_at = now() from (select order_id as o, row_number() over () from iv.pay_invoices where status = 'todo') x where o = order_id");
  const issued = await paid(w, f), number = `CD${String(Date.now()).slice(-8)}`;
  await w.sys("update iv.pay_invoices set status = 'issued', number = $2, issued_at = now() where order_id = $1", [issued.id, number]);
  const waiting = await t.buy(f), was = await order(w, issued.id), bill = await w.sys("select * from iv.pay_invoices where order_id = $1", [issued.id]);
  await t.release(f.tenant, f.tax, mailTo());
  assert.deepEqual([await order(w, issued.id), await w.sys("select * from iv.pay_invoices where order_id = $1", [issued.id])], [was, bill]);
  // 取消之前就下單、之後才付款：場次給他，發票不能自動開到真正公司的統編上
  await w.sys("select iv.pay_paid($1, 2490, $2, '1', now())", [waiting.trade_no, `E${waiting.trade_no.slice(-10)}`]);
  assert.equal(await next(), undefined);
  const theirs = await paid(w, g);
  assert.deepEqual(await next(), { order_id: theirs.id, work: "issue", tax_id: g.tax });
  assert.ok((await w.sys("select trade_no from iv.pay_stuck(now() + interval '25 hours') where kind = 'invoice'")).some((r) => r.trade_no === waiting.trade_no), "停著的要有人看得到");
  await w.sys("update iv.pay_invoices set status = 'issued', number = $2, issued_at = now() where order_id = $1", [theirs.id, `EF${number.slice(2)}`]);
  // 退款：作廢用的是原本的發票與統編
  assert.equal((await t.run(["refund", issued.no, ...WHY, "--yes"])).exit, 0);
  await w.sys("update iv.pay_orders set status = 'refunded', refunded_at = now() where id = $1", [issued.id]);
  assert.deepEqual(await next(), { order_id: issued.id, work: "cancel", tax_id: f.tax });
  await w.sys("update iv.pay_invoices set status = 'void' where order_id = $1", [issued.id]);
  // 弄錯了，還給它：停著的就接著開
  await t.set(f.tenant, f.tax);
  assert.deepEqual(await next(), { order_id: waiting.id, work: "issue", tax_id: f.tax });
});

check("填錯的改正：換成對的就能買；舊號碼誰都能註冊；別家的、保留的不給；停權的也可以；用舊統編還沒開的發票停著", async () => {
  const f = await firm(w), g = await firm(w), h = await firm(w), right = taxId();
  const a = await paid(w, f);
  await w.sys("update iv.tenants set status = 'suspended' where id = $1", [f.tenant]);
  await refused(["tax-set", f.tenant, g.tax], "tax_id_held", [...g.secrets, g.tenant]);
  await t.release(h.tenant, h.tax, mailTo());
  await refused(["tax-set", f.tenant, h.tax], "tax_id_reserved", [...h.secrets, h.tenant]);
  await t.set(f.tenant, right);
  await w.sys("update iv.tenants set status = 'active' where id = $1", [f.tenant]);
  assert.deepEqual([await t.taxOf(f.tenant), await t.lost(f.admin), await t.audits(f.tenant), (await order(w, a.id)).tax_id], [right, false, LOST, f.tax]);
  assert.ok((await t.buy(f)).id);
  assert.equal((await w.sys("select iv.tax_held($1, $2) as yes", [f.tenant, f.tax]))[0]!.yes, true);
  assert.equal(await t.signUp(f.tax), true);
  // 有人在等的填錯：先 tax-release，再 tax-set 成對的，保留的還在
  const real = mailTo(), better = taxId();
  await t.release(f.tenant, right, real);
  await t.set(f.tenant, better);
  assert.deepEqual([await t.signUp(right), await t.signUp(right, real), await t.taxOf(f.tenant)], ["tax_id_taken", true, better]);
});

check("弄錯了要還原：對方還沒開通，直接還；開通了，先從對方拿掉再還。沒用過這個統編的公司拿不到", async () => {
  const f = await firm(w, 4), g = await firm(w), real = mailTo();
  await t.release(f.tenant, f.tax, real);
  await t.set(f.tenant, f.tax);
  assert.deepEqual([await t.taxOf(f.tenant), await t.lost(f.admin), await t.signUp(f.tax, real)], [f.tax, false, "tax_id_taken"]);
  await t.release(f.tenant, f.tax, real);
  assert.equal(await t.signUp(f.tax, real), true);
  const wrong = (await t.holder(f.tax))!, [admin] = await w.sys("select email from iv.memberships where tenant_id = $1 and account_id = $2", [f.tenant, f.admin.me]);
  await refused(["tax-set", f.tenant, f.tax], "tax_id_held");
  await t.release(wrong, f.tax, admin!.email);
  await refused(["tax-set", g.tenant, f.tax], "tax_id_reserved");
  await t.set(f.tenant, f.tax);
  assert.deepEqual([await t.taxOf(f.tenant), await t.taxOf(wrong), await t.signUp(f.tax, real)], [f.tax, null, "tax_id_taken"]);
  assert.equal((await w.sys("select count(*)::int as n from iv.tax_claims where tax_id = $1 and closed_at is null", [f.tax]))[0]!.n, 0);
});

check("刪除公司：正在等刪除的被取消統編，真正的公司照樣有試用；刪完之後保留還在，還能換 Email；開通後什麼都不留", async () => {
  const x = await k.full(), real = mailTo(), other = mailTo();
  await k.asks(x);
  await t.release(x.tenant, x.tax, real);
  assert.equal((await w.sys("select mark from iv.leavings where tenant_id = $1 and canceled_at is null", [x.tenant]))[0]!.mark, null, "留著比對值，真正的公司就沒有試用了");
  await k.due(x); while ((await k.once()).more);
  assert.equal(await k.status(x), "deleted");
  assert.deepEqual([await t.signUp(x.tax), await t.signUp(x.tax, x.admin.me + "@leave.test")], ["tax_id_taken", "tax_id_taken"]);
  await t.release(x.tenant, x.tax, other);
  assert.equal(await t.signUp(x.tax, real), "tax_id_taken");
  assert.equal(await t.signUp(x.tax, other), true);
  assert.equal((await k.counts(x.tenant)).tax_claims, 0);
  // 刪除中的不能動；改過統編的，刪完不留舊統編
  const y = await k.full();
  await t.set(y.tenant, taxId());
  await k.asks(y); await k.due(y);
  await w.sys("update iv.tenants set status = 'deleting' where id = $1", [y.tenant]);
  await refused(["tax-release", y.tenant, (await t.taxOf(y.tenant))!, real], "not_found");
  await refused(["tax-set", y.tenant, taxId()], "not_found");
  while ((await k.once()).more);
  await k.wiped(y);
});

check("提交時斷線：說得出做完了，再做一次不會重做；中途失敗就整個沒做", async () => {
  const f = await firm(w), real = mailTo(), args = ["tax-release", f.tenant, f.tax, real, ...WHY, "--yes"];
  const cut = await t.run(args, failing(w.sean, /ops_tax_release/));
  assert.deepEqual([cut.exit, await t.taxOf(f.tenant), cut.log.at(-1)![3]], [1, f.tax, "unavailable"]);
  const drop = await t.run(args, failing(w.sean, /ops_tax_release/, true));
  assert.deepEqual([drop.exit, await t.taxOf(f.tenant), drop.log.at(-1)![3]], [0, null, "done"], drop.text);
  clean("斷線時印的", [cut.text, drop.text], [...f.secrets, real]);
  assert.equal((await t.run(args)).exit, 1);
  assert.deepEqual(await t.audits(f.tenant), LOST);
  const back = await t.run(["tax-set", f.tenant, f.tax, ...WHY, "--yes"], failing(w.sean, /ops_tax_set/, true));
  assert.deepEqual([back.exit, await t.taxOf(f.tenant)], [0, f.tax], back.text);
});

check("資料庫自己擋：要有自己的紀錄、動作與對象一致、只用一次；網站身分看不到也叫不動", async () => {
  const f = await firm(w), g = await firm(w), mail = mailTo(), call = (run: string, x: Firm, on = w.sean) => on.tx((q) => q("select iv.ops_tax_release($1, $2, $3, $4)", [run, x.tenant, x.tax, mail]));
  const stop = await begin(w.sean, "company.stop", f.tenant), mine = await begin(w.sean, "tax.release", f.tenant), fix = await begin(w.sean, "tax.set", f.tenant);
  for (const [run, x, on] of [[randomUUID(), f, w.sean], [stop.run, f, w.sean], [fix.run, f, w.sean], [mine.run, g, w.sean], [mine.run, f, w.amy]] as const) await assert.rejects(call(run, x, on), /ops_run/);
  await assert.rejects(w.sean.tx((q) => q("select iv.ops_tax_set($1, $2, $3)", [mine.run, f.tenant, taxId()])), /ops_run/);
  await call(mine.run, f);
  await assert.rejects(call(mine.run, f), /ops_run/);
  for (const who of [f.admin, f.iv, { me: null, tenant: null }]) for (const sql of ["select * from iv.tax_claims", "delete from iv.tax_claims", "update iv.tenants set tax_id = null", "select iv.ops_tax_release(gen_random_uuid(), 'x', 'x', 'x')", "select iv.ops_tax_set(gen_random_uuid(), 'x', 'x')"])
    await assert.rejects(as(who, (q) => q(sql), w.app), { code: "42501" }, sql);
  const open = await w.sys("select oid::regprocedure::text as f from pg_proc where pronamespace = 'iv'::regnamespace and proname ~ 'tax' and (exists (select 1 from aclexplode(coalesce(proacl, acldefault('f', proowner))) where grantee = 0) or not coalesce(proconfig::text, '') ~ 'search_path=pg_catalog, pg_temp')");
  assert.deepEqual(open, []);
  const site = await w.sys("select proname from pg_proc where pronamespace = 'iv'::regnamespace and proname ~ 'tax' and has_function_privilege('iv_app', oid, 'execute')");
  assert.deepEqual(site.map((r) => r.proname), ["tax_lost"]);
});

/** 還原到取消之前的測試：f 拿到新的資料庫、它的查詢、補做。 */
async function restored(change: (note: () => Promise<unknown>) => Promise<void>, secrets: () => string[], look: (sys: Query, again: (yes?: boolean) => ReturnType<typeof redo>, to: Awaited<ReturnType<typeof openPostgres>>, file: string) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "iv-tax-")), dir = join(home, "copy"), file = join(home, "journal");
  try {
    await w.owner.tx(install);
    await w.owner.tx((q) => q("grant iv_journal to current_user with inherit false, set true"));
    const mine: Db = { end: async () => {}, tx: (run) => w.owner.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) };
    await journal(mine, file, "new");
    await backup(w.owner, dir);
    await change(() => journal(mine, file));
    await journal(mine, file);
    clean("紀錄檔", readFileSync(file, "utf8"), secrets());
    const to = await openPostgres();
    try {
      await restore(to.owner, dir, shut);
      const stopped = new Date(Date.now() - 120_000);
      await look((sql, params) => to.owner.tx((q) => q(sql, params)), (yes = true) => redo(to.owner, file, { stopped, damaged: null, yes, key: KEY }), to, file);
    } finally { await to.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}

check("還原到取消之前：補做又拿掉，誰都搶不走，列出來要人重新指定；還回去的不會又被拿掉；重跑不會再動", async () => {
  const f = await firm(w), back = await firm(w), typo = await firm(w), twice = await firm(w), gone = await k.full(), real = mailTo(), better = taxId(), last2 = taxId();
  await restored(async (note) => {
    await t.release(f.tenant, f.tax, real);
    await t.release(back.tenant, back.tax, real); await note(); await t.set(back.tenant, back.tax);
    await t.set(typo.tenant, better);
    // 拿掉一次、又改過兩次：紀錄檔有兩筆，補做只能動一次
    await t.release(twice.tenant, twice.tax, real); await t.set(twice.tenant, taxId()); await t.set(twice.tenant, last2);
    await t.release(gone.tenant, gone.tax, real); await note();
    await k.asks(gone); await k.due(gone); while ((await k.once()).more);
    assert.equal(await t.signUp(f.tax, real), true);
  }, () => [f.tax, back.tax, typo.tax, better, twice.tax, last2, gone.tax, real], async (sys, again, to, file) => {
    const tax = async (id: string) => (await sys("select tax_id from iv.tenants where id = $1", [id]))[0]!.tax_id;
    assert.equal(await tax(f.tenant), f.tax, "這個案例沒有還原到取消之前");
    const r = await again();
    assert.equal(r.done.tax_lost, 4);
    assert.deepEqual([await tax(f.tenant), await tax(back.tenant), await tax(typo.tenant)], [null, back.tax, null]);
    assert.deepEqual(r.problems.filter((p) => p.code === "tax_by_hand").map((p) => p.id).sort(), [f.tenant, typo.tenant, twice.tenant, gone.tenant].sort());
    assert.match(SAY.tax_by_hand!, /tax-release.*tax-set/);
    const token = randomUUID(), signUp = async (n: string, email: string) => {
      await sys("delete from iv.signups");
      await sys("insert into iv.signups (token_hash, code_hash, company, tax_id, email, name, created_at, passed) values (iv.hash($1), 'x', '虛構', $2, $3, '人', now(), true)", [token, n, email]);
      return sys("select iv.signup_open($1, $2) as trial", [token, KEY]).then((x) => x[0]!.trial, (e: Error) => e.message);
    };
    assert.deepEqual([await signUp(f.tax, real), await signUp(f.tax, mailTo()), await signUp(gone.tax, mailTo())], ["tax_id_taken", "tax_id_taken", "tax_id_taken"], "還沒重新指定之前誰都不行");
    // 關著的時候照工單重新做
    const ops = await to.login("ops_sean", "iv_ops"), on: Db = { end: async () => {}, tx: (run) => ops.db.tx(async (q) => { await q("set local role iv_ops"); return run(q); }) };
    await act(on, "tax.release", f.tenant, "ops_tax_release($1, $2, $3, $4)", [f.tenant, f.tax, real], "restored");
    await act(on, "tax.release", gone.tenant, "ops_tax_release($1, $2, $3, $4)", [gone.tenant, gone.tax, real], "restored");
    await act(on, "tax.set", typo.tenant, "ops_tax_set($1, $2, $3)", [typo.tenant, better], "restored");
    await act(on, "tax.release", twice.tenant, "ops_tax_release($1, $2, $3, $4)", [twice.tenant, twice.tax, real], "restored");
    await act(on, "tax.set", twice.tenant, "ops_tax_set($1, $2, $3)", [twice.tenant, last2], "restored");
    const last = await again();
    assert.deepEqual([last.done.tax_lost, last.problems, await tax(typo.tenant), await tax(f.tenant), await tax(twice.tenant)], [undefined, [], better, null, last2], "營運處理過的又被拿掉");
    assert.equal(await signUp(f.tax, real), true);
    await open(to.owner, null, file);
  });
}, 170_000);

check("還原的紀錄：指令印得出名稱；舊的 install 還裝著時說 old_install；紀錄檔只有公司代號、編號與有沒有保留", async () => {
  const f = await firm(w), home = mkdtempSync(join(tmpdir(), "iv-tax-old-")), file = join(home, "journal"), now = text("scripts/restore.sql");
  try {
    const old = now.split("\n").filter((l) => !l.includes("'tax_lost'")).join("\n");
    assert.notEqual(old, now, "scripts/restore.sql 還沒有 tax_lost");
    await w.owner.tx(install);
    await w.owner.tx((q) => q(`comment on schema iv_restore is '${createHash("sha256").update(old).digest("hex")}'`));
    await w.owner.tx((q) => q("grant iv_journal to current_user with inherit false, set true"));
    const mine: Db = { end: async () => {}, tx: (run) => w.owner.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) };
    await assert.rejects(journal(mine, file, "new"), /old_install/);
    assert.ok(!existsSync(file));
    await w.owner.tx(install);
    await journal(mine, file, "new");
    await t.release(f.tenant, f.tax, mailTo());
    await journal(mine, file);
    const [c] = await w.sys("select id from iv.tax_claims where tenant_id = $1", [f.tenant]);
    assert.deepEqual(readJournal(file)!.facts.filter((x) => x.kind === "tax_lost" && x.id.startsWith(f.tenant)).map((x) => x.id), [`${f.tenant}:${c!.id}:kept`]);
  } finally { rmSync(home, { recursive: true, force: true }); }
  for (const path of ["db/0019_tax.sql", "db/rollback/0019_tax.sql"]) assert.match(text(path).split("\n").filter((l) => l.startsWith("--")).join(), /restore\.ts install/, `${path} 開頭沒有說要重新 install`);
  assert.ok(text("tests/ops/RESTORE.md").includes("`tax_lost`"));
});

check("回復檔：做過任何一次就拒絕、什麼都不動；沒有就回到 0018 的樣子，還能再套用。套用不改任何一家公司", async () => {
  const to = await openPostgres(), run = (path: string) => to.owner.tx((q) => q(`do $file$ begin execute $body$${text(path)}$body$; end $file$`));
  const rules = async () => (await to.owner.tx((q) => q(`select oid::regprocedure::text || pg_get_functiondef(oid) || coalesce(proacl::text, '') as x from pg_proc where pronamespace = 'iv'::regnamespace
    union all select conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'iv'::regnamespace
    union all select tgrelid::regclass || tgname from pg_trigger where tgrelid::regclass::text like 'iv.%' and not tgisinternal order by 1`))).map((r) => r.x as string);
  try {
    const full = await rules();
    await run("db/rollback/0019_tax.sql");
    const plain = await rules();
    assert.ok(!plain.some((x) => /tax_claims|tax_lost|tax_held|tax\.release/.test(x)), "還有留下來的");
    const id = (await to.owner.tx((q) => q("insert into iv.tenants (name, tax_id) values ('虛構舊公司', $1) returning id", [taxId()])))[0]!.id, row = () => to.owner.tx((q) => q("select to_jsonb(t) as x from iv.tenants t where id = $1", [id])), was = await row();
    await run("db/0019_tax.sql");
    assert.deepEqual([await rules(), await row()], [full, was]);
    await run("db/rollback/0019_tax.sql"); assert.deepEqual(await rules(), plain); await run("db/0019_tax.sql");
    await to.owner.tx((q) => q("select iv.ops_begin('tax.set', null, 'other')"));
    await assert.rejects(run("db/rollback/0019_tax.sql"), /ops_log_exist/);
    assert.deepEqual(await rules(), full);
  } finally { await to.close(); }
});
