// 還原之後要有人判斷的（scripts/restore*）：從什麼時候開始壞、哪些要做、紀錄檔壞了怎麼接、連錯資料庫、時間打錯。約定見 tests/ops/RESTORE.md。
// 真的 Postgres。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { submitRequest, withdrawFor } from "../core/candidates.ts";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Db, type Query } from "../core/db.ts";
import { setStatus } from "../core/hiring.ts";
import { endInterview, startInterview } from "../core/quota.ts";
import { decide, install, main, open, redo, SAY, shut } from "../scripts/restore.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal, keyOf, readJournal, split } from "../scripts/restore-journal.ts";
import { fixtures } from "./candidates-kit.ts";
import { act, asOps, clean, firm, openOps, paid, type Firm, type Pg, type World } from "./ops-kit.ts";
import { openPostgres } from "./quota-kit.ts";

const T = { timeout: 170_000 }, nobody = { me: null, tenant: null };
let w: World, home: string, reader: Db, n = 0;
const asJournal = (on: Db): Db => ({ end: async () => {}, tx: (run) => on.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) });
const reads = async (on: Db) => { await on.tx((q) => q("grant iv_journal to current_user with inherit false, set true")); return asJournal(on); };
before(async () => { w = await openOps(); home = mkdtempSync(join(tmpdir(), "iv-decide-")); await w.owner.tx(install); reader = await reads(w.owner); }, T);
after(async () => { await w?.close(); if (home) rmSync(home, { recursive: true, force: true }); });
const path = (x: string) => join(home, `${x}${++n}`);
async function fresh(f: (to: Pg) => Promise<void>) { const to = await openPostgres(); try { await f(to); } finally { await to.close(); } }
const stopped = () => new Date(Date.now() - 120_000), keys = (x: { kind: string; id: string }[]) => x.map(keyOf).sort();
/** 現在，並確定之後做的事時間一定比較晚。 */
const mark = async () => { const at = new Date(); await sleep(20); return at; };
/** 用指令執行，連到這個資料庫；host 是網址上寫的主機。 */
const HOST = "branch.example.com";
async function cli(to: Pg, file: string, args: string[], host = HOST) {
  const out: string[] = [], was = { ...process.env }, same: Db = { tx: (f) => to.owner.tx(f), end: async () => {} };
  try {
    process.env.JOURNAL_FILE = file; process.env.RESTORE_DATABASE_URL = `postgres://boss:test-only-secret@${host}/iv?sslmode=require`;
    const exit = await main(args, (x) => { out.push(x); }, async (name) => (name === "JOURNAL_DATABASE_URL" ? await reads(to.owner) : same));
    clean("印出來的", out, ["test-only", "boss", "postgres://", "sslmode"]);
    return { exit, text: out.join("\n"), out };
  } finally { process.env = was; }
}
/** 暫存檔與鎖都不能留下。 */
const leftover = (file: string, what?: string) => assert.deepEqual(readdirSync(home).filter((x) => x.startsWith(`${file.split("/").at(-1)}.`) && /\.(next|lock)$/.test(x)), [], what);
const usable = async (to: Pg) => (await to.owner.tx((q) => q("select has_schema_privilege('iv_app', 'iv', 'usage') as x")))[0]!.x as boolean;

