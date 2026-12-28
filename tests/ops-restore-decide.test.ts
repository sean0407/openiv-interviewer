// 還原之後要有人判斷的（scripts/restore*）：從什麼時候開始壞、哪些要做、紀錄檔壞了怎麼接、連錯資料庫、時間打錯。約定見 tests/ops/RESTORE.md。
// 真的 Postgres。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { submitRequest, withdrawFor } from "../core/candidates.ts";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Db, type Query } from "../core/db.ts";
import { setStatus } from "../core/hiring.ts";
import { endInterview, startInterview } from "../core/quota.ts";
import { decide, install, main, open, redo, shut } from "../scripts/restore.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal, keyOf, readJournal, split } from "../scripts/restore-journal.ts";
import { fixtures } from "./candidates-kit.ts";
import { act, clean, firm, openOps, openPostgres, type Firm, type Pg, type World } from "./ops-kit.ts";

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
/** 用指令執行，連到這個資料庫。 */
async function cli(to: Pg, file: string, args: string[]) {
  const out: string[] = [], was = { ...process.env }, same: Db = { tx: (f) => to.owner.tx(f), end: async () => {} };
  try {
    process.env.JOURNAL_FILE = file; process.env.RESTORE_DATABASE_URL = "postgres://u:test-only-secret@branch.example.com/iv";
    const exit = await main(args, (x) => { out.push(x); }, async (name) => (name === "JOURNAL_DATABASE_URL" ? await reads(to.owner) : same));
    clean("印出來的", out, ["test-only"]);
    return { exit, text: out.join("\n"), out };
  } finally { process.env = was; }
}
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
    assert.equal((await cli(to, file, ["redo", ...when, "--yes"])).exit, 2, "沒說從什麼時候開始壞，要停下來");
    const was = await state();
    for (const yes of [false, true]) {
      const r = await redo(to.owner, file, { ...ask2, yes });
      assert.deepEqual(keys(r.todo), [...todo, ...byClose].sort());
      assert.deepEqual([keys(r.auto), keys(r.ignored), r.applied], [auto.sort(), [`company:${g.tenant}`], false]);
      assert.equal(await state(), was, "還沒決定完就改了資料");
    }
    const see = await cli(to, file, ["redo", ...time, "--yes"]);
    assert.equal(see.exit, 1);
    for (const x of [...todo, ...byClose]) assert.ok(see.text.includes(`要決定 ${x}`), x);
    for (const x of auto) assert.ok(see.text.includes(`會照做 ${x}`), x);
    assert.match(see.text, /undecided/);
    for (const reason of [null, "我都確認過了"]) await assert.rejects(open(to.owner, reason), /no_redo/, "沒決定完，寫理由也不能開");

    // 打錯、沒理由、把撤回和別的混在一起
    for (const a of [["no", item.del], ["maybe", item.del, "--reason", "x"], ["no", "--reason", "x"]]) assert.equal((await cli(to, file, ["decide", ...a])).exit, 2);
    for (const [a, why] of [[["no", item.del.slice(0, -1), "--reason", "誤刪"], /bad_item/], [["no", item.del, "--reason", "找 ming@example.com"], /bad_reason/], [["no", item.del, item.quit, "--reason", "誤刪"], /separate_reason/]] as const) {
      const r = await cli(to, file, ["decide", ...a]);
      assert.equal(r.exit, 1); assert.match(r.text, why);
    }
    // 不結案的，到期停用不用再說
    await decide(to.owner, file, "no", [item.del, item.closed, item.member, item.ended, ...byClose], "腳本誤改");
    await decide(to.owner, file, "yes", [item.twice], "本人撤回過");
    await decide(to.owner, file, "no", [item.twice], "本人來信說按錯了");
    const half = await redo(to.owner, file, { ...ask2, yes: true });
    assert.deepEqual([keys(half.todo), half.applied], [[item.job], false], "決定過的不能再問一次");
    await decide(to.owner, file, "yes", [item.job], "真的不招了");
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
    assert.deepEqual((await sys("select reason, detail ->> 'how' as how from iv_restore.log where action = 'decide' order by id")).map((r) => [r.how, r.reason]), [["no", "腳本誤改"], ["yes", "本人撤回過"], ["no", "本人來信說按錯了"], ["yes", "真的不招了"]]);
    await assert.rejects(decide(to.owner, file, "no", [item.quit], "按錯"), /already_redone/);
    for (const other of [null, new Date(damaged.getTime() - 1000)]) await assert.rejects(redo(to.owner, file, { ...ask2, damaged: other, yes: true }), /damaged_changed/);
    // 改主意要做：再決定一次，要再補做才能開
    await decide(to.owner, file, "yes", [item.member], "查過是真的離職");
    await assert.rejects(open(to.owner, "確認過"), /no_redo/);
    await redo(to.owner, file, { ...ask2, yes: true });
    assert.equal((await sys("select active from iv.memberships where account_id = $1", [me]))[0]!.active, false);
    // 下一次出事：說過不做的不能又被當成要補，說要做的要留著
    const next = async () => split(readJournal(file)!, new Date(Date.now() + 1000)).sure.map(keyOf);
    const check = (now: string[], what: string) => {
      for (const x of [item.del, item.closed, item.off, item.ended, item.twice]) assert.ok(!now.includes(x), `${what}：${x}`);
      for (const x of [item.job, item.quit, item.member, `closed:${p.ok.candidate}`]) assert.ok(now.includes(x), `${what}：${x} 不見了`);
    };
    check(await next(), "補做完");
    await open(to.owner, "紀錄缺一段，已核對");
    await journal(await reads(to.owner), file);
    check(await next(), "開放後");
    // 第二次出事：上一次說不做的，不能拿來用。Neon 的分支會帶著上一次的 iv_restore.log
    const dir2 = path("copy"), again = `closed:${p.del.candidate}`;
    await backup(to.owner, dir2);
    const second = await mark();
    await as(f.lead, (q) => closeCandidates(q, [p.del.candidate], []), to.app);
    await journal(await reads(to.owner), file);
    await fresh(async (next) => {
      await restore(next.owner, dir2, async (q) => { await install(q); await q("insert into iv_restore.log (action, reason, detail) values ('decide', '上一次的', $1::jsonb), ('open', null, '{}')", [JSON.stringify({ how: "no", items: [again] })]); });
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
    await decide(to.owner, file, "no", [`closed:${a.candidate}`], "想留著");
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
    const no = await redoAt(3600_000, "--yes");
    assert.equal(no.exit, 1); assert.match(no.text, /stopped_far/);
    assert.equal((await to.owner.tx((q) => q("select 1 from iv_restore.log where action = 'redo'"))).length, 0, "時間不對還是做了");
    const near = await redoAt(150_000, "--yes");
    assert.equal(near.exit, 0, near.text); assert.match(near.text, /晚 2 分 \d+ 秒/); assert.doesNotMatch(near.text, /stopped_far/);
    assert.equal((await redoAt(3600_000, "--stopped-ok", "--yes")).exit, 0);
  });
});

