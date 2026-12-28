// 解除 Google 綁定（db/0017_unbind.sql、scripts/ops.ts 的 member-unbind）。約定見 CONTRACT.md「解除 Google 綁定」。寫功能的人不能改 tests/ops*。
// 網站那一邊（cookie、Google 登入、App 的代碼）在 tests/unbind-login.test.ts；同時發生的在 tests/unbind-parallel.test.ts。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { as, type Db } from "../core/db.ts";
import { MESSAGES } from "../core/errors.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal } from "../scripts/restore-journal.ts";
import { install, redo, shut } from "../scripts/restore.ts";
import { act, begin, clean, firm, log, openOps, part, type Firm, type World } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";

let w: World, has = false;
before(async () => { w = await openOps(); has = (await w.sys("select to_regprocedure('iv.ops_unbind(uuid, text, boolean)') is not null as ok"))[0]!.ok; }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>, timeout = 60_000) => test(name, { timeout }, async () => { assert.ok(has, "還沒有 db/0017_unbind.sql"); await f(); });

type Who = Firm["iv"];
const WHY = ["--reason", "customer_request"], key = (x: Who) => `${x.tenant}/${x.me}`;
const account = async (me: string) => (await w.sys("select google_sub, login_key, unbound_at from iv.accounts where id = $1", [me]))[0]!;
const emailOf = async (me: string) => (await w.sys("select email from iv.accounts where id = $1", [me]))[0]!.email as string;
const signIn = async (email: string, sub: string) => (await as({ me: null, tenant: null }, (q) => q("select iv.sign_in($1, $2) as id", [email, sub]), w.app))[0]!.id as string | null;
/** 第一次登入，綁上編的 Google 帳號。 */
async function bind(x: Who) { const sub = `google-${randomUUID()}`; assert.equal(await signIn(await emailOf(x.me), sub), x.me); return sub; }
const device = async (x: Who) => (await w.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3) returning id", [x.tenant, x.me, createHash("sha256").update(randomUUID()).digest("hex")]))[0]!.id as string;
const live = async (id: string) => (await w.sys("select revoked_at is null as yes from iv.devices where id = $1", [id]))[0]!.yes as boolean;
const join2 = async (f: Firm, me: string) => { await w.sys("insert into iv.memberships (tenant_id, account_id, email, name) values ($1, $2, $3, '兼任')", [f.tenant, me, await emailOf(me)]); return { tenant: f.tenant, me }; };
const unbind = (x: Who, all = false, on = w.sean) => act(on, "member.unbind", key(x), "ops_unbind($1, $2, $3)", [key(x), all], "customer_request");
const audits = (tenant: string) => w.sys("select actor, action, target, detail from iv.audit where tenant_id = $1 and action = 'memberships.unbind'", [tenant]);
async function run(args: string[]) {
  const { ops } = await part<{ ops: (a: string[], d: { on: Db; say: (l: string) => void }) => Promise<number> }>("scripts/ops.ts", "ops");
  const out: string[] = [], had = (await log(w)).length, exit = await ops(args, { on: w.sean, say: (l) => { out.push(l); } });
  return { exit, text: out.join("\n"), log: (await log(w)).slice(had).map((r) => [r.who, r.action, r.target, r.reason, r.code]) };
}
const pair = (x: Who, code: string) => [["ops_sean", "member.unbind", key(x), "customer_request", null], ["ops_sean", "member.unbind", key(x), null, code]];