test("誤操作：沒說從什麼時候開始壞就不做；那之後的逐項決定，沒決定完什麼都不改、也不能開放；放寬不採信；決定留著，中斷不用重填，下一次出事也記得", T, async () => {
  w.need();
  const f = await firm(w, 20), g = await firm(w), [ok, del, shutBy, lone, quit, wish, twice] = await Promise.all(Array.from({ length: 7 }, () => f.planned())), { me } = await f.person(), file = path("journal"), dir = path("copy");
  const p = { ok: ok!, del: del!, shutBy: shutBy!, lone: lone!, quit: quit!, wish: wish!, twice: twice! }, kit = fixtures(w.sys), notice = (await w.sys("select id from iv.notices where tenant_id = $1", [f.tenant]))[0]!.id as string;
  await as(f.iv, (q) => startInterview(q, p.lone.id, "room"), w.app);
  const { token } = await kit.link(f.tenant, p.wish.candidate, notice), close = (id: string) => as(f.lead, (q) => closeCandidates(q, [id], []), w.app);
  await journal(reader, file, "new");
  await backup(w.owner, dir);
  // 備份之後、開始壞之前：正常的決定
  await close(p.ok.candidate);
  await act(w.sean, "company.stop", g.tenant, "ops_set_company($1, $2, $3)", [g.tenant, false]);
  await journal(reader, file);
  const damaged = await mark();
  // 開始壞之後：誤刪、誤結案（時間還被腳本改到很早）、誤停用、把停權改回來；也有真的撤回與要求
  await close(p.del.candidate); await as(f.lead, (q) => deleteCandidate(q, p.del.candidate, "林測試"), w.app);
  await close(p.shutBy.candidate); await w.sys("update iv.closings set closed_at = now() - interval '45 days' where candidate_id = $1", [p.shutBy.candidate]);
  await w.sys("update iv.candidates set status = 'disabled' where id = $1", [p.shutBy.candidate]);
  await as(f.admin, (q) => q("update iv.memberships set active = false where account_id = $1", [me]), w.app);
  await act(w.sean, "company.start", g.tenant, "ops_set_company($1, $2, $3)", [g.tenant, true]);
  await as(f.iv, (q) => endInterview(q, p.lone.id), w.app); await as(f.lead, (q) => setStatus(q, f.job, "closed"), w.app);
  for (const x of [p.quit, p.twice]) await as(f.lead, (q) => withdrawFor(q, x.candidate, "transcript"), w.app);
  const ask = await as(nobody, (q) => submitRequest(q, token, "delete", ""), w.app) as unknown as string;
  await journal(reader, file);

  const item = { del: `deleted:${p.del.candidate}`, closed: `closed:${p.shutBy.candidate}`, off: `disabled:${p.shutBy.candidate}`, member: `member:${f.tenant}:${me}`, ended: `ended:${p.lone.id}`, job: `job_closed:${f.job}`,
    quit: `withdrawn:${p.quit.candidate}:transcript`, twice: `withdrawn:${p.twice.candidate}:transcript`, ask: `request:${ask}:${p.wish.candidate}:delete` };
  const todo = [item.del, item.closed, item.off, item.member, item.ended, item.job], auto = [item.quit, item.twice, item.ask];
  // 結案會把那場面試一起結束，也是一項
  const byClose = [`ended:${p.shutBy.id}`], when = ["--stopped", stopped().toISOString()];
  await fresh(async (to) => {
    const sys: Query = (sql, params) => to.owner.tx((q) => q(sql, params));
    const state = async () => JSON.stringify(await sys(`select (select json_agg(x order by x::text) from (select id, status from iv.candidates) x) as c, (select json_agg(x order by x::text) from (select id, status from iv.interviews) x) as i, (select count(*)::int from iv.consents) as s,
      (select count(*)::int from iv.requests) as r, (select json_agg(x order by x::text) from (select account_id, active from iv.memberships) x) as m, (select json_agg(x order by x::text) from (select id, status from iv.tenants) x) as t, (select count(*)::int from iv.devices where revoked_at is null) as d`));
    await restore(to.owner, dir, shut);
    // 停止時間在兩分鐘前，開始壞在幾秒前：用現在當停止時間，只看紀錄缺一段以外的事
    const ask2 = { stopped: new Date(), damaged }, time = ["--stopped", new Date().toISOString(), "--damaged", damaged.toISOString()];
    assert.equal((await cli(to, file, ["redo", ...when, "--yes", HOST])).exit, 2, "沒說從什麼時候開始壞，要停下來");
    const was = await state();
    for (const yes of [false, true]) {
      const r = await redo(to.owner, file, { ...ask2, yes });
      assert.deepEqual(keys(r.todo), [...todo, ...byClose].sort());
      assert.deepEqual([keys(r.auto), keys(r.ignored), r.applied], [auto.sort(), [`company:${g.tenant}`], false]);
      assert.equal(await state(), was, "還沒決定完就改了資料");
    }
    const see = await cli(to, file, ["redo", ...time, "--yes", HOST]);
    assert.equal(see.exit, 1);
    for (const x of [...todo, ...byClose]) assert.ok(see.text.includes(`要決定 ${x}`), x);
    for (const x of auto) assert.ok(see.text.includes(`會照做 ${x}`), x);
    assert.match(see.text, /undecided/);
    for (const reason of [null, "verified"]) await assert.rejects(open(to.owner, reason, file), /no_redo/, "沒決定完，寫理由也不能開");

    // 打錯、沒理由、把撤回和別的混在一起
    for (const a of [["no", item.del], ["maybe", item.del, "--reason", "x"], ["no", "--reason", "x"]]) assert.equal((await cli(to, file, ["decide", ...a])).exit, 2);
    for (const [a, why] of [[["no", item.del.slice(0, -1), "--reason", "verified"], /bad_item/], [["no", item.del, "--reason", "找 ming@example.com"], /bad_reason/], [["no", item.del, item.quit, "--reason", "verified"], /separate_reason/]] as const) {
      const r = await cli(to, file, ["decide", ...a]);
      assert.equal(r.exit, 1); assert.match(r.text, why);
    }
    // 不結案的，到期停用不用再說
    await decide(to.owner, file, "no", [item.del, item.closed, item.member, item.ended, ...byClose], "our_error");
    await decide(to.owner, file, "yes", [item.twice], "customer_request");
    await decide(to.owner, file, "no", [item.twice], "other");
    const half = await redo(to.owner, file, { ...ask2, yes: true });
    assert.deepEqual([keys(half.todo), half.applied], [[item.job], false], "決定過的不能再問一次");
    await decide(to.owner, file, "yes", [item.job], "verified");
    const done = await redo(to.owner, file, { ...ask2, yes: true });
    assert.deepEqual([done.applied, done.todo, keys(done.auto)], [true, [], [item.quit, item.ask].sort()]);
    const status = async (t: string, id: string) => (await sys(`select status from iv.${t} where id = $1`, [id]))[0]?.status;
    assert.deepEqual([await status("candidates", p.del.candidate), await status("candidates", p.shutBy.candidate), await status("interviews", p.lone.id), await status("interviews", p.shutBy.id)], ["active", "active", "live", "planned"], "誤操作又做了一次");
    assert.equal((await sys("select active from iv.memberships where account_id = $1", [me]))[0]!.active, true);
    assert.deepEqual([await status("candidates", p.ok.candidate), await status("tenants", g.tenant), await status("jobs", f.job)], ["closed", "suspended", "closed"], "開始壞之前的，或說要做的，沒有做");
    const agreed = async (id: string) => (await sys("select iv.consented($1, 'transcript') as x", [id]))[0]!.x;
    assert.deepEqual([await agreed(p.quit.candidate), await agreed(p.twice.candidate)], [false, true]);
    assert.equal((await sys("select 1 from iv.requests where candidate_id = $1 and handled_by is null", [p.wish.candidate])).length, 1);
    // 誰決定的、為什麼，查得到；已經做了就不能說不做，也不能改說別的時間
    assert.deepEqual((await sys("select reason, detail ->> 'how' as how from iv_restore.log where action = 'decide' order by id")).map((r) => [r.how, r.reason]), [["no", "our_error"], ["yes", "customer_request"], ["no", "other"], ["yes", "verified"]]);
    await assert.rejects(decide(to.owner, file, "no", [item.quit], "verified"), /already_redone/);
    for (const other of [null, new Date(damaged.getTime() - 1000)]) await assert.rejects(redo(to.owner, file, { ...ask2, damaged: other, yes: true }), /damaged_changed/);
    // 改主意要做：再決定一次，要再補做才能開
    await decide(to.owner, file, "yes", [item.member], "verified");
    await assert.rejects(open(to.owner, "verified", file), /no_redo/);
    await redo(to.owner, file, { ...ask2, yes: true });
    assert.equal((await sys("select active from iv.memberships where account_id = $1", [me]))[0]!.active, false);
    // 下一次出事：說過不做的不能又被當成要補，說要做的要留著
    const next = async () => split(readJournal(file)!, new Date(Date.now() + 1000)).sure.map(keyOf);
    const check = (now: string[], what: string) => {
      for (const x of [item.del, item.closed, item.off, item.ended, item.twice]) assert.ok(!now.includes(x), `${what}：${x}`);
      for (const x of [item.job, item.quit, item.member, `closed:${p.ok.candidate}`]) assert.ok(now.includes(x), `${what}：${x} 不見了`);
    };
    check(await next(), "補做完");
    await open(to.owner, "verified", file);
    await journal(await reads(to.owner), file);
    check(await next(), "開放後");
    // 第二次出事：上一次說不做的，不能拿來用。Neon 的分支會帶著上一次的 iv_restore.log
    const dir2 = path("copy"), again = `closed:${p.del.candidate}`;
    await backup(to.owner, dir2);
    const second = await mark();
    await as(f.lead, (q) => closeCandidates(q, [p.del.candidate], []), to.app);
    await journal(await reads(to.owner), file);
    await fresh(async (next) => {
      await restore(next.owner, dir2, async (q) => { await install(q); await q("insert into iv_restore.log (action, reason, detail) values ('decide', 'verified', $1::jsonb), ('open', null, '{}')", [JSON.stringify({ how: "no", items: [again] })]); });
      await next.owner.tx(shut);
      const r = await redo(next.owner, file, { stopped: new Date(), damaged: second, yes: true });
      assert.deepEqual([keys(r.todo).includes(again), r.applied], [true, false], "拿上一次出事的決定來用");
      assert.ok(!keys(r.todo).includes(item.del), "上一次說過不做的又列出來了");
    });
  });
});