test("關起來之前先說是哪一個：主機、資料庫名、最近一次稽核；沒有 --yes 與資料庫名就不關，打錯也不關。redo、open 也先印", T, async () => {
  w.need();
  const file = path("journal");
  await firm(w); await journal(reader, file, "new");
  const at = (await w.sys("select to_char(max(at) at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') as x from iv.audit"))[0]!.x as string, line = `主機 branch.example.com｜資料庫 iv｜最近一次稽核 ${at}`;
  const see = await cli(w, file, ["close"]);
  assert.deepEqual([see.exit, see.out[0], await usable(w)], [1, line, true]);
  assert.match(see.text, /close --yes iv/);
  assert.equal((await cli(w, file, ["close", "iv"])).exit, 2);
  assert.equal((await cli(w, file, ["close", "--yes"])).exit, 2);
  const typo = await cli(w, file, ["close", "--yes", "other"]);
  assert.deepEqual([typo.exit, typo.out[0], await usable(w)], [1, line, true], "名字不對還是關了");
  try {
    const go = await cli(w, file, ["close", "--yes", "iv"]);
    assert.deepEqual([go.exit, go.out[0], await usable(w)], [0, line, false]);
    assert.match((await cli(w, file, ["redo", "--stopped", stopped().toISOString(), "--damaged", "none", "--yes"])).out[0]!, /^主機 branch\.example\.com｜資料庫 iv｜最近一次稽核 /);
  } finally { assert.match((await cli(w, file, ["open", "--yes"])).out[0]!, /^主機 branch\.example\.com｜資料庫 iv｜/); }
  assert.equal(await usable(w), true);
});

/** 封存的舊檔：和換掉之前一字不差，而且是唯讀。 */
function archived(file: string, was: string) {
  const name = file.split("/").at(-1)!, old = readdirSync(home).filter((x) => x.startsWith(`${name}.`));
  assert.equal(old.length, 1, "舊檔沒有留下，或多了別的檔");
  assert.equal(readFileSync(join(home, old[0]!), "utf8"), was);
  assert.equal(statSync(join(home, old[0]!)).mode & 0o777, 0o400);
}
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
      assert.deepEqual([r.problems, r.gaps.length], [[], 1]);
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
    await open(to.owner, "已請各公司重新核對");
    assert.match((await cli(to, file, ["journal"])).text, says, what);
    const go = await cli(to, file, [...args]);
    assert.equal(go.exit, 0, `${what}：${go.text}`);
    if (content !== null) archived(file, content);
    assert.equal((await cli(to, file, ["journal"])).exit, 0, `${what}：之後不能照常記`);
    const kept = readJournal(file)!.facts.map(keyOf);
    if (content !== null) assert.ok(kept.includes(`deleted:${a.candidate}`), `${what}：第二次出事時就不知道了`);
  });
});
