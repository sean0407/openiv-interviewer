// 還原之後的補做（scripts/restore*）：真的走一次備份、做完每一件事、還原、補做、開放，再逐人核對看得到的東西。總表見 tests/ops/RESTORE.md。
// 用真的 Postgres；紀錄檔用只屬於 iv_journal 的登入帳號寫，和正式環境一樣。寫功能的人不能改 tests/ops*。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createInvite, handleRequest, publishNotice, revokeInvite, submitRequest, unassignInterviewer, withdrawFor } from "../core/candidates.ts";
import { closeCandidates, deleteCandidate } from "../core/closing.ts";
import { as, type Db, type Query, type Who } from "../core/db.ts";
import { setStatus } from "../core/hiring.ts";
import { endInterview, saveLines, startInterview } from "../core/quota.ts";
import { decide, halt, install, main, open, redo, shut, status, type Asked } from "../scripts/restore.ts";
import { backup, restore } from "../scripts/restore-copy.ts";
import { journal, readJournal } from "../scripts/restore-journal.ts";
import { fixtures } from "./candidates-kit.ts";
import { jobDb } from "./closing-kit.ts";
import { act, clean, firm, openOps, paid, type Firm, type Pg, type World } from "./ops-kit.ts";
import { line, openPostgres } from "./quota-kit.ts";

const T = { timeout: 170_000 };
let w: World, home: string, reader: Db, readerUrl: string, n = 0;
const asJournal = (on: Db): Db => ({ end: async () => {}, tx: (run) => on.tx(async (q) => { await q("set local role iv_journal"); return run(q); }) });
before(async () => {
  w = await openOps(); home = mkdtempSync(join(tmpdir(), "iv-backup-"));
  await w.owner.tx(install);
  await w.owner.tx(install); // 可以重複執行
  const l = await w.login("journal_mac", "iv_journal");
  reader = asJournal(l.db); readerUrl = l.url;
  await w.sys("grant iv_job to current_user with inherit false, set true");
}, T);
after(async () => { await w?.close(); if (home) rmSync(home, { recursive: true, force: true }); });
const path = (x: string) => join(home, `${x}${++n}`);
async function fresh(f: (to: Pg) => Promise<void>) { const to = await openPostgres(); try { await f(to); } finally { await to.close(); } }
/** 網站停在兩分鐘前，那時正在做的都提交了。 */
const stopped = () => new Date(Date.now() - 120_000);
/** 資料庫毀損、沒有誤操作：全部照做。 */
const all = (at = stopped()): Asked => ({ stopped: at, damaged: null, yes: true });
const codes = (r: { problems: { code: string }[] }) => r.problems.map((p) => p.code);
const closedNow = (who: Who, on: Db) => assert.rejects(as(who, (q) => q("select 1 from iv.candidates"), on), /permission denied for schema iv/);