test("開始壞之前的決定不能說不做；還原得太晚、時間前後顛倒都擋下來", T, async () => {
  w.need();
  const f = await firm(w), a = await f.planned(), file = path("journal"), dir = path("copy"), late = path("copy");
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await as(f.lead, (q) => closeCandidates(q, [a.candidate], []), w.app);
  await journal(reader, file);
  const damaged = await mark();
  await as(f.lead, (q) => deleteCandidate(q, a.candidate, "林測試"), w.app);
  await backup(w.owner, late);
  await fresh(async (to) => {
    await restore(to.owner, dir, shut);
    await decide(to.owner, file, "no", [`closed:${a.candidate}`], "verified");
    const r = await redo(to.owner, file, { stopped: new Date(), damaged, yes: true });
    assert.deepEqual([r.applied, r.todo.map((x) => [keyOf(x), x.early])], [false, [[`closed:${a.candidate}`, true]]]);
    await assert.rejects(redo(to.owner, file, { stopped: new Date(damaged.getTime() - 1), damaged }), /bad_damaged/);
  });
  await fresh(async (to) => {
    await restore(to.owner, late, shut);
    await assert.rejects(redo(to.owner, file, { stopped: new Date(), damaged, yes: true }), /restored_late/, "壞掉的也一起還原回來了");
  });
});

test("--stopped 填錯：印出和最後一次紀錄差多久，超過一次補記的間隔要確認才做", T, async () => {
  w.need();
  const file = path("journal"), dir = path("copy");
  await firm(w); await journal(reader, file, "new"); await backup(w.owner, dir);
  await fresh(async (to) => {
    await restore(to.owner, dir, shut);
    const redoAt = (ms: number, ...more: string[]) => cli(to, file, ["redo", "--stopped", new Date(Date.now() - ms).toISOString(), "--damaged", "none", ...more]);
    const see = await redoAt(3600_000);
    assert.match(see.text, /最後一次紀錄比 --stopped 晚 (59|60) 分 \d+ 秒.*stopped_far/);
    const no = await redoAt(3600_000, "--yes", HOST);
    assert.equal(no.exit, 1); assert.match(no.text, /stopped_far/);
    assert.equal((await to.owner.tx((q) => q("select 1 from iv_restore.log where action = 'redo'"))).length, 0, "時間不對還是做了");
    const near = await redoAt(150_000, "--yes", HOST);
    assert.equal(near.exit, 0, near.text); assert.match(near.text, /晚 2 分 \d+ 秒/); assert.doesNotMatch(near.text, /stopped_far/);
    assert.equal((await redoAt(3600_000, "--stopped-ok", "--yes", HOST)).exit, 0);
  });
});

test("動手之前先說是哪一個，而且要自己打主機名：資料庫名一樣、主機不同的，close、redo、open 都什麼都不做；連線池的主機算同一個分支", T, async () => {
  w.need();
  const file = path("journal");
  await firm(w); await journal(reader, file, "new");
  const at = (await w.sys("select to_char(max(at) at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') as x from iv.audit"))[0]!.x as string, says = (host: string) => `主機 ${host}｜資料庫 iv｜最近一次稽核 ${at}`;
  const LIVE = "ep-live-1.ap-southeast-1.aws.neon.tech", NEW = "ep-new-2.ap-southeast-1.aws.neon.tech", pool = (x: string) => x.replace(".", "-pooler.");
  const close = ["close", "--yes"], redoing = ["redo", "--stopped", stopped().toISOString(), "--damaged", "none", "--yes"], opening = ["open", "--yes"];
  const see = await cli(w, file, ["close"], LIVE);
  assert.deepEqual([see.exit, see.out[0], await usable(w)], [1, says(LIVE), true]);
  assert.match(see.text, /close --yes <主機名>/);
  for (const a of [["close", LIVE], ["close", "--yes"], [...redoing], [...opening], [...opening, "--confirm", "--reason", "x"]]) assert.equal((await cli(w, file, a, LIVE)).exit, 2, a.join(" "));
  /** 以為連的是 typed，其實是 real：印出 real，什麼都沒變。 */
  const count = async () => [(await w.sys("select to_regclass('iv_restore.log') is not null and exists (select 1 from iv_restore.log) as x"))[0]!.x, (await w.sys("select count(*)::int as n from iv_restore.log"))[0]!.n, await usable(w), readFileSync(file, "utf8")];
  const refused = async (what: string[], typed: string, real: string) => {
    const was = await count(), r = await cli(w, file, [...what, typed], real);
    assert.deepEqual([r.exit, r.out[0]!.startsWith(`主機 ${real}｜資料庫 iv｜`), r.out.length], [1, true, 2], `${what[0]} ${typed} ${real}`);
    assert.match(r.text, /wrong_host/); assert.deepEqual(await count(), was, `${what[0]}：主機不對還是做了`);
  };
  // 正式庫沒換掉網址：資料庫名都是 iv
  for (const [typed, real] of [[NEW, LIVE], [NEW, pool(LIVE)], [pool(NEW), LIVE], ["iv", LIVE], ["ep-live-1", LIVE], [LIVE, `${LIVE}.example.com`], ["db.example.com", "db-pooler.example.com"], [`postgres://boss:test-only-secret@${NEW}/iv`, LIVE]] as const) await refused(close, typed, real);
  try {
    const go = await cli(w, file, [...close, NEW], pool(NEW));
    assert.deepEqual([go.exit, go.out[0], await usable(w)], [0, says(pool(NEW)), false], go.text);
    await refused(redoing, NEW, LIVE); await refused(opening, NEW, LIVE);
    const done = await cli(w, file, [...redoing, pool(NEW)], NEW);
    assert.match(done.text, /補做完了/);
    await refused(opening, LIVE, NEW);
    assert.equal((await cli(w, file, [...opening, NEW.toUpperCase()], NEW)).exit, 0);
  } finally { if (!(await usable(w))) await w.owner.tx(async (q) => { await q("set local role iv_owner"); await q("grant usage on schema iv to iv_app, iv_pay, iv_job"); }); }
  assert.equal(await usable(w), true);
});