check("指令：先看再做；綁定清掉、電腦登出、留下沒有個資的紀錄；再登入就綁新的 Google 帳號", async () => {
  const f = await firm(w), old = await bind(f.iv), other = await bind(f.lead), mac = await device(f.iv), theirs = await device(f.lead), email = await emailOf(f.iv.me);
  const secrets = [...f.secrets, old, email], was = await account(f.iv.me), member = await w.sys("select * from iv.memberships where tenant_id = $1 order by account_id", [f.tenant]);
  const see = await run(["member-unbind", f.tax, f.iv.me, ...WHY]);
  assert.deepEqual([see.exit, await account(f.iv.me), await live(mac), see.log], [0, was, true, pair(f.iv, "preview")], see.text);
  assert.ok(see.text.includes("--yes") && see.text.includes(f.iv.me));
  const go = await run(["member-unbind", f.tax, f.iv.me, ...WHY, "--yes"]);
  assert.deepEqual([go.exit, go.log], [0, pair(f.iv, "done")], go.text);
  const now = await account(f.iv.me);
  assert.equal(now.google_sub, null);
  assert.ok(now.login_key && now.login_key !== was.login_key && now.unbound_at instanceof Date);
  assert.equal(await live(mac), false);
  assert.deepEqual(await audits(f.tenant), [{ actor: null, action: "memberships.unbind", target: f.iv.me, detail: {} }]);
  clean("印出來的與紀錄", [see.text, go.text, await log(w), await w.sys("select action, target, detail from iv.audit where tenant_id = $1", [f.tenant])], secrets);
  // 別人、成員資格、權限都不動
  assert.deepEqual([(await account(f.lead.me)).google_sub, await live(theirs)], [other, true]);
  assert.deepEqual(await w.sys("select * from iv.memberships where tenant_id = $1 order by account_id", [f.tenant]), member);
  const again = await run(["member-unbind", f.tax, f.iv.me, ...WHY, "--yes"]);
  assert.equal(again.exit, 1);
  assert.ok(again.text.includes(MESSAGES.ops_same!));
  // 換一個 Google 帳號登入就綁上；舊的現在不行；換下來的可以綁到別人
  assert.equal(await signIn(email, "google-new"), f.iv.me);
  await assert.rejects(signIn(email, old), /rebind/);
  assert.equal(await signIn(await emailOf(f.other.me), old), f.other.me);
});

check("理由、錯字、少寫參數：和其他營運指令一樣", async () => {
  const f = await firm(w), sub = await bind(f.iv), at = ["member-unbind", f.tax, f.iv.me];
  for (const more of [[], ["--reason", "duplicate"], ["--reason", "本人換了帳號"]]) {
    const r = await run([...at, ...more, "--yes"]);
    assert.deepEqual([r.exit, r.log.at(-1)![4]], [1, "reason_code"]);
    assert.ok(!r.text.includes("本人換了帳號"));
  }
  for (const args of [["member-unbind", f.tax], [...at, "al"], [...at, "all", "x"], [...at, "--all"], ["member-unbind", f.tax, await emailOf(f.iv.me), "x"]]) {
    const r = await run([...args, ...WHY, "--yes"]);
    assert.deepEqual([r.exit, r.log], [2, []], args.join(" "));
  }
  assert.equal((await account(f.iv.me)).google_sub, sub);
});

check("不會跨公司：別家公司的人是 not_found；同一個人在兩家時要寫 all，寫了兩家都登出、都有稽核", async () => {
  const f = await firm(w), g = await firm(w), sub = await bind(g.iv), both = await join2(f, g.lead.me), shared = await bind(both), here = await device(both), there = await device(g.lead);
  const nothing = async (args: string[], code: string) => {
    for (const yes of [[], ["--yes"]]) {
      const r = await run([...args, ...WHY, ...yes]);
      assert.deepEqual([r.exit, r.log.at(-1)![4]], [1, code], r.text);
      assert.ok(MESSAGES[code] && r.text.includes(MESSAGES[code]), code);
      clean("拒絕時印的", r.text, [...g.secrets, g.tenant]);
    }
  };
  await nothing(["member-unbind", f.tax, g.iv.me], "not_found");
  await nothing(["member-unbind", f.tax, g.iv.me, "all"], "not_found");
  assert.equal((await account(g.iv.me)).google_sub, sub);
  await nothing(["member-unbind", f.tax, both.me], "unbind_shared");
  assert.match(MESSAGES.unbind_shared!, /別家公司.*all/);
  // 別家公司的成員資格停用了也算
  await w.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [g.tenant, both.me]);
  await nothing(["member-unbind", f.tax, both.me], "unbind_shared");
  await w.sys("update iv.memberships set active = true where tenant_id = $1 and account_id = $2", [g.tenant, both.me]);
  const again = await device(g.lead);
  assert.deepEqual([(await account(both.me)).google_sub, await live(here), await audits(f.tenant), await audits(g.tenant)], [shared, true, [], []]);
  const go = await run(["member-unbind", f.tax, both.me, "all", ...WHY, "--yes"]);
  assert.equal(go.exit, 0, go.text);
  assert.equal((await account(both.me)).google_sub, null);
  assert.deepEqual([await live(here), await live(there), await live(again)], [false, false, false]);
  assert.deepEqual([await audits(f.tenant), await audits(g.tenant)].map((x) => x.map((r) => r.target)), [[both.me], [both.me]]);
  // 只在一家的人寫 all 也可以
  assert.equal((await run(["member-unbind", g.tax, g.iv.me, "all", ...WHY, "--yes"])).exit, 0);
});