/** 一位應徵者：開過場、有一句逐字稿、有連結與留用同意。 */
async function person(f: Firm, notice: string, name: string) {
  const { id: interview, candidate } = await f.planned(), kit = fixtures(w.sys);
  await w.sys("update iv.candidates set name = $2, email = $3 where id = $1", [candidate, name, `${name}@example.com`]);
  await as(f.iv, (q) => startInterview(q, interview, "room"), w.app);
  await as(f.iv, (q) => saveLines(q, f.iv, interview, [line(`${name}說的秘密`)]), w.app);
  await kit.consent(f.tenant, candidate, notice, "ai_score");
  await kit.consent(f.tenant, candidate, notice, "keep");
  const { token, invite } = await kit.link(f.tenant, candidate, notice);
  return { candidate, interview, token, invite, name };
}
type Person = Awaited<ReturnType<typeof person>>;
/** 每個人用網站的身分看得到的每一列，加上每一個算數的同意、有效的連結。 */
async function sees(on: Db, people: Record<string, Who>, tokens: Record<string, string>) {
  const out = new Set<string>();
  // 狀態與權限也算進去：從結案變回進行中、從一般成員變回管理員，都是多出來的
  const KEY: Record<string, string[]> = { candidates: ["id", "status"], interviews: ["id", "status"], lines: ["id"], consents: ["id"], invites: ["id", "revoked_at is null"], resumes: ["id"], scores: ["id"], decisions: ["id"], jobs: ["id", "status"],
    job_members: ["job_id", "account_id", "lead"], assignments: ["candidate_id", "account_id"], memberships: ["account_id", "is_admin", "can_hire", "active"] };
  for (const [name, who] of Object.entries(people)) for (const [t, key] of Object.entries(KEY))
    for (const r of await as(who, (q) => q(`select concat_ws(' ', ${key.map((k) => `(${k})::text`).join(", ")}) as x from iv.${t}`), on)) out.add(`${name} ${t} ${r.x}`);
  for (const [name, token] of Object.entries(tokens)) {
    const nobody = { me: null, tenant: null };
    if ((await as(nobody, (q) => q("select 1 from iv.invite_view($1)", [token]), on)).length) out.add(`連結 ${name}`);
    for (const r of await as(nobody, (q) => q("select item from iv.invite_consents($1) where granted and current", [token]), on)) out.add(`連結 ${name} 同意 ${r.item}`);
    if ((await as(nobody, (q) => q("select 1 from iv.invite_call($1) where granted and current", [token]), on)).length) out.add(`連結 ${name} 同意 call`);
  }
  return out;
}
/** 同意算不算數，用資料庫自己的規則。 */
const consented = async (q: Query) => new Set((await q("select distinct candidate_id || ' ' || item as x from iv.consents where iv.consented(candidate_id, item)")).map((r) => r.x as string));