test("退款：人說沒有退的，補做幾次都不再排；之後真的又退的照樣補；紀錄裡後來又不退的，列出來給人看，不自己再退", T, async () => {
  w.need();
  const f = await firm(w, 100), file = path("journal"), [dir, dir2] = [path("copy"), path("copy")], [a, b, c, d] = [await paid(w, f), await paid(w, f), await paid(w, f), await paid(w, f)];
  const go = (q: Query, o: { id: string }) => q("select iv.pay_refund_go($1, $2, now(), true)", [o.id, f.tenant]), not = (q: Query, o: { no: string }) => q("select iv.pay_close_refund($1, false, 'ecpay_checked', now())", [o.no]);
  const now = async (q: Query) => { const s = Object.fromEntries((await q("select trade_no, status from iv.pay_orders where tenant_id = $1", [f.tenant])).map((r) => [r.trade_no, r.status])); return [...[a, b, c, d].map((o) => s[o.no]), (await q("select iv.balance($1)::int as n", [f.tenant]))[0]!.n]; };
  const start = (await now(w.sys))[4] as number;
  await go(w.sys, b); await go(w.sys, c);
  await journal(reader, file, "new");
  await not(w.sys, b); // 這一次沒有記到，之後又真的退了
  await backup(w.owner, dir);
  const damaged = await mark();
  await go(w.sys, a); await go(w.sys, b); await go(w.sys, d); await not(w.sys, c);
  await journal(reader, file);
  await not(w.sys, d);
  await journal(reader, file);
  const untouched = path("journal"); writeFileSync(untouched, readFileSync(file));
  await fresh(async (to) => {
    const sys: Query = (sql, params) => to.owner.tx((q) => q(sql, params)), hand = (o: { no: string }) => ({ code: "refund_by_hand", id: o.no });
    await restore(to.owner, dir, shut);
    assert.deepEqual(await now(sys), ["paid", "paid", "refunding", "paid", start - 20]);
    // 停止時間用現在，所以一定會說沒有記到停止的時候；這裡只看退款
    const again = async () => { const r = await redo(to.owner, file, { stopped: new Date(), damaged, yes: true }); assert.equal(r.applied, true); return { ...r, problems: r.problems.filter((x) => x.code !== "journal_gap") }; };
    const r = await again();
    // c 還原後還在退、紀錄裡後來說不退了；d 開始壞之後才退又說不退
    assert.deepEqual([r.problems.sort((x, y) => (x.id! === c.no ? -1 : y.id! === c.no ? 1 : 0)), r.done.refunding, r.ignored, r.todo], [[hand(c), hand(d)], 2, [], []]);
    assert.deepEqual(await now(sys), ["refunding", "refunding", "refunding", "paid", start - 60]);
    // 人到綠界看過
    await not(sys, a); await not(sys, c);
    const ops = await to.login("ops_sean", "iv_ops");
    await act(asOps(ops.db), "settle-refund", d.no, "ops_settle_refund($1, $2, 'not-refunded', null, null)", [d.no]);
    for (let i = 0; i < 3; i++) {
      const r = await again();
      assert.deepEqual([r.problems, r.done, await now(sys)], [[], {}, ["paid", "refunding", "paid", "paid", start - 20]], `第 ${i + 1} 次又排了退款`);
    }
    await open(to.owner, "verified", file);
    const next = await reads(to.owner);
    await journal(next, file);
    // 第二次出事：還原到「說沒有退」和「真的退了」之間
    await backup(to.owner, dir2);
    await go(sys, a); await go(sys, d); await sys("select iv.pay_refunded($1, now())", [a.id]);
    await journal(next, file);
    await fresh(async (last) => {
      const sys: Query = (sql, params) => last.owner.tx((q) => q(sql, params));
      await restore(last.owner, dir2, shut);
      for (const done of [{ refunding: 1, refunded: 1 }, {}]) {
        const r = await redo(last.owner, file, { stopped: stopped(), damaged: null, yes: true });
        assert.deepEqual([r.problems, { ...r.done }, await now(sys)], [[], done, ["refunded", "refunding", "paid", "refunding", start - 60]], "之後真的退的沒有補");
      }
    });
  });
  // 資料庫毀損（沒有誤操作）：紀錄說後來不退了，還原後也是已付款的就沒事；還在退的還是要人看
  await fresh(async (to) => {
    await restore(to.owner, dir, shut);
    const r = await redo(to.owner, untouched, { stopped: stopped(), damaged: null, yes: true });
    assert.deepEqual([r.problems, r.done.refunding, (await to.owner.tx(now)).slice(0, 4)], [[{ code: "refund_by_hand", id: c.no }], 2, ["refunding", "refunding", "refunding", "paid"]]);
  });
});