check("停用的成員、停權的公司可以；刪除中的公司不行", async () => {
  const f = await firm(w);
  await bind(f.iv); await bind(f.lead); const sub = await bind(f.other);
  await w.sys("update iv.memberships set active = false where tenant_id = $1 and account_id = $2", [f.tenant, f.iv.me]);
  await unbind(f.iv);
  await w.sys("update iv.tenants set status = 'suspended' where id = $1", [f.tenant]);
  await unbind(f.lead);
  assert.deepEqual([(await account(f.iv.me)).google_sub, (await account(f.lead.me)).google_sub], [null, null]);
  await w.sys("update iv.tenants set status = 'deleting' where id = $1", [f.tenant]);
  await assert.rejects(unbind(f.other), /not_found/);
  assert.equal((await account(f.other.me)).google_sub, sub);
});

check("資料庫自己擋：要先有自己的紀錄、同一次只能用一次、動作與對象要一樣；網站身分叫不動也改不了", async () => {
  const f = await firm(w), sub = await bind(f.iv), call = (run: string, x: Who, on = w.sean) => on.tx((q) => q("select iv.ops_unbind($1, $2, false)", [run, key(x)]));
  await assert.rejects(call(randomUUID(), f.iv), /ops_run/);
  const stop = await begin(w.sean, "member.stop", key(f.iv)), mine = await begin(w.sean, "member.unbind", key(f.iv));
  await assert.rejects(call(stop.run, f.iv), /ops_run/);
  await assert.rejects(call(mine.run, f.lead), /ops_run/);
  await assert.rejects(call(mine.run, f.iv, w.amy), /ops_run/);
  for (const who of [f.admin, f.iv, { me: null, tenant: null }]) for (const sql of ["select iv.ops_unbind(gen_random_uuid(), 'x', true)", "update iv.accounts set login_key = null", "update iv.accounts set google_sub = null", "select login_key from iv.accounts"])
    await assert.rejects(as(who, (q) => q(sql), w.app), { code: "42501" }, sql);
  assert.equal((await account(f.iv.me)).google_sub, sub);
  await call(mine.run, f.iv);
  await signIn(await emailOf(f.iv.me), sub);
  await assert.rejects(call(mine.run, f.iv), /ops_run/);
  assert.equal((await as(f.iv, (q) => q("select iv.login_key($1) as k", [f.iv.me]), w.app))[0]!.k, (await account(f.iv.me)).login_key);
});