describe("從頭走一次", () => {
  test("備份、做完總表每一件事、還原、補做、開放：沒有任何已刪除、已結案、已撤回、已停用的又回來；登出、連結、退款也補上", T, async () => {
    w.need();
    const f = await firm(w, 60), g = await firm(w, 5), notice = (await w.sys("select id from iv.notices where tenant_id = $1", [f.tenant]))[0]!.id as string;
    const p: Record<string, Person> = {};
    for (const x of ["刪除", "結案", "到期", "後到期", "撤逐字稿", "撤留用", "撤線上", "撤了線上又同意", "新告知", "連結作廢", "移出面試官", "要求刪除", "要求更正", "撤了又同意", "只結束", "不動"]) p[x] = await person(f, notice, `虛構${x}`);
    const at = (x: string) => p[x]!.candidate, kit = fixtures(w.sys), second = await f.person({ is_admin: true }), hire = await f.person({ can_hire: true }), gone = await f.person();
    await w.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, iv.hash('mac')), ($3, $4, iv.hash('mac2'))", [f.tenant, f.iv.me, g.tenant, g.iv.me]);
    await as(f.lead, (q) => q("insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, true)", [f.tenant, f.job, hire.me]), w.app);
    await as(f.lead, (q) => q("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [f.tenant, at("移出面試官"), f.onJob.me]), w.app);
    const back = async (x: string, days: number) => w.sys("update iv.closings set closed_at = now() - make_interval(days => $2) where candidate_id = $1", [at(x), days]);
    const close = (x: string) => as(f.lead, (q) => closeCandidates(q, [at(x)], [p[x]!.interview]), w.app);
    // 備份之前就結案、快到期
    await withdraw(f, at("到期"), "keep"); await close("到期"); await back("到期", 40);
    await close("撤留用"); await back("撤留用", 40);
    const job2 = randomUUID();
    await as(hire, (q) => q("insert into iv.jobs (id, tenant_id, title, created_by) values ($1, $2, '虛構職缺二', $3)", [job2, f.tenant, hire.me]), w.app);
    await as(hire, (q) => setStatus(q, job2, "open"), w.app);
    const done = await paid(w, f), doing = await paid(w, f), file = path("journal");
    await journal(reader, file, "new"); // 平常就有在記
    const dir = path("copy");
    await backup(w.owner, dir);

    // ---- 備份之後 ----
    await close("刪除"); await as(f.lead, (q) => deleteCandidate(q, at("刪除"), p["刪除"]!.name), w.app);
    await close("結案"); await back("結案", 3);
    await as(f.iv, (q) => endInterview(q, p["只結束"]!.interview), w.app); await as(hire, (q) => setStatus(q, job2, "closed"), w.app);
    await withdraw(f, at("後到期"), "keep"); await close("後到期"); await back("後到期", 45);
    await withdraw(f, at("撤逐字稿"), "transcript"); await withdraw(f, at("撤留用"), "keep"); await withdraw(f, at("撤了又同意"), "transcript");
    await kit.consent(f.tenant, at("撤了又同意"), notice, "transcript");
    await withdraw(f, at("撤線上"), "call"); await withdraw(f, at("撤了線上又同意"), "call");
    await kit.consent(f.tenant, at("撤了線上又同意"), notice, "call");
    await as(null_, (q) => submitRequest(q, p["要求刪除"]!.token, "delete", ""), w.app);
    const fix = await as(null_, (q) => submitRequest(q, p["要求更正"]!.token, "correct", "我的秘密學歷寫錯了"), w.app);
    await as(f.lead, (q) => handleRequest(q, f.lead, fix, null, "改好了"), w.app);
    await as(f.lead, (q) => publishNotice(q, f.lead, "新版告知", 10, "hr@example.com"), w.app).catch(async () => { await kit.notice(f.tenant, "新版告知", 10); });
    const v2 = (await w.sys("select id from iv.notices where tenant_id = $1 order by version desc limit 1", [f.tenant]))[0]!.id as string;
    assert.notEqual(v2, notice);
    await kit.link(f.tenant, at("新告知"), v2);
    await as(f.lead, (q) => revokeInvite(q, p["連結作廢"]!.invite), w.app);
    await as(f.lead, (q) => unassignInterviewer(q, at("移出面試官"), f.onJob.me), w.app);
    await as(f.lead, (q) => q("delete from iv.job_members where job_id = $1 and account_id = $2", [f.job, f.onJob.me]), w.app);
    await as(f.lead, (q) => q("update iv.job_members set lead = false where job_id = $1 and account_id = $2", [f.job, hire.me]), w.app);
    await act(w.sean, "member.stop", `${f.tenant}/${f.other.me}`, "ops_set_member($1, $2, $3)", [`${f.tenant}/${f.other.me}`, false]);
    await as(f.admin, async (q) => {
      await q("update iv.memberships set active = false where account_id = $1", [gone.me]);
      await q("update iv.memberships set is_admin = false where account_id = $1", [second.me]);
      await q("update iv.memberships set can_hire = false where account_id = $1", [hire.me]);
    }, w.app);
    await act(w.sean, "company.stop", g.tenant, "ops_set_company($1, $2, $3)", [g.tenant, false]);
    await w.sys("update iv.devices set revoked_at = now() where tenant_id = $1", [f.tenant]);
    for (const o of [done, doing]) await act(w.sean, "refund", o.no, "ops_refund($1, $2)", [o.no]);
    await w.sys("select iv.pay_refunded($1, now())", [done.id]);
    await jobDb(w.owner).tx((q) => q("select * from iv.closing_run()"));
    assert.deepEqual((await w.sys("select name, status from iv.candidates where tenant_id = $1 and status = 'disabled' order by name", [f.tenant])).map((r) => r.name), ["虛構到期", "虛構後到期", "虛構撤留用"].sort(), "沒有測到到期停用");

    // ---- 出事前最後記一次 ----
    await journal(reader, file);
    const people = { admin: f.admin, second, lead: f.lead, hire, other: f.other, onJob: f.onJob, iv: f.iv, gone, gAdmin: g.admin, gLead: g.lead }, tokens = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.token]));
    const was = { sees: await sees(w.app, people, tokens), consented: await consented(w.sys) };
    const text = readFileSync(file, "utf8");
    clean("紀錄檔", text, ["虛構", "秘密", "example.com", "學歷", "告知", ...f.secrets, ...g.secrets]);
    assert.equal(statSync(file).mode & 0o077, 0, "別的帳號讀得到紀錄檔");
    for (const l of text.trim().split("\n")) assert.ok(Object.keys(JSON.parse(l)).every((k) => ["n", "at", "k", "id", "on", "h", "audit", "audit_at"].includes(k)), l);

    await fresh(async (to) => {
      const sys = (sql: string, params?: unknown[]) => to.owner.tx((q) => q(sql, params));
      await restore(to.owner, dir, shut);
      for (const who of [f.lead, null_]) await closedNow(who, to.app);
      await assert.rejects(open(to.owner, null, file), /no_redo/);
      await assert.rejects(open(to.owner, "verified", file), /no_redo/, "沒補做過，寫理由也不能開");
      // 先看沒有補做的話會怎樣：真的會倒退，這個檢查才有意義
      const unlocked = async <R>(f2: () => Promise<R>) => { await usage(to, "grant"); try { return await f2(); } finally { await usage(to, "revoke"); } };
      const bad = await unlocked(async () => ({ sees: await sees(to.app, people, tokens), consented: await consented(sys) }));
      const extra = (now: Set<string>, then: Set<string>) => [...now].filter((x) => !then.has(x));
      for (const [x, id] of [...["刪除", "結案", "後到期", "撤留用"].map((y) => [y, at(y)]), ["只結束", `interviews ${p["只結束"]!.interview}`], ["職缺結束", `jobs ${job2}`]]) assert.ok(extra(bad.sees, was.sees).some((y) => y.includes(id!)), `沒有測到：${x}`);
      for (const x of ["撤逐字稿 transcript", "撤留用 keep", "撤線上 call", "新告知 transcript", "新告知 call", "刪除 transcript", "結案 ai_score"]) { const [a, item] = x.split(" "); assert.ok(extra(bad.consented, was.consented).includes(`${at(a!)} ${item}`), `沒有測到：${x}`); }
      for (const x of ["other ", "gone ", "gAdmin ", "onJob ", "連結 連結作廢"]) assert.ok(extra(bad.sees, was.sees).some((y) => y.startsWith(x)), `沒有測到：${x}`);

      const r = await redo(to.owner, file, all());
      assert.deepEqual(r.problems, []);
      await closedNow(f.lead, to.app); // 補做完還是關著，要有人開
      const state = async () => sys(`select (select json_agg(x order by x::text) from (select id, status from iv.candidates) x) as c, (select count(*)::int from iv.consents) as s, (select count(*)::int from iv.requests) as r, (select count(*)::int from iv.quota_ledger) as l,
        (select json_agg(x order by x::text) from (select account_id, active, is_admin, can_hire, ops_was_active, tenant_id from iv.memberships) x) as m, (select json_agg(x order by x::text) from (select trade_no, status from iv.pay_orders) x) as o`);
      const once = await state(), again = await redo(to.owner, file, all());
      assert.deepEqual([await state(), again.done, again.problems], [once, {}, []], "重複執行不能有影響");
      assert.equal((await sys("select count(*)::int as n from pg_trigger t join pg_class c on c.oid = tgrelid where c.relnamespace = 'iv'::regnamespace and tgenabled <> 'O'"))[0]!.n, 0, "有觸發器還關著");
      await open(to.owner, null, file);
      assert.equal((await to.owner.tx(status)).closed, false);

      // ---- 核心：開放之後，每個人看得到的、每個算數的同意，都不能比出事前多 ----
      const now = { sees: await sees(to.app, people, tokens), consented: await consented(sys) };
      assert.deepEqual(extra(now.consented, was.consented), [], "撤回的同意又算數了");
      // 補做的撤回是新的一筆，編號不同；算不算數上面比過了
      assert.deepEqual(extra(now.sees, was.sees).filter((x) => !/ consents /.test(x)), []);
      for (const who of [f.other, gone, g.admin, g.lead]) assert.deepEqual(await as(who, (q) => q("select 1 from iv.candidates union all select 1 from iv.jobs"), to.app), []);
      const names = JSON.stringify([await as(f.lead, (q) => q("select * from iv.candidates"), to.app), await as(f.lead, (q) => q("select * from iv.lines"), to.app), await as(f.admin, (q) => q("select actor, action, target, detail, at from iv.audit"), to.app)]);
      clean("還原之後", names, ["虛構刪除"]);
      assert.ok(names.includes("虛構不動說的秘密"), "沒事的人也不見了");
      assert.ok(was.consented.has(`${at("撤了又同意")} transcript`) && now.consented.has(`${at("撤了又同意")} transcript`), "撤回之後又同意的，以最後一次為準");
      assert.ok(was.consented.has(`${at("撤了線上又同意")} call`) && now.consented.has(`${at("撤了線上又同意")} call`), "線上會議撤回之後又同意的，以最後一次為準");
      // 只撤回線上會議的：逐字稿同意照舊，但不能再用線上會議開始，也不能再收線上的句子
      assert.ok(now.consented.has(`${at("撤線上")} transcript`) && now.sees.has("連結 撤線上 同意 transcript") && !now.sees.has("連結 撤線上 同意 call"));
      const off = p["撤線上"]!.interview;
      await assert.rejects(as(f.iv, (q) => startInterview(q, off, "call"), to.app), /no_call_consent/);
      await assert.rejects(as(f.iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms, way) values ($1, $2, $3, 'candidate', '線上的一句', 0, 1, 'call')", [f.tenant, off, randomUUID()]), to.app), /no_call_consent/);
      // 結案的時間照原本的，30 天不重算；到期的就是停用
      const when = async (q: Query) => q("select candidate_id, closed_at, disabled_at is not null as off, keep_at from iv.closings where candidate_id is not null order by 1");
      assert.deepEqual(await when(sys), await when(w.sys));
      const ended = async (q: Query) => q("select ended_at from iv.interviews where id = $1", [p["只結束"]!.interview]);
      assert.deepEqual(await ended(sys), await ended(w.sys), "結束的時間要照原本的");
      assert.deepEqual((await sys("select 1 from iv.interviews i join iv.candidates c on c.id = i.candidate_id where c.status <> 'active' and i.status <> 'ended'")), [], "結案的人還有進行中的面試");
      const asks = await sys("select candidate_id, kind, handled_by, body from iv.requests order by kind");
      assert.deepEqual(asks.map((x) => [x.candidate_id, x.kind, x.handled_by]), [[at("要求更正"), "correct", null], [at("要求刪除"), "delete", null]]);
      clean("補登的要求", asks, ["秘密"]);
      // 營運停的，公司的管理員還是打不開；公司自己停的可以
      await assert.rejects(as(f.admin, (q) => q("update iv.memberships set active = true where account_id = $1", [f.other.me]), to.app), /member_stopped/);
      await as(f.admin, (q) => q("update iv.memberships set active = true where account_id = $1", [gone.me]), to.app);
      assert.deepEqual(await sys("select 1 from iv.devices where revoked_at is null"), [], "有電腦還登入著");
      // 退款：退完的就是退完；還在退的排回佇列，先問綠界，不直接再退一次
      assert.deepEqual(await sys("select trade_no, status, tried_at from iv.pay_orders where trade_no in ($1, $2) order by status", [done.no, doing.no]), [{ trade_no: done.no, status: "refunded", tried_at: null }, { trade_no: doing.no, status: "refunding", tried_at: null }].sort((a, b) => a.status.localeCompare(b.status)));
      const left = async (q: Query) => (await q("select iv.balance($1)::int as n from iv.tenants limit 1", [f.tenant]))[0]!.n;
      assert.equal(await left(sys), await left(w.sys), "退款的場次沒有收回");
      // 還原好的資料庫接著記；舊的那個時間線不能再接
      const l = await to.owner.tx(async (q) => { await q("grant iv_journal to current_user with inherit false, set true"); return asJournal(to.owner); });
      await journal(l, file);
      await assert.rejects(journal(reader, file), /database_went_back/);
      const kept = readJournal(file)!.facts.map((x) => `${x.kind} ${x.id}`);
      assert.ok(kept.includes(`deleted ${at("刪除")}`) && kept.includes(`withdrawn ${at("撤逐字稿")}:transcript`), "第二次出事時就不知道了");
    });
  });
});
describe("線上會議的說明改版", () => {
  test("備份之後說明改版，舊的同意不算數了：還原回舊版說明也不能又算數；逐字稿同意不受影響", T, async () => {
    w.need();
    const f = await firm(w, 5), { candidate } = await f.planned(), file = path("journal"), dir = path("copy");
    const now = async (q: Query) => (await q("select iv.consented($1, 'transcript') as t, iv.consented($1, 'call') as c", [candidate]))[0];
    const wording = (v: number) => w.owner.tx(async (q) => { await q("set local role iv_owner"); await q(`create or replace function iv.call_wording() returns integer language sql immutable set search_path = pg_catalog, pg_temp as $$ select ${v} $$`); });
    await journal(reader, file, "new");
    assert.deepEqual(await now(w.sys), { t: true, c: true });
    await backup(w.owner, dir);
    await wording(2);
    try {
      assert.deepEqual(await now(w.sys), { t: true, c: false });
      await journal(reader, file);
    } finally { await wording(1); }
    await fresh(async (to) => {
      const sys = (sql: string, params?: unknown[]) => to.owner.tx((q) => q(sql, params));
      await restore(to.owner, dir, shut);
      assert.deepEqual(await now(sys), { t: true, c: true }, "沒有測到：還原後舊的同意又算數");
      assert.deepEqual((await redo(to.owner, file, all())).problems, []);
      assert.deepEqual(await now(sys), { t: true, c: false });
    });
  });
});
const null_: Who = { me: null, tenant: null };
const withdraw = (f: Firm, id: string, item: string) => as(f.lead, (q) => withdrawFor(q, id, item), w.app);
const usage = (to: Pg, how: "grant" | "revoke") => to.owner.tx(async (q) => { await q("set local role iv_owner"); await q(`${how} usage on schema iv ${how === "grant" ? "to" : "from"} iv_app, iv_pay, iv_job`); });