test("還原到的時間之後換過紀錄檔：之前被放寬掉的新檔裡沒有，所以列為問題，每一個缺口都要有人核對過才做得下去；之前換的不算", T, async () => {
  w.need();
  const f = await firm(w), g = await firm(w), a = await f.planned(), file = path("journal"), dir = path("copy"), dir2 = path("copy");
  const company = (on: boolean) => act(w.sean, on ? "company.start" : "company.stop", g.tenant, "ops_set_company($1, $2, $3)", [g.tenant, on]);
  const swap = async (flag: "restart" | "resume") => { const x = readFileSync(file, "utf8"); writeFileSync(file, flag === "restart" ? spoil(x) : x.slice(0, -7)); await journal(reader, file, flag); };
  await as(f.lead, (q) => closeCandidates(q, [a.candidate], []), w.app);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await company(false); await journal(reader, file);
  const damaged = await mark();
  await company(true); await swap("restart"); await swap("resume");
  const gaps = readJournal(file)!.gaps.map((x) => `gap:${x.at}`);
  assert.equal(gaps.length, 2);
  // 第一次是中間壞掉才換的，讀不到的那一段另外確認
  const items = [gaps[0]!, `${gaps[0]}:unread`, gaps[1]!];
  for (const from of [damaged, null]) await fresh(async (to) => {
    const ask = { stopped: stopped(), damaged: from, yes: true }, times = async () => (await to.owner.tx((q) => q("select 1 from iv_restore.log where action = 'redo'"))).length;
    // 停止時間不能早於開始壞
    if (from) ask.stopped = new Date();
    // 各用一份：補做完會寫回去
    const own = path("journal"); writeFileSync(own, readFileSync(file));
    await restore(to.owner, dir, shut);
    const replaced = async (applied: boolean, todo: string[]) => {
      const r = await redo(to.owner, own, ask);
      assert.deepEqual([r.applied, keys(r.todo), r.problems.filter((x) => x.code === "journal_replaced").map((x) => `gap:${x.id}`)], [applied, todo, gaps]);
    };
    await replaced(false, items); assert.equal(await times(), 0);
    await assert.rejects(open(to.owner, "verified", own), /no_redo/);
    await assert.rejects(decide(to.owner, own, "no", [gaps[0]!], "verified"), /bad_item/);
    await assert.rejects(decide(to.owner, own, "yes", gaps, "verified"), /separate_reason/);
    await assert.rejects(decide(to.owner, own, "yes", ["gap:2027-01-01T00:00:00.000000Z"], "verified"), /bad_item/);
    const time = ["--stopped", new Date().toISOString(), "--damaged", from?.toISOString() ?? "none"];
    assert.ok((await cli(to, own, ["redo", ...time])).text.includes(`要決定 ${gaps[0]}`));
    assert.equal((await cli(to, own, ["decide", "yes", gaps[0]!, "--reason", "verified"])).exit, 0);
    await replaced(false, items.slice(1));
    await decide(to.owner, own, "yes", [items[1]!], "verified");
    await replaced(false, [gaps[1]!]);
    await decide(to.owner, own, "yes", [gaps[1]!], "verified");
    await replaced(true, []); await replaced(true, []);
    await assert.rejects(open(to.owner, null, own), /has_problems/);
    await open(to.owner, "verified", own);
  });
  // 換檔之後才備份的：那時候的樣子都在資料庫裡
  await as(f.lead, (q) => deleteCandidate(q, a.candidate, "林測試"), w.app);
  await journal(reader, file); await backup(w.owner, dir2);
  await fresh(async (to) => {
    await restore(to.owner, dir2, shut);
    const r = await redo(to.owner, file, { stopped: stopped(), damaged: null, yes: true });
    assert.deepEqual([r.problems, r.applied, r.gaps.length], [[], true, 2]);
  });
});

test("連續換兩次檔：兩個缺口都要確認；連記著缺口的那一行都壞了，也要說有一段讀不到", T, async () => {
  w.need();
  const f = await firm(w), g = await firm(w), file = path("journal"), dir = path("copy");
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await act(w.sean, "company.stop", g.tenant, "ops_set_company($1, $2, $3)", [g.tenant, false]); await journal(reader, file);
  await act(w.sean, "company.start", g.tenant, "ops_set_company($1, $2, $3)", [g.tenant, true]);
  await withdrawn(f);
  const again = async (breaks: (x: string) => string) => { writeFileSync(file, breaks(readFileSync(file, "utf8"))); await journal(reader, file, "restart"); return readJournal(file)!; };
  const last = (x: string) => x.replace(/"n":\d+(?=[^\n]*\n$)/, '"n":9999'), first = (await again(last)).gaps, second = await again(last);
  assert.deepEqual([first.length, second.gaps.length, second.gaps[0]], [1, 2, first[0]], "第一個缺口不見了");
  assert.equal((await journal(reader, file)).added, 0);
  const check = async (items: string[], more: string[] = []) => fresh(async (to) => {
    const own = path("journal"), run = () => redo(to.owner, own, { stopped: stopped(), damaged: null, yes: true });
    writeFileSync(own, readFileSync(file));
    await restore(to.owner, dir, shut);
    for (let left = items; left.length; left = left.slice(1)) {
      const r = await run();
      assert.deepEqual([r.applied, keys(r.todo)], [false, [...left].sort()]);
      await assert.rejects(open(to.owner, "verified", own), /no_redo/);
      await decide(to.owner, own, "yes", [left[0]!], "verified");
    }
    const r = await run();
    assert.deepEqual([r.applied, r.problems.map((x) => x.code).sort()], [true, [...more, ...items.map((x) => (x.endsWith(":unread") ? "journal_unread" : "journal_replaced"))].sort()]);
    await assert.rejects(open(to.owner, null, own), /has_problems/);
  });
  const named = (gaps: { at: string }[]) => gaps.flatMap((x) => [`gap:${x.at}`, `gap:${x.at}:unread`]);
  await check(named(second.gaps));
  // 第一行就是缺口：壞了就讀不到之前有過幾個
  const third = await again((x) => x.replace('"why":"restart"', '"why":"restarT"'));
  assert.equal(third.gaps.length, 1);
  await check(named(third.gaps), ["journal_other"]); // 認得出是同一個網站的記號也在那一段
});