check("還原之後：補做再解除一次，舊的 Google 帳號進不來；每個人的登入都失效", async () => {
  const home = mkdtempSync(join(tmpdir(), "iv-unbind-")), dir = join(home, "copy"), file = join(home, "journal");
  try {
    const f = await firm(w), old = await bind(f.iv), keep = await bind(f.lead), email = await emailOf(f.iv.me);
    await w.owner.tx(install);
    const reader = await w.login("journal_mac", "iv_journal"), mine: Db = { end: async () => {}, tx: (run) => reader.db.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) };
    await journal(mine, file, "new");
    await backup(w.owner, dir);
    await unbind(f.iv);
    const at = (await account(f.iv.me)).unbound_at as Date;
    await journal(mine, file);
    clean("紀錄檔", readFileSync(file, "utf8"), [...f.secrets, old, email]);
    const to = await openPostgres();
    try {
      await restore(to.owner, dir, shut);
      const see = async (me: string) => (await to.owner.tx((q) => q("select google_sub, login_key, unbound_at from iv.accounts where id = $1", [me])))[0]!;
      assert.equal((await see(f.iv.me)).google_sub, old, "這個案例沒有還原到解除之前");
      const asked = { stopped: new Date(), damaged: null, yes: true }, r = await redo(to.owner, file, asked);
      assert.equal(r.done.unbound, 1);
      const back = await see(f.iv.me), lead = await see(f.lead.me);
      assert.deepEqual([back.google_sub, (back.unbound_at as Date).getTime(), lead.google_sub, lead.unbound_at], [null, at.getTime(), keep, null]);
      assert.ok(back.login_key && lead.login_key && back.login_key !== lead.login_key, "登入沒有全部失效");
      assert.ok(!(await redo(to.owner, file, asked)).done.unbound, "重跑又解除一次");
    } finally { await to.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

check("還原的紀錄要重新 install：舊的還裝著時，journal 說 old_install、什麼都不寫，不會安靜地漏掉解除；裝好之後補得上", async () => {
  const text = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8"), home = mkdtempSync(join(tmpdir(), "iv-old-")), file = join(home, "journal"), w2 = await openOps();
  try {
    const sql = text("scripts/restore.sql");
    // 0017 之前裝的那一份：沒有解除這一種
    const old = sql.split("\n").filter((l) => !l.includes("'unbound'")).join("\n");
    assert.notEqual(old, sql);
    await w2.owner.tx((q) => q(old));
    const link = await w2.login("journal_mac", "iv_journal"), mine: Db = { end: async () => {}, tx: (run) => link.db.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) };
    const code = (how?: "new") => journal(mine, file, how).then(() => "記了", (e: Error) => e.message);
    assert.equal(await code("new"), "old_install");
    assert.ok(!existsSync(file), "拒絕了還是開了檔");
    await w2.owner.tx(install);
    assert.equal(await code("new"), "記了");
    const f = await firm(w2), had = readFileSync(file, "utf8");
    await w2.sys("update iv.accounts set google_sub = 'google-x' where id = $1", [f.iv.me]);
    await act(w2.sean, "member.unbind", key(f.iv), "ops_unbind($1, $2, $3)", [key(f.iv), false], "customer_request");
    // 之後 restore.sql 又改了、忘了再裝：註解裡是別的雜湊
    const mark = async (v: string) => w2.owner.tx((q) => q(`comment on schema iv_restore is '${v}'`));
    await mark(createHash("sha256").update(old).digest("hex"));
    assert.deepEqual([await code(), readFileSync(file, "utf8")], ["old_install", had]);
    await w2.owner.tx(install);
    assert.equal(await code(), "記了");
    assert.match(readFileSync(file, "utf8"), new RegExp(`"k":"unbound","id":"${f.iv.me}:`), "停著的那段時間解除的沒有補上");
    assert.equal((await w2.owner.tx((q) => q("select obj_description('iv_restore'::regnamespace) as v")))[0]!.v, createHash("sha256").update(sql).digest("hex"));
    assert.match(text("scripts/restore.ts"), /old_install: "[^"]*install/, "要說得出怎麼辦");
  } finally { await w2.close(); rmSync(home, { recursive: true, force: true }); }
  for (const path of ["db/0017_unbind.sql", "db/rollback/0017_unbind.sql"]) assert.match(text(path).split("\n").filter((l) => l.startsWith("--")).join(), /restore\.ts install/, `${path} 開頭沒有說要重新 install`);
});

check("回復檔：有解除過的紀錄就拒絕；沒有就回到 0016 的樣子，還能再套用", async () => {
  const text = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
  const to = await openPostgres(), run = (sql: string) => to.owner.tx((q) => q(`do $file$ begin execute $body$${sql}$body$; end $file$`));
  const has17 = async () => (await to.owner.tx((q) => q("select to_regprocedure('iv.ops_unbind(uuid, text, boolean)') is not null as f, exists (select 1 from information_schema.columns where table_schema = 'iv' and table_name = 'accounts' and column_name in ('login_key', 'unbound_at')) as c, 'customer_request' = any (iv.ops_reasons('member.unbind')) as r")))[0];
  try {
    await run(text("db/rollback/0017_unbind.sql"));
    assert.deepEqual(await has17(), { f: false, c: false, r: false });
    await run(text("db/0017_unbind.sql"));
    assert.deepEqual(await has17(), { f: true, c: true, r: true });
    await to.owner.tx((q) => q("select iv.ops_begin('member.unbind', null, 'other')"));
    await assert.rejects(run(text("db/rollback/0017_unbind.sql")), /ops_log_exist/);
    assert.deepEqual(await has17(), { f: true, c: true, r: true });
  } finally { await to.close(); }
});