describe("不知道的時候不能當成沒事", () => {
  test("紀錄缺了、壞了、斷了一段、是別的網站的：列出問題、維持關著、連結全部作廢；要有人寫理由確認才開", T, async () => {
    w.need();
    const f = await firm(w, 5), a = await f.planned(), b = await f.planned(), file = path("journal"), dir = path("copy");
    await as(f.lead, (q) => closeCandidates(q, [a.candidate], []), w.app);
    await as(f.lead, (q) => deleteCandidate(q, a.candidate, "林測試"), w.app);
    await journal(reader, file, "new");
    await backup(w.owner, dir);
    await withdraw(f, b.candidate, "transcript");
    await journal(reader, file);
    const good = readFileSync(file, "utf8"), lines = good.trimEnd().split("\n"), write = (x: string) => { const to = path("journal"); writeFileSync(to, x); return to; };
    const covered = readJournal(file)!.covered!, other = path("journal");
    const alien = await openPostgres();
    try {
      await alien.owner.tx(install);
      await firm({ ...w, ...alien, sys: (sql, params) => alien.owner.tx((q) => q(sql, params)) } as World);
      await alien.owner.tx((q) => q("grant iv_journal to current_user with inherit false, set true"));
      await journal(asJournal(alien.owner), other, "new");
    } finally { await alien.close(); }
    const cases: [string, string, Date, string[]][] = [
      ["沒有檔案", join(home, "nowhere"), stopped(), ["journal_missing"]],
      ["空的檔案", write(""), stopped(), ["journal_damaged", "journal_gap", "journal_other"]],
      ["中間改過一個字", write(good.replace(/"on":true/, '"on":false')), stopped(), ["journal_damaged"]],
      ["中間少一行", write([...lines.slice(0, 1), ...lines.slice(2)].join("\n") + "\n"), stopped(), ["journal_damaged"]],
      ["最後一行沒寫完", write(good.slice(0, -20)), stopped(), ["journal_damaged"]],
      ["停止之後沒有再記", file, new Date(Date.parse(covered) - 30_000), ["journal_gap"]],
      ["別的網站", other, stopped(), ["journal_other"]]
    ];
    await fresh(async (to) => {
      await restore(to.owner, dir, shut);
      for (const [what, at, when, want] of cases) {
        const r = await redo(to.owner, at, all(when));
        for (const c of want) assert.ok(codes(r).includes(c), `${what}：${codes(r)}`);
        await assert.rejects(open(to.owner, null, file), /has_problems/, what);
        await closedNow(f.lead, to.app);
        assert.deepEqual(await to.owner.tx((q) => q("select 1 from iv.invites where revoked_at is null")), [], `${what}：連結還有效`);
      }
      for (const bad of ["", " ", "請問 ming@example.com", "客戶 0912-345-678", "王小明說可以", "verified 王小明"]) await assert.rejects(open(to.owner, bad, file), /bad_reason/);
      await closedNow(f.lead, to.app);
      await open(to.owner, "verified", file);
      assert.equal((await as(f.lead, (q) => q("select 1 from iv.candidates"), to.app)).length, 1);
      const [last] = await to.owner.tx((q) => q("select action, reason, detail from iv_restore.log order by id desc limit 1"));
      assert.deepEqual([last!.action, last!.reason, codes(last!.detail)], ["open", "verified", ["journal_other"]], "誰在有問題時開放的，要查得到");
      await assert.rejects(redo(to.owner, file, all()), /not_closed/, "開著的網站不能補做");
      // 再關一次，上一次的補做就不算數
      await to.owner.tx(shut);
      await assert.rejects(open(to.owner, "verified", file), /no_redo/);
    });
  });

  test("記到一半的那一筆：檔案接不下去就說出來，不自己修；最後少掉幾行會變成斷了一段", T, async () => {
    w.need();
    const f = await firm(w), file = path("journal"), { candidate } = await f.planned();
    await assert.rejects(journal(reader, file), /journal_missing/, "路徑打錯不能默默開新的");
    assert.ok(!existsSync(file));
    await journal(reader, file, "new");
    await assert.rejects(journal(reader, file, "new"), /journal_exists/);
    const before = readFileSync(file, "utf8"), first = readJournal(file)!;
    // 還沒提交的看不到，但下一次一定補上：時間比「記到的時間」早也一樣
    let go!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => { go = r; }), did = new Promise<void>((r) => { ready = r; });
    const slow = as(f.lead, async (q) => { await withdrawFor(q, candidate, "transcript"); ready(); await gate; }, w.app);
    await did;
    assert.equal((await journal(reader, file)).added, 0);
    go(); await slow;
    const r = await journal(reader, file);
    assert.equal(r.added, 1);
    assert.ok(readJournal(file)!.facts.some((x) => x.id === `${candidate}:transcript` && x.at < r.covered));
    assert.equal((await journal(reader, file)).added, 0, "沒有新的就不重複記");
    writeFileSync(file, before);
    assert.equal(readJournal(file)!.covered, first.covered, "後面少掉的，記到的時間要跟著變早");
    writeFileSync(file, before.slice(0, -5));
    await assert.rejects(journal(reader, file), /journal_torn/);
    assert.equal(readFileSync(file, "utf8"), before.slice(0, -5), "壞掉的檔案不能再往下寫");
  });

  test("退過款但訂單對不起來的、補做後沒有管理員的：列出來，不自己猜，也不能直接開放", T, async () => {
    w.need();
    const f = await firm(w), file = path("journal"), dir = path("copy"), { me } = await f.person();
    await backup(w.owner, dir);
    const late = await paid(w, f);
    await act(w.sean, "refund", late.no, "ops_refund($1, $2)", [late.no]);
    await w.sys("select iv.pay_refunded($1, now())", [late.id]);
    await as(f.admin, (q) => q("update iv.memberships set is_admin = true where account_id = $1", [me]), w.app);
    await as({ me, tenant: f.tenant }, (q) => q("update iv.memberships set active = false where account_id = $1", [f.admin.me]), w.app);
    await journal(reader, file, "new");
    await fresh(async (to) => {
      await restore(to.owner, dir, shut);
      const r = await redo(to.owner, file, all());
      // 紀錄檔是備份之後才開始的，對不出是不是同一個網站，所以也要人確認
      assert.deepEqual(r.problems, [{ code: "journal_other" }, { code: "refund_gone", id: late.no }, { code: "no_admin", id: f.tenant }]);
      assert.equal((await to.owner.tx((q) => q("select active from iv.memberships where account_id = $1", [f.admin.me])))[0]!.active, false, "停用的人不能因為沒有別的管理員就留著");
      await assert.rejects(open(to.owner, null, file), /has_problems/);
      // 確認過、開放之後，這個檔接不上：不會默默接，換新檔就能繼續
      await open(to.owner, "verified", file);
      await to.owner.tx((q) => q("grant iv_journal to current_user with inherit false, set true"));
      await assert.rejects(journal(asJournal(to.owner), file), /journal_apart/);
      assert.ok((await journal(asJournal(to.owner), file, "restart")).archived);
      assert.equal((await journal(asJournal(to.owner), file)).added, 0);
    });
  });
});