test("退款認的是哪一次，不是哪個時鐘比較晚：網站的時鐘快一小時或慢一小時都一樣；沒有記是哪一次的不猜，再問一次", T, async () => {
  w.need();
  const f = await firm(w, 100), file = path("journal"), dir = path("copy"), [fast, slow, old, blind, early] = [await paid(w, f), await paid(w, f), await paid(w, f), await paid(w, f), await paid(w, f)], all = [fast, slow, old, blind, early];
  const go = (q: Query, o: { id: string }, clock = "0") => q("select iv.pay_refund_go($1, $2, now() + $3::interval, true)", [o.id, f.tenant, clock]), not = (q: Query, o: { no: string }) => q("select iv.pay_close_refund($1, false, 'ecpay_checked', now())", [o.no]);
  for (const o of [slow, early]) { await go(w.sys, o); await not(w.sys, o); }
  await go(w.sys, fast, "1 hour");
  // 以前的紀錄沒有寫是哪一次
  await w.sys(`update iv.pay_orders set closings = closings || '[{"at": "2026-01-01T00:00:00Z", "db_at": "2026-01-01T00:00:00Z", "by": "ops_sean", "result": "not_refunded", "reason": "舊的"}]' where id = $1`, [old.id]);
  await journal(reader, file, "new"); await not(w.sys, fast); await backup(w.owner, dir);
  // slow：說沒有退之後真的又退了，但那台網站的時鐘慢一小時
  await go(w.sys, slow, "-1 hour"); for (const o of [old, blind, early]) await go(w.sys, o);
  await journal(reader, file);
  // fast：紀錄檔停在「還在退」，資料庫已經說沒有退
  const stale = readFileSync(file, "utf8"); assert.ok(stale.includes(fast.no));
  const live = path("journal"), j = readJournal(file)!;
  assert.ok(!j.facts.some((x) => x.id === fast.no));
  await journal(reader, live, "new");
  await fresh(async (to) => {
    const sys: Query = (sql, params) => to.owner.tx((q) => q(sql, params)), run = async () => { const r = await redo(to.owner, file, { stopped: stopped(), damaged: null, yes: true }); return [r.problems, r.done.refunding ?? 0, ...(await Promise.all(all.map(async (o) => (await sys("select status from iv.pay_orders where id = $1", [o.id]))[0]!.status)))]; };
    await restore(to.owner, dir, shut);
    // blind、early：還原後還沒補做就先說沒有退，不知道說的是哪一次；early 的訂單上寫的還是更早的那一次
    const ops = await to.login("ops_sean", "iv_ops"), settle = (o: { no: string }) => act(asOps(ops.db), "settle-refund", o.no, "ops_settle_refund($1, $2, 'not-refunded', null, null)", [o.no]), hand = (o: { no: string }) => ({ code: "refund_by_hand", id: o.no });
    await settle(blind); await settle(early);
    const sort = (r: unknown[]) => [(r[0] as { id: string }[]).map((x) => x.id).sort(), ...r.slice(1)];
    for (const n of [1, 0]) assert.deepEqual(sort(await run()), [[old, blind, early].map((o) => hand(o).id).sort(), n, "paid", "refunding", "paid", "paid", "paid"]);
    for (const o of [old, blind, early]) await settle(o);
    for (let i = 0; i < 2; i++) assert.deepEqual(await run(), [[], 0, "paid", "refunding", "paid", "paid", "paid"]);
    // 補做排回去的，人說沒有退之後也不再排
    await not(sys, slow);
    assert.deepEqual(await run(), [[], 0, "paid", "paid", "paid", "paid", "paid"]);
  });
  // 紀錄檔還寫著在退（說沒有退之後沒有再記），網站的時鐘又快一小時：一樣不再排
  await fresh(async (to) => {
    const kept = path("journal"), on = j.changes.findIndex((x) => x.id === fast.no && !x.on);
    assert.ok(on > 0);
    await restore(to.owner, dir, shut);
    const cut = stale.split("\n"), off = cut.findIndex((x) => x.includes(fast.no) && x.includes('"on":false'));
    writeFileSync(kept, cut.slice(0, cut.findIndex((x) => x.includes('"k":"seen"')) + 1).join("\n") + "\n");
    assert.ok(off > 0 && readJournal(kept)!.facts.some((x) => x.id === fast.no));
    const r = await redo(to.owner, kept, { stopped: new Date(Date.now() - 120_000), damaged: null, yes: true, far: true });
    assert.deepEqual([r.done, r.problems.filter((x) => x.id === fast.no)], [{}, []]);
    assert.equal((await to.owner.tx((q) => q("select status from iv.pay_orders where id = $1", [fast.id])))[0]!.status, "paid");
  });
});

test("還沒處理完的退款，確認後開放了：下一次出事用 --damaged none 還原，也不能當成沒退過", T, async () => {
  w.need();
  const f = await firm(w, 50), file = path("journal"), [dir, dir2] = [path("copy"), path("copy")], order = async () => {
    const no = `IV${path("").split("/").at(-1)}X${Date.now()}`.slice(0, 20), at = new Date(Date.now() - 1000);
    const id = (await w.sys("insert into iv.pay_orders (tenant_id, trade_no, plan, credits, amount, tax_id, buyer_name, carrier, created_by, created_at) values ($1, $2, 'pack20', 20, 2490, $3, '虛構買受人', 'ecpay', $4, $5) returning id", [f.tenant, no, f.tax, f.admin.me, at]))[0]!.id as string;
    return { id, no, pay: (q: Query) => q("select iv.pay_paid($1, 2490, $2, '123456', $3)", [no, `E${no}`.slice(0, 20), at]) };
  };
  const done = await order(), doing = await order(), go = (o: { id: string }) => w.sys("select iv.pay_refund_go($1, $2, now(), true)", [o.id, f.tenant]);
  await journal(reader, file, "new"); await backup(w.owner, dir);
  for (const o of [done, doing]) { await o.pay(w.sys); await go(o); }
  await w.sys("select iv.pay_refunded($1, now())", [done.id]);
  await journal(reader, file);
  await fresh(async (to) => {
    const sys: Query = (sql, params) => to.owner.tx((q) => q(sql, params));
    await restore(to.owner, dir, shut);
    const r = await redo(to.owner, file, { stopped: stopped(), damaged: null, yes: true });
    assert.deepEqual(r.problems.map((x) => [x.code, x.id]).sort(), [done, doing].map((o) => ["refund_by_hand", o.no]).sort());
    await open(to.owner, "verified", file);
    const next = await reads(to.owner);
    await journal(next, file);
    for (const o of [done, doing]) await o.pay(sys); // 排程補查到已付款
    await journal(next, file); await backup(to.owner, dir2);
    await fresh(async (last) => {
      await restore(last.owner, dir2, shut);
      for (const n of [1, undefined]) {
        const r = await redo(last.owner, file, { stopped: stopped(), damaged: null, yes: true });
        assert.deepEqual([r.done.refunded, r.done.refunding, r.problems], [n, undefined, [{ code: "refund_by_hand", id: doing.no }]], "退過的不見了");
      }
      const now = await last.owner.tx((q) => q("select trade_no, status from iv.pay_orders where tenant_id = $1", [f.tenant]));
      assert.deepEqual([done, doing].map((o) => now.find((x) => x.trade_no === o.no)!.status), ["refunded", "paid"]);
    });
  });
});

test("紀錄檔寫不了：動資料庫之前就停；補做到一半紀錄檔變了也全部取消；寫回是整份換上去", T, async () => {
  w.need();
  const f = await firm(w), file = path("journal"), dir = path("copy");
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await withdrawn(f); await journal(reader, file);
  await fresh(async (to) => {
    await restore(to.owner, dir, shut);
    const ask = { stopped: stopped(), damaged: null, yes: true }, was = readFileSync(file, "utf8"), untouched = async (what: string) => {
      assert.equal((await to.owner.tx((q) => q("select 1 from iv_restore.log where action = 'redo'"))).length, 0, `${what}：資料庫已經改了`);
      leftover(file, what);
    };
    chmodSync(file, 0o400);
    await assert.rejects(redo(to.owner, file, ask), /journal_readonly/); await untouched("唯讀");
    assert.equal((await redo(to.owner, file, { ...ask, yes: false })).applied, false, "只看不用寫");
    const r = await cli(to, file, ["redo", "--stopped", ask.stopped.toISOString(), "--damaged", "none", "--yes", HOST]);
    assert.equal(r.exit, 1); assert.match(r.text, /journal_readonly.*chmod u\+w/);
    chmodSync(file, 0o600);
    // 舊的那台還在記：不能把它剛寫的蓋掉
    const late: Db = { end: async () => {}, tx: (run) => to.owner.tx((q) => run(async (sql, params) => { if (/insert into iv_restore\.log/.test(sql)) appendFileSync(file, "x"); return q(sql, params); })) };
    await assert.rejects(redo(late, file, ask), /journal_busy/); await untouched("中途變了");
    writeFileSync(file, was);
    const ino = statSync(file).ino;
    assert.equal((await redo(to.owner, file, ask)).applied, true);
    const now = readFileSync(file, "utf8");
    assert.ok(now.startsWith(was) && now.length > was.length && !readJournal(file)!.damaged);
    assert.notEqual(statSync(file).ino, ino, "直接寫在原本的檔上，斷電會留下半行");
    assert.equal(statSync(file).mode & 0o777, 0o600); leftover(file);
  });
});

/** 封存的舊檔：和換掉之前一字不差，而且是唯讀。 */
function archived(file: string, was: string) {
  const name = file.split("/").at(-1)!, old = readdirSync(home).filter((x) => x.startsWith(`${name}.`));
  assert.equal(old.length, 1, "舊檔沒有留下，或多了別的檔");
  assert.equal(readFileSync(join(home, old[0]!), "utf8"), was);
  assert.equal(statSync(join(home, old[0]!)).mode & 0o777, 0o400);
}
/** 做一個會記進紀錄檔的決定。 */
async function withdrawn(f: Firm) { const { candidate } = await f.planned(); await as(f.lead, (q) => withdrawFor(q, candidate, "transcript"), w.app); }
const spoil = (text: string) => text.replace(/"on":true/, '"on":false');

test("平常紀錄檔壞了：最後一行沒寫完可以接著記，中間壞了要確認才換新檔；舊檔都留著、記下缺口，之後照常記", T, async () => {
  w.need();
  const f = await firm(w), a = await f.planned(), b = await f.planned();
  await as(f.lead, (q) => closeCandidates(q, [a.candidate], []), w.app);
  for (const [flag, breaks, why, wrong] of [["--resume", (x: string) => x.slice(0, -7), /journal_torn/, "--restart"], ["--restart", spoil, /journal_damaged/, "--resume"]] as const) {
    const file = path("journal"), dir = path("copy");
    await journal(reader, file, "new"); await backup(w.owner, dir); await journal(reader, file);
    for (const how of ["resume", "restart"] as const) await assert.rejects(journal(reader, file, how), /journal_fine/, "沒壞的不能換掉");
    const covered = readJournal(file)!.covered, bad = breaks(readFileSync(file, "utf8"));
    writeFileSync(file, bad);
    const from = readJournal(file)!.covered;
    assert.match((await cli(w, file, ["journal"])).text, why);
    const no = await cli(w, file, ["journal", wrong, ...(wrong === "--restart" ? ["--yes"] : [])]);
    assert.equal(no.exit, 1); assert.match(no.text, /journal_fine/);
    if (flag === "--restart") assert.equal((await cli(w, file, ["journal", flag])).exit, 1, "沒有確認就換了");
    assert.equal(readFileSync(file, "utf8"), bad, "還沒確認就動了檔案");
    const go = await cli(w, file, ["journal", flag, ...(flag === "--restart" ? ["--yes"] : [])]);
    assert.equal(go.exit, 0, go.text); assert.match(go.text, /封存成/);
    archived(file, bad);
    const j = readJournal(file)!;
    assert.deepEqual([j.damaged, j.gaps.map((x) => [x.why, x.from])], [false, [[flag.slice(2), from]]], "沒有記下缺口");
    assert.ok(j.covered! > covered!);
    assert.deepEqual(keys(j.facts), (await reader.tx((q) => q("select kind || ':' || id as x from iv_restore.facts()"))).map((r) => r.x).sort());
    assert.equal((await journal(reader, file)).added, 0, "之後不能照常記");
    // 換過的檔案，還原時照樣認得是同一個網站
    if (flag === "--resume") await fresh(async (to) => {
      await restore(to.owner, dir, shut);
      const r = await redo(to.owner, file, { stopped: stopped(), damaged: null, yes: true });
      const at = readJournal(file)!.gaps[0]!.at;
      assert.deepEqual([r.problems, keys(r.todo), r.gaps.length], [[{ code: "journal_replaced", id: at }], [`gap:${at}`], 1], "是在備份之後換的");
    });
  }
  assert.ok(b);
});

test("出事時紀錄檔就是壞的或不見的：補做、確認、開放之後，換過檔就接得下去；沒有補做過的資料庫不能靠換檔混過去", T, async () => {
  w.need();
  const f = await firm(w), a = await f.planned(), b = await f.planned(), good = path("journal"), dir = path("copy");
  await journal(reader, good, "new"); await backup(w.owner, dir);
  await as(f.lead, (q) => closeCandidates(q, [a.candidate], []), w.app); await as(f.lead, (q) => deleteCandidate(q, a.candidate, "林測試"), w.app);
  await journal(reader, good);
  await as(f.lead, (q) => closeCandidates(q, [b.candidate], []), w.app);
  await journal(reader, good);
  const text = readFileSync(good, "utf8"), lines = text.trimEnd().split("\n");
  for (const [what, content, args, says] of [
    ["最後一行沒寫完", text.slice(0, -7), ["journal", "--resume"], /journal_torn/],
    ["中間壞了", [...lines.slice(0, -1), lines.at(-1)!.replace(/"n":\d+/, '"n":9999'), ""].join("\n"), ["journal", "--restart", "--yes"], /journal_damaged/],
    ["不見了", null, ["journal", "--new"], /journal_missing/]
  ] as const) await fresh(async (to) => {
    const file = path("journal");
    if (content !== null) writeFileSync(file, content);
    // 還原出來卻沒有關、沒有補做的（步驟漏了）：換檔也不給過。檔案整個不見的沒有東西可以比
    await restore(to.owner, dir, async (q) => { await install(q); });
    if (content !== null) { const r = await cli(to, file, [...args]); assert.equal(r.exit, 1, what); assert.match(r.text, /database_went_back/, what); assert.equal(readFileSync(file, "utf8"), content); }
    await to.owner.tx(shut);
    assert.match((await cli(to, file, [...args])).text, /site_closed/);
    assert.equal((await redo(to.owner, file, { stopped: stopped(), damaged: null, yes: true })).applied, true);
    await open(to.owner, "verified", file);
    assert.match((await cli(to, file, ["journal"])).text, says, what);
    const go = await cli(to, file, [...args]);
    assert.equal(go.exit, 0, `${what}：${go.text}`);
    if (content !== null) archived(file, content);
    assert.equal((await cli(to, file, ["journal"])).exit, 0, `${what}：之後不能照常記`);
    const kept = readJournal(file)!.facts.map(keyOf);
    if (content !== null) assert.ok(kept.includes(`deleted:${a.candidate}`), `${what}：第二次出事時就不知道了`);
  });
});