describe("指令與權限", () => {
  test("出事時先停掉舊的：網站馬上寫不進去，還能記最後一次；沒有還原就直接恢復。還原出來、還沒補做的不能記", T, async () => {
    w.need();
    const f = await firm(w), file = path("journal"), dir = path("copy"), { candidate } = await f.planned();
    await journal(reader, file, "new");
    await backup(w.owner, dir);
    await withdraw(f, candidate, "transcript");
    const at = await w.owner.tx(halt);
    try {
      await closedNow(f.lead, w.app);
      await assert.rejects(withdraw(f, candidate, "keep"), /permission denied/);
      await assert.rejects(redo(w.owner, file, all()), /not_closed/, "沒有還原的資料庫不能補做");
      await journal(reader, file);
      assert.ok(readJournal(file)!.facts.some((x) => x.id === `${candidate}:transcript`));
      await fresh(async (to) => {
        await restore(to.owner, dir, shut);
        await to.owner.tx((q) => q("grant iv_journal to current_user with inherit false, set true"));
        await assert.rejects(journal(asJournal(to.owner), file), /site_closed/, "還原後先記一次，會把中間那一段蓋掉");
        await assert.rejects(to.owner.tx(halt), /site_closed/, "也不能用 stop 繞過");
        assert.deepEqual(codes(await redo(to.owner, file, all(new Date(at)))), ["journal_gap"], "停止後不到一分鐘記的，還在做的那幾筆可能沒有記到");
      });
    } finally { await open(w.owner, null, null); }
    assert.equal((await as(f.lead, (q) => q("select 1 from iv.candidates"), w.app)).length, 1);
  });
  test("記紀錄的帳號只執行得了三個函式：讀不到任何一張表，也關不了網站", T, async () => {
    w.need();
    for (const sql of ["select 1 from iv.candidates", "select 1 from iv.audit", "select 1 from iv_restore.log", "revoke usage on schema iv from iv_app", "insert into iv_restore.log (action) values ('open')"]) await assert.rejects(reader.tx((q) => q(sql)), sql);
    for (const who of ["iv_app", "iv_pay", "iv_job", "iv_ops"]) assert.equal((await w.sys("select has_schema_privilege($1, 'iv_restore', 'usage') as x", [who]))[0]!.x, false, who);
  });
  test("打錯的不碰資料庫；沒有設定、帳號不對、資料庫出錯都說得清楚，不印網址與內容", T, async () => {
    w.need();
    const said: string[] = [], say = (x: string) => { said.push(x); }, never = async (): Promise<Db> => assert.fail("打錯了還連資料庫");
    for (const a of [[], ["opne"], ["open"], ["open", "--yes", "--confirm"], ["open", "--yes", "--reason", "x"], ["redo"], ["redo", "--stopped", "2027-03-03"], ["redo", "--stopped", "2027-03-03T14:05"], ["load"], ["journal", "--yes"], ["close", "x"]]) assert.equal(await main(a, say, never), 2, a.join(" "));
    const keep = { ...process.env }, file = path("journal");
    try {
      delete process.env.JOURNAL_FILE; delete process.env.JOURNAL_DATABASE_URL; delete process.env.RESTORE_DATABASE_URL;
      assert.equal(await main(["journal"], say), 1);
      assert.match(said.at(-1)!, /JOURNAL_FILE is missing/);
      assert.equal(await main(["status"], say), 1);
      assert.match(said.at(-1)!, /RESTORE_DATABASE_URL is missing/);
      process.env.JOURNAL_FILE = file; process.env.JOURNAL_DATABASE_URL = readerUrl;
      assert.equal(await main(["journal", "--new"], say), 0, said.at(-1));
      assert.ok(readJournal(file)!.covered);
      process.env.JOURNAL_DATABASE_URL = w.url; // 營運的帳號不能拿來記
      assert.equal(await main(["journal"], say), 1);
      assert.match(said.at(-1)!, /wrong_login/);
      process.env.JOURNAL_DATABASE_URL = "postgres://u:test-only-secret@127.0.0.1:1/x";
      assert.equal(await main(["journal"], say), 1);
      clean("印出來的", said, ["test-only", "127.0.0.1", "postgres://"]);
    } finally { process.env = keep; }
  });
});