test("一個紀錄檔同時只有一個人在寫：補做途中別人不能記，記的途中也不能補做；斷電留下的鎖與暫存檔會接手、清掉，還在用的不搶", T, async () => {
  w.need();
  const f = await firm(w), file = path("journal"), dir = path("copy");
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await withdrawn(f); await journal(reader, file);
  const ask = { stopped: stopped(), damaged: null, yes: true }, busy = (p: Promise<unknown>) => assert.rejects(p, /journal_busy/);
  /** 查到 what 的時候，先做 f。 */
  const during = (on: Db, what: RegExp, f2: () => Promise<unknown>): Db => ({ end: async () => {}, tx: (run) => on.tx((q) => run(async (sql, params) => { if (what.test(sql)) await f2(); return q(sql, params); })) });
  await fresh(async (to) => {
    await restore(to.owner, dir, shut);
    let tried = 0;
    // 補做已經讀了紀錄檔、還沒換上去；連的是另一個資料庫，資料庫的鎖管不到
    assert.equal((await redo(during(to.owner, /insert into iv_restore\.log/, async () => { tried++; await busy(journal(reader, file)); }), file, ask)).applied, true);
    assert.equal(tried, 1);
    leftover(file); assert.equal(readJournal(file)!.damaged, false);
    // 反過來：記到一半，補做與另一個 journal 都要等
    const own = path("journal"); await journal(reader, own, "new"); await withdrawn(f);
    await journal(during(reader, /iv_restore\.facts/, async () => { tried++; await busy(redo(to.owner, own, ask)); await busy(journal(reader, own)); }), own);
    assert.equal(tried, 2); leftover(own);
    assert.equal((await redo(to.owner, file, { ...ask, yes: false })).applied, false); leftover(file, "只看不用占");
  });
  // 斷電：程序不在了，或重新開機過。寫到一半的暫存檔一起清掉，別的檔不動
  const own = path("journal"), lockOf = (x: object) => JSON.stringify({ pid: process.pid, host: hostname(), boot: Math.round(Date.now() / 1000 - uptime()), id: "x", ...x }), at = `${own}.lock`, half = `${own}.0123456789ab.next`, other = `${own}2.0123456789ab.next`;
  await journal(reader, own, "new");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const x of [{ pid: dead }, { boot: 1 }]) {
    writeFileSync(at, lockOf(x)); writeFileSync(half, "半"); writeFileSync(other, "別的");
    await journal(reader, own);
    assert.deepEqual([existsSync(at), existsSync(half), existsSync(other)], [false, false, true], JSON.stringify(x));
  }
  for (const x of [{}, { host: "another-mac", pid: dead }]) {
    writeFileSync(at, lockOf(x)); writeFileSync(half, "半");
    const was = readFileSync(own, "utf8");
    await busy(journal(reader, own));
    assert.deepEqual([readFileSync(at, "utf8"), readFileSync(own, "utf8"), existsSync(half)], [lockOf(x), was, true], "還在用的被搶走了");
    rmSync(at);
  }
});

test("提交之後、換上紀錄檔之前斷電：不能開放，寫理由也不行；同一行再做一次就接得起來", T, async () => {
  w.need();
  const f = await firm(w), file = path("journal"), dir = path("copy"), id = (await f.planned()).candidate;
  await journal(reader, file, "new"); await backup(w.owner, dir);
  await as(f.lead, (q) => withdrawFor(q, id, "transcript"), w.app); await journal(reader, file);
  await fresh(async (to) => {
    await restore(to.owner, dir, shut);
    const line = ["redo", "--stopped", stopped().toISOString(), "--damaged", "none", "--yes", HOST], was = readFileSync(file, "utf8");
    assert.equal((await cli(to, file, line)).exit, 0);
    const good = readFileSync(file, "utf8");
    writeFileSync(file, was); // 等於沒有換上去
    for (const args of [["open", "--yes", HOST], ["open", "--yes", HOST, "--confirm", "--reason", "verified"]]) {
      const r = await cli(to, file, args);
      assert.equal(r.exit, 1); assert.match(r.text, /not_booked.*同一行 redo --yes/);
    }
    // 沒有設檔名、檔案不見、別的紀錄檔、上一次補做的，也一樣
    const other = path("journal"); await journal(reader, other, "new");
    for (const x of ["", path("nowhere"), other]) assert.match((await cli(to, x, ["open", "--yes", HOST])).text, /not_booked/);
    assert.equal(await usable(to), false);
    assert.equal((await cli(to, file, line)).exit, 0);
    const again = readFileSync(file, "utf8");
    writeFileSync(file, good); assert.match((await cli(to, file, ["open", "--yes", HOST])).text, /not_booked/, "上一次補做的不算");
    writeFileSync(file, again);
    assert.equal((await cli(to, file, ["open", "--yes", HOST])).exit, 0);
    assert.equal((await cli(to, file, ["journal"])).exit, 0);
  });
});

test("鎖看不出還有沒有人在用時：不搶，說出鎖檔在哪裡、寫了什麼、怎麼處理；移走之後就能再跑", T, async () => {
  w.need();
  const file = path("journal"), at = `${file}.lock`;
  await journal(reader, file, "new");
  const held = JSON.stringify({ pid: 4242, host: "old-name.example.com", boot: 1, id: "x" });
  writeFileSync(at, held);
  const r = await cli(w, file, ["journal"]);
  assert.equal(r.exit, 1); assert.match(r.text, /journal_busy/);
  for (const x of [at, held, "垃圾桶"]) assert.ok(r.text.includes(x), `沒有說 ${x}：${r.text}`);
  assert.equal(readFileSync(at, "utf8"), held, "自己搶走了");
  rmSync(at);
  assert.equal((await cli(w, file, ["journal"])).exit, 0);
  assert.match(SAY.refund_by_hand!, /已經刪掉的公司.*refunded-kept/);
});
