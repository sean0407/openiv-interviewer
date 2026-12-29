// 結案、刪除、滿 30 天停用（驗收 IV11）。約定在 CONTRACT.md「結案、匯出、刪除」與 tests/closing-kit.ts 開頭。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { as, localDb, type Db, type Query, type Who } from "../core/db.ts";
import * as closing from "../core/closing.ts";
import { closingKit, DOWN, jobDb, script, UP } from "./closing-kit.ts";
import { explained, LIMIT, outcome, refused } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = closingKit(() => on);
type Room = Awaited<ReturnType<typeof k.ready>>;
const NO = ["not_found", "forbidden"];
const add = (r: Room, table: string, v: Record<string, unknown>) => k.f.add(table, { tenant_id: r.tenant, candidate_id: r.candidate, ...v });
const keep = (r: Room, granted = true) => k.f.consent(r.tenant, r.candidate, r.notice, "keep", granted);
/** 不是這個職缺的負責人：同公司的每一種人、別家公司、換掉公司、沒有身分。 */
async function strangers(r: Room): Promise<[string, Who][]> {
  const far = await k.company();
  return [["管理員", r.admin], ["別的負責人", r.other], ["被指派的面試官", r.iv], ["職缺成員", r.onJob], ["別家公司的負責人", far.lead], ["別家的人換成這家公司", { me: far.lead.me, tenant: r.tenant }],
    ["這家的負責人換成別家", { me: r.lead.me, tenant: far.tenant }], ["沒有身分", { me: null, tenant: null }], ["只有公司", { me: null, tenant: r.tenant }], ["只有人", { me: r.lead.me, tenant: null }]];
}

describe("誰能做", () => {
  test("只有這個職缺的負責人：看、結案、匯出、刪除，其他人一律像不存在；什麼都沒變", LIMIT, async () => {
    const r = await k.ready(), done = await k.interview(r);
    await k.shut(r.lead, [done]);
    const all = await strangers(r); // 先備好，不然會多出別家公司的稽核
    const before = [await k.sys("select * from iv.candidates where id = any($1) order by id", [[r.candidate, done.candidate]]), await k.closing(done), await k.sys("select count(*) from iv.audit")];
    for (const [what, who] of all) {
      await refused(k.person(who, r), NO, `${what}看`);
      await refused(k.shut(who, [r]), NO, `${what}結案`);
      await refused(k.raw.close(who, [r.candidate]), NO, `${what}直接結案`);
      await refused(k.drop(who, done), NO, `${what}刪除`);
      await refused(k.raw.drop(who, done.candidate), NO, `${what}直接刪除`);
      // 答錯姓名也不能說「姓名不一樣」，那等於說有這個人
      await refused(k.drop(who, done, "不是這個人"), NO, `${what}猜姓名`);
      for (const kind of ["copy", "company"]) { await refused(k.save(who, done, kind), NO, `${what}匯出`); await refused(k.raw.note(who, done.candidate, kind), NO, `${what}直接記匯出`); }
      const seen = await k.list(who).catch(() => ({ jobs: [], people: [] }));
      assert.ok(!seen.people.some((p) => [r.candidate, done.candidate].includes(p.id)), what);
    }
    for (const id of [randomUUID(), "亂打", "", null, undefined, {}, [r.candidate]]) {
      await refused(k.run(r.lead, (q) => closing.person(q, id)), NO, `看 ${id}`);
      await refused(k.run(r.lead, (q) => closing.closeCandidates(q, [id], [])), NO, `結案 ${id}`);
      await refused(k.run(r.lead, (q) => closing.deleteCandidate(q, id, "林測試")), NO, `刪 ${id}`);
      await refused(k.run(r.lead, (q) => closing.exportFile(q, id, "copy")), NO, `匯出 ${id}`);
    }
    assert.deepEqual([await k.sys("select * from iv.candidates where id = any($1) order by id", [[r.candidate, done.candidate]]), await k.closing(done), await k.sys("select count(*) from iv.audit")], before);
  });

  test("一批裡有一位不行，整批都不動；離開負責人之後馬上不行", LIMIT, async () => {
    const r = await k.ready(), far = await k.ready();
    await refused(k.shut(r.lead, [r, far]), NO);
    await refused(k.raw.close(r.lead, [r.candidate, far.candidate]), NO);
    assert.deepEqual([await k.status(r), await k.status(far)], ["active", "active"]);
    const second = await k.person_(r, "第二位負責人");
    await k.shut(second, [r]);
    await k.run(r.lead, (q) => q("delete from iv.job_members where job_id = $1 and account_id = $2", [r.job, second.me]));
    await refused(k.drop(second, r), NO);
    await refused(k.save(second, r, "copy"), NO);
  });

  test("網站不能繞過：直接改狀態、直接刪、自己寫或改結案紀錄、自己叫排程", LIMIT, async () => {
    const r = await k.ready();
    const t = [r.tenant, r.job, r.candidate];
    const tries: [string, string, unknown[]][] = [
      ["改狀態", "update iv.candidates set status = 'closed' where id = $1", [r.candidate]],
      ["刪除", "delete from iv.candidates where id = $1", [r.candidate]],
      ["自己結案", "insert into iv.closings (tenant_id, job_id, candidate_id) values ($1, $2, $3)", t],
      ["停用", "select * from iv.closing_run(1)", []],
      ["算同意", "select iv.keep_time($1)", [r.candidate]]
    ];
    for (const [what, sql, params] of tries) assert.equal(await outcome(k.run(r.lead, (q) => q(sql, params))), "forbidden", what);
    await k.shut(r.lead, [r]);
    assert.equal(await outcome(k.run(r.lead, (q) => q("update iv.candidates set status = 'active' where id = $1", [r.candidate]))), "forbidden", "改回進行中");
    for (const col of ["closed_at", "reminded_at", "keep_at", "exported_at", "deleted_at", "disabled_at"])
      assert.equal(await outcome(k.run(r.lead, (q) => q(`update iv.closings set ${col} = now() where candidate_id = $1`, [r.candidate]))), "forbidden", col);
    // 姓名與 Email 還是能改
    await k.run(r.lead, (q) => q("update iv.candidates set name = name, email = email where id = $1", [r.candidate]));
  });

  test("排程身分只能執行兩個函式（停用、刪除公司）：讀不到、寫不了任何一張表，也不能登入", LIMIT, async () => {
    const r = await k.ready(), job = jobDb(on);
    for (const { t } of await k.sys("select format('iv.%I', relname) as t from pg_class where relnamespace = 'iv'::regnamespace and relkind in ('r', 'p', 'v', 'm')")) assert.equal(await outcome(job.tx((q) => q(`select 1 from ${t}`))), "forbidden", t);
    await refused(job.tx((q) => q("select iv.delete_candidate($1, '林測試')", [r.candidate])), ["forbidden"]);
    await refused(job.tx((q) => q("select iv.close_candidates(array[$1::uuid], null)", [r.candidate])), ["forbidden"]);
    const can = await k.sys("select p.proname from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.prorettype <> 'trigger'::regtype and has_function_privilege('iv_job', p.oid, 'execute') order by 1");
    assert.deepEqual(can, [{ proname: "closing_run" }, { proname: "leave_run" }, { proname: "role_mail_all" }, { proname: "role_mail_sent" }]);
    assert.deepEqual(await k.sys("select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin from pg_roles where rolname = 'iv_job'"), [{ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: false }]);
    assert.deepEqual(await k.sys("select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname in ('iv_job', 'iv_app')"), []);
  });

  test("新的函式都固定 search_path，沒有開放給所有人", LIMIT, async () => {
    const names = ["assigned_sees", "assigned_sees_interview", "close_candidates", "closing_counts", "closing_due", "closing_last_day", "closing_run", "delete_candidate", "keep_time", "note_export", "note_keep"];
    const rows = await k.sys("select proname, proconfig::text as set, exists (select 1 from aclexplode(coalesce(proacl, acldefault('f', proowner))) where grantee = 0) as open from pg_proc where pronamespace = 'iv'::regnamespace and proname = any($1) order by 1", [names]);
    assert.deepEqual(rows.map((r) => r.proname), names);
    for (const r of rows) { assert.match(r.set ?? "", /search_path=pg_catalog, pg_temp/, r.proname); assert.equal(r.open, false, r.proname); }
  });
});

describe("結案", () => {
  test("狀態、時間、紀錄一起寫；重送與重複的 id 不重算；看得到最後一天", LIMIT, async () => {
    const r = await k.ready(), b = await k.interview(r), start = Date.now();
    assert.equal(await k.shut(r.lead, [r, r, b]), 2);
    const one = await k.closing(r);
    assert.ok(one && one.closed_at.getTime() >= start - 1000 && one.closed_at.getTime() <= Date.now() + 1000);
    assert.deepEqual([one.tenant_id, one.job_id, one.reminded_at, one.keep_at, one.exported_at, one.deleted_at, one.disabled_at], [r.tenant, r.job, null, null, null, null, null]);
    assert.equal(await k.shut(r.lead, [r, b]), 0, "已經結案的不算");
    assert.deepEqual(await k.closing(r), one, "重送不能重算 30 天");
    const p = await k.person(r.lead, r), day = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
    assert.deepEqual([p.status, p.last_day, p.kept, p.asked, p.live, p.planned], ["closed", day(new Date(one.closed_at.getTime() + 30 * 86400_000)), false, false, [], 0]);
    assert.deepEqual(p.closed_at, one.closed_at);
  });

  test("輸入不對：說得出原因，什麼都不動；200 位可以，201 位不行", LIMIT, async () => {
    const r = await k.ready();
    for (const [ids, live] of [[[], []], [null, []], ["x", []], [[r.candidate], null], [[r.candidate], "x"]] as [unknown, unknown][]) await refused(k.run(r.lead, (q) => closing.closeCandidates(q, ids, live)), ["refused"], JSON.stringify([ids, live]));
    await refused(k.run(r.lead, (q) => closing.closeCandidates(q, [r.candidate], ["亂打"])), [...NO, "refused"]);
    const many = (await k.sys("insert into iv.candidates (tenant_id, job_id, name, email) select $1, $2, '很多人' || n, 'many' || n || '@example.com' from generate_series(1, 200) n returning id", [r.tenant, r.job])).map((x) => ({ candidate: x.id as string }));
    for (const go of [() => k.shut(r.lead, [r, ...many]), () => k.raw.close(r.lead, [r, ...many].map((x) => x.candidate))]) await refused(go(), ["too_many_closed"]);
    await refused(k.raw.close(r.lead, []), ["refused"]);
    assert.equal(await k.status(r), "active");
    assert.equal(await k.shut(r.lead, many), 200);
  });

  test("進行中與排好的面試一起結束，佔住的場次放回來，沒開始過的不算開始；帳本沒有多出來", LIMIT, async () => {
    const c = await k.company(), live = await k.interview(c, { status: "live", talk: [] }), plan = await k.another(live, c, "planned"), old = await k.another(live);
    const held = async () => (await k.sys("select iv.pending($1)::int as n", [c.tenant]))[0]!.n, bill = () => k.sys("select * from iv.quota_ledger where tenant_id = $1 order by id", [c.tenant]);
    const kept = await k.sys("select * from iv.interviews where id = $1", [old.id]), money = await bill();
    assert.equal(await held(), 1);
    const p = await k.person(c.lead, live);
    assert.deepEqual([p.live.map((m) => m.id), p.planned], [[live.id], 1]);
    await k.shut(c.lead, [live], [live.id]);
    const rows = await k.sys("select id, status, started_at, ended_at from iv.interviews where candidate_id = $1", [live.candidate]);
    const at = (id: string) => rows.find((x) => x.id === id)!;
    assert.ok(rows.every((x) => x.status === "ended"));
    assert.ok(at(live.id).ended_at >= at(live.id).started_at);
    assert.equal(at(plan.id).started_at, null);
    assert.equal(await held(), 0);
    assert.deepEqual(await k.sys("select * from iv.interviews where id = $1", [old.id]), kept, "早就結束的時間不變");
    assert.deepEqual(await bill(), money);
  });

  test("畫面上沒看到的進行中面試：說改過了，不會默默結束；沒說是哪一場也一樣", LIMIT, async () => {
    const r = await k.ready({ status: "live" }), other = await k.ready();
    for (const live of [[], [other.id], [randomUUID()]]) await refused(k.shut(r.lead, [r], live), ["changed"], JSON.stringify(live));
    await refused(k.raw.close(r.lead, [r.candidate], null), ["changed"]);
    // 清單裡混進 null 時，SQL 的「不在清單裡」會變成不確定，不能就這樣放過
    for (const live of [[null], [null, other.id], [other.id, null]]) await refused(k.raw.close(r.lead, [r.candidate], live as string[]), ["changed"], JSON.stringify(live));
    const ok = await k.interview(r);
    await refused(k.shut(r.lead, [ok, r], []), ["changed"]);
    assert.deepEqual([await k.status(r), await k.status(ok)], ["active", "active"], "整批不動");
    assert.equal(await k.closing(ok), undefined);
  });

  test("結案後：不能開始、記錄、評分、決定、發連結、新增同意；本人的要求與撤回還可以", LIMIT, async () => {
    const r = await k.ready({ status: "live" }), plan = await k.another(r, r, "planned"), { token } = await k.f.link(r.tenant, r.candidate, r.notice), said = (await keep(r)).id as string;
    await k.shut(r.lead, [r], [r.id]);
    await refused(k.run(r.iv, (q) => q("select iv.start_interview($1, 'manual')", [plan.id])), ["interview_ended", "candidate_closed"]);
    await explained(k.run(r.iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, gen_random_uuid(), 'candidate', '晚到', 0, 1)", [r.tenant, r.id])), "晚到的句子");
    await refused(k.submit(r, r.iv), ["candidate_closed"]);
    await refused(k.decide(r, r.lead), ["candidate_closed"]);
    await refused(k.run(r.lead, (q) => q("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [r.tenant, r.candidate, r.notice, "c".repeat(64)])), ["candidate_closed"]);
    await as({ me: null, tenant: null }, (q) => q("select iv.invite_request($1, 'delete', '請刪除')", [token]), on);
    assert.equal((await k.person(r.lead, r)).asked, true);
    const own = (granted: boolean, seen: string | null) => as({ me: null, tenant: null }, (q) => q("select iv.invite_consent($1, 'keep', $2, $3)", [token, granted, seen]), on);
    await refused(own(true, said), ["candidate_closed"], "結案後才同意");
    assert.ok((await k.closing(r))!.keep_at);
    await own(false, said);
    assert.equal((await k.closing(r))!.keep_at, null, "撤回就清掉");
  });

  test("結案、停用後不能再排面試：網站與資料庫擁有者都一樣；進行中的人還可以", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c), open = await k.interview(c);
    const plan = (x: Room) => (q: Query) => q("insert into iv.interviews (tenant_id, candidate_id, standard_id, mode) values ($1, $2, $3, 'room')", [x.tenant, x.candidate, x.standard]);
    const n = async (x: Room) => (await k.sys("select 1 from iv.interviews where candidate_id = $1", [x.candidate])).length;
    await k.shut(c.lead, [r]);
    await refused(k.run(c.lead, plan(r)), ["candidate_closed"], "結案");
    await refused(on.tx(plan(r)), ["candidate_closed"], "結案，直接寫");
    await k.aged(r, 31); await k.daily();
    assert.equal(await k.status(r), "disabled");
    await refused(k.run(c.lead, plan(r)), ["candidate_closed"], "停用");
    assert.equal(await n(r), 1);
    await k.run(c.lead, plan(open));
    assert.equal(await n(open), 2);
  });

  test("結案前列得出誰還沒交分：只列開始過的、每人一次；交了就不列；我自己欠分另外說", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.iv, c.peer, c.lead] });
    await k.another(r);
    await k.another(r, r, "planned");
    const names = async () => (await k.person(r.lead, r)).owing.map((o) => o.account_id).sort();
    assert.deepEqual(await names(), [r.iv.me, r.peer.me, r.lead.me].sort());
    await k.put(r, r.iv, [3, 3, 3, 3], false);
    assert.deepEqual(await names(), [r.iv.me, r.peer.me, r.lead.me].sort(), "草稿不算交了");
    assert.equal((await k.person(r.lead, r)).locked, true);
    const one = await k.ready();
    await k.put(one, one.iv, [3, 3, 3, 3]);
    const p = await k.person(one.lead, one);
    assert.deepEqual([p.owing.map((o) => o.account_id), p.locked], [[one.peer.me], false]);
    const plan = await k.ready({ status: "planned" });
    assert.deepEqual((await k.person(plan.lead, plan)).owing, []);
  });
});

describe("30 天", () => {
  const due = async (closed: string, at: string) => (await k.sys("select iv.closing_due($1::timestamptz, $2::timestamptz) as x, iv.closing_last_day($1::timestamptz)::text as d", [closed, at]))[0]!;
  test("照台灣日期：結案當天不算，第 30 天整天還可以，隔天到期；和幾點、電腦的時區無關", LIMIT, async () => {
    for (const zone of ["UTC", "America/Los_Angeles", "Asia/Taipei"]) await on.tx(async (q) => {
      await q(`set local time zone '${zone}'`);
      const cases: [string, string, boolean, string][] = [
        ["2026-03-01T00:00+08", "2026-03-31T23:59:59.999+08", false, "2026-03-31"], ["2026-03-01T00:00+08", "2026-04-01T00:00+08", true, "2026-03-31"],
        ["2026-03-01T23:59:59.999+08", "2026-03-31T23:59:59.999+08", false, "2026-03-31"], ["2026-03-01T23:59:59.999+08", "2026-04-01T00:00+08", true, "2026-03-31"],
        // 台灣已經是隔天，UTC 還是前一天
        ["2026-03-01T16:30Z", "2026-04-01T15:59Z", false, "2026-04-01"], ["2026-03-01T16:30Z", "2026-04-01T16:00Z", true, "2026-04-01"],
        ["2028-02-01T12:00+08", "2028-03-02T23:59+08", false, "2028-03-02"], ["2026-12-15T12:00+08", "2027-01-15T00:00+08", true, "2027-01-14"]
      ];
      for (const [closed, at, want, last] of cases) assert.deepEqual((await q("select iv.closing_due($1::timestamptz, $2::timestamptz) as x, iv.closing_last_day($1::timestamptz)::text as d", [closed, at]))[0], { x: want, d: last }, `${zone} ${closed} ${at}`);
    });
    assert.equal((await due("2026-03-01T00:00+08", "2026-03-01T00:00+08")).x, false);
  });

  test("第 30 天不停用，第 31 天停用並記下時間與提醒；一筆資料都沒少；再跑一次完全不變", LIMIT, async () => {
    const c = await k.company(), last = await k.interview(c), late = await k.interview(c), active = await k.interview(c);
    await k.put(late, late.iv, [3, 3, 3, 3]);
    await k.shut(c.lead, [last, late]);
    await k.aged(last, 30, "00:00"); await k.aged(late, 31, "23:59:59");
    const count = () => k.sys(`select (select count(*) from iv.candidates) as a, (select count(*) from iv.lines) as b, (select count(*) from iv.scores) as c, (select count(*) from iv.resumes) as d, (select count(*) from iv.consents) as e`);
    const before = await count(), at = (await k.closing(late))!.closed_at;
    const first = await k.daily();
    assert.ok(first.disabled >= 1);
    assert.deepEqual([await k.status(last), await k.status(late), await k.status(active)], ["closed", "disabled", "active"]);
    const row = (await k.closing(late))!;
    assert.ok(row.disabled_at && row.reminded_at);
    assert.deepEqual([row.closed_at, row.deleted_at, row.candidate_id], [at, null, late.candidate]);
    assert.deepEqual(await count(), before, "不自動刪除");
    const all = () => k.sys("select (select jsonb_agg(c order by id) from iv.closings c) as a, (select jsonb_agg(c order by id) from iv.candidates c) as b, (select count(*) from iv.audit) as n"), then = await all();
    assert.deepEqual(await k.daily(), { disabled: 0, reminded: 0, more: false });
    assert.deepEqual(await all(), then, "重跑不能改任何東西");
    const log = (await k.audits(late.candidate)).at(-1)!;
    assert.deepEqual([log.actor, log.action, log.detail], [null, "candidates.update", { changed: ["status"] }]);
  });

  test("最後 7 天提醒一次；還早的不提醒；重跑不再提醒", LIMIT, async () => {
    const c = await k.company(), early = await k.interview(c), soon = await k.interview(c), kept = await k.interview(c);
    await keep(kept);
    await k.shut(c.lead, [early, soon, kept]);
    await k.aged(early, 23); await k.aged(soon, 24); await k.aged(kept, 24);
    assert.equal((await k.daily()).reminded, 1);
    const told = await Promise.all([early, soon, kept].map(async (r) => !!(await k.closing(r))!.reminded_at));
    assert.deepEqual(told, [false, true, false]);
    const when = (await k.closing(soon))!.reminded_at;
    assert.equal((await k.daily()).reminded, 0);
    assert.deepEqual((await k.closing(soon))!.reminded_at, when);
    await k.aged(soon, 31); await k.aged(early, 31);
    await k.daily();
    assert.deepEqual([await k.status(soon), (await k.closing(soon))!.reminded_at], ["disabled", when], "停用時保留先前提醒的時間");
    assert.ok((await k.closing(early))!.reminded_at, "沒提醒過就停用的，記停用那一刻");
  });

  test("留用同意：算數就不停用；不同意、撤回、舊告知都不算；停用後同意變了也不會自己恢復", LIMIT, async () => {
    const c = await k.company(), yes = await k.interview(c), no = await k.interview(c), back = await k.interview(c), old = await k.interview(c);
    await keep(yes); await keep(no, false); await keep(back); await keep(back, false); await keep(old);
    const v2 = await k.f.notice(c.tenant, "第二版告知");
    await k.f.link(c.tenant, old.candidate, v2);
    await k.shut(c.lead, [yes, no, back, old]);
    assert.deepEqual(await Promise.all([yes, no, back, old].map(async (r) => !!(await k.closing(r))!.keep_at)), [true, false, false, false], "keep_at 只在算數時有");
    const said = (await k.sys("select at from iv.consents where candidate_id = $1 and item = 'keep'", [yes.candidate]))[0]!.at;
    assert.deepEqual((await k.closing(yes))!.keep_at, said, "是本人同意的時間");
    for (const r of [yes, no, back, old]) await k.aged(r, 400);
    await k.daily();
    const all = () => Promise.all([yes, no, back, old].map(k.status));
    assert.deepEqual(await all(), ["closed", "disabled", "disabled", "disabled"]);
    assert.equal((await k.person(c.lead, yes)).kept, true);
    await keep(no);
    await k.daily();
    assert.equal(await k.status(no), "disabled");
    await keep(yes, false);
    assert.equal(await k.status(yes), "closed", "狀態等下一次排程才補記");
    assert.equal((await k.person(c.lead, yes)).status, "disabled", "過了最後一天才撤回：馬上算停用");
    await k.daily();
    assert.equal(await k.status(yes), "disabled");
  });

  test("分批：每次最多幾位，more 說還有沒有；sweep 會做完；所有公司都處理", LIMIT, async () => {
    await k.daily(); // 前面的檢查留下的先做完
    const a = await k.ready(), b = await k.ready(), rs: Room[] = [a, b];
    for (let i = 0; i < 3; i++) rs.push(await k.interview(a, { talk: [] }));
    for (const r of rs) { await k.shut(r.lead, [r]); await k.aged(r, 31); }
    assert.deepEqual(await k.daily(2), { disabled: 2, reminded: 0, more: true });
    assert.deepEqual(await closing.sweep(jobDb(on)), { disabled: 3, reminded: 0, done: true });
    for (const r of rs) assert.equal(await k.status(r), "disabled");
    assert.deepEqual(await closing.sweep(jobDb(on)), { disabled: 0, reminded: 0, done: true });
    for (const n of [0, -1, 1001]) await refused(k.daily(n), ["refused"]);
    // 一直說還有：最多叫 50 次就停，照實說沒做完
    let calls = 0;
    const endless: Db = { tx: (run) => run(async () => { calls += 1; return [{ disabled: 1, reminded: 2, more: true }]; }), end: async () => {} };
    assert.deepEqual([await closing.sweep(endless), calls], [{ disabled: 50, reminded: 100, done: false }, 50]);
  });

  test("公司停用時排程照樣跑：個資的期限不能因為沒付錢就不算", LIMIT, async () => {
    const r = await k.ready();
    await k.shut(r.lead, [r]); await k.aged(r, 31);
    await k.sys("update iv.tenants set status = 'suspended' where id = $1", [r.tenant]);
    await k.daily();
    assert.equal(await k.status(r), "disabled");
  });
});

test("停用後：面試官什麼都看不到，負責人還看得到、能刪除與下載本人的副本", LIMIT, async () => {
  const r = await k.ready();
  await add(r, "resumes", { body: "履歷" });
  await k.put(r, r.iv, [3, 3, 3, 3]); await k.putAi(r);
  const tables = [["candidates", "id", r.candidate], ["resumes", "candidate_id", r.candidate], ["consents", "candidate_id", r.candidate], ["interviews", "id", r.id], ["lines", "interview_id", r.id], ["scores", "interview_id", r.id], ["ai_scores", "interview_id", r.id]] as const;
  const seen = (who: Who) => Promise.all(tables.map(async ([t, c, id]) => (await k.run(who, (q) => q(`select 1 from iv.${t} where ${c} = $1`, [id]))).length > 0));
  await k.shut(r.lead, [r]);
  assert.deepEqual(await seen(r.iv), tables.map(() => true), "結案後 30 天內還看得到");
  await k.aged(r, 31); await k.daily();
  assert.deepEqual(await seen(r.iv), tables.map(() => false));
  assert.deepEqual(await seen(r.lead), tables.map(() => true));
  await refused(k.save(r.lead, r, "company"), ["candidate_disabled"]);
  assert.equal((await k.closing(r))!.exported_at, null);
  await k.save(r.lead, r, "copy");
  assert.ok((await k.closing(r))!.exported_at);
  await k.drop(r.lead, r);
  assert.equal(await k.status(r), undefined);
});

describe("過了最後一天就算停用，不等排程", () => {
  const TABLES = [["candidates", "id"], ["resumes", "candidate_id"], ["consents", "candidate_id"], ["interviews", "id"], ["lines", "interview_id"], ["scores", "interview_id"], ["ai_scores", "interview_id"]] as const;
  const seen = (who: Who, r: Room) => Promise.all(TABLES.map(async ([t, c]) => (await k.run(who, (q) => q(`select 1 from iv.${t} where ${c} = $1`, [c === "candidate_id" || t === "candidates" ? r.candidate : r.id]))).length > 0));
  const ALL = TABLES.map(() => true), NONE = TABLES.map(() => false);
  /** 每一種內容都有一份、已經結案的人。 */
  async function closed(more: { keep?: boolean } = {}) {
    const r = await k.ready();
    await add(r, "resumes", { body: "履歷" });
    await k.put(r, r.iv, [3, 3, 3, 3]); await k.putAi(r);
    await keep(r, more.keep === true);
    await k.run(r.lead, (q) => q("insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason) values ($1, $2, $3, 'no', '面試後決定不錄取')", [r.tenant, r.candidate, r.lead.me]));
    await k.shut(r.lead, [r]);
    return r;
  }
  const exports = async (r: Room) => (await k.audits(r.candidate)).filter((x) => /export/.test(x.action)).length;

  test("台灣日期的界線：最後一天 23:59 還沒停用，隔天 0:00 停用；同意留用的不停用；和電腦的時區無關", LIMIT, async () => {
    const r = await closed(), kept = await closed({ keep: true }), open = await k.ready();
    for (const x of [r, kept]) await k.sys("update iv.closings set closed_at = '2026-03-01T23:59:59+08' where candidate_id = $1", [x.candidate]);
    for (const zone of ["UTC", "America/Los_Angeles", "Asia/Taipei"]) await on.tx(async (q) => {
      await q(`set local time zone '${zone}'`);
      const off = async (x: Room, at: string) => (await q("select iv.stopped_at($1, $2::timestamptz) as x", [x.candidate, at]))[0]!.x;
      assert.deepEqual([await off(r, "2026-03-31T23:59:59.999+08"), await off(r, "2026-04-01T00:00+08")], [false, true], zone);
      assert.deepEqual([await off(kept, "2026-04-01T00:00+08"), await off(open, "2036-04-01T00:00+08")], [false, false], zone);
    });
  });

  test("排程沒跑：面試官看不到任何內容，留存檔不能下載；負責人還看得到、能給副本、能刪除，畫面是已停用", LIMIT, async () => {
    await k.daily(); // 前面的檢查留下的先做完
    const last = await closed(), late = await closed();
    await k.aged(last, 30, "00:00"); await k.aged(late, 31, "23:59:59");
    assert.deepEqual([await k.status(last), await k.status(late)], ["closed", "closed"], "前提：排程還沒跑");
    assert.deepEqual([await seen(last.iv, last), await seen(late.iv, late)], [ALL, NONE]);
    assert.deepEqual(await seen(late.lead, late), ALL);

    const p = await k.person(late.lead, late), list = await k.list(late.lead), count = list.jobs.find((j) => j.id === late.job)!;
    assert.deepEqual([p.status, p.disabled_at, list.people.map((x) => x.status), count.waiting, count.disabled], ["disabled", null, ["disabled"], 0, 1]);
    const other = await k.list(last.lead), count2 = other.jobs.find((j) => j.id === last.job)!;
    assert.deepEqual([(await k.person(last.lead, last)).status, other.people.map((x) => x.status), count2.waiting, count2.disabled], ["closed", ["closed"], 1, 0]);
    const { candidate, candidates } = await import("../core/candidates.ts"), { compare, history } = await import("../core/decisions.ts");
    assert.deepEqual([(await k.run(late.lead, (q) => candidate(q, late.candidate))).status, (await k.run(late.lead, (q) => candidates(q, late.job))).map((x) => x.status)], ["disabled", ["disabled"]], "應徵者頁與名單");
    assert.equal((await k.run(late.lead, (q) => history(q, late.candidate))).status, "disabled", "決定的紀錄頁");
    assert.deepEqual((await k.run(late.lead, (q) => compare(q, late.job))).stopped.map((x) => x.status), ["disabled"], "比較頁");

    await k.save(last.lead, last, "company");
    const before = await exports(late);
    await refused(k.save(late.lead, late, "company"), ["candidate_disabled"]);
    await refused(k.raw.note(late.lead, late.candidate, "company"), ["candidate_disabled"]);
    assert.deepEqual([await exports(late), (await k.closing(late))!.exported_at], [before, null], "被拒絕的不留紀錄");
    await k.save(late.lead, late, "copy");
    assert.ok((await k.closing(late))!.exported_at);

    const then = (await k.closing(late))!;
    assert.equal((await k.daily()).disabled, 1);
    const now = (await k.closing(late))!;
    assert.equal(await k.status(late), "disabled");
    assert.ok(now.disabled_at && now.reminded_at);
    assert.deepEqual({ ...now, disabled_at: null, reminded_at: null }, { ...then, disabled_at: null, reminded_at: null }, "排程只補記時間");
    assert.deepEqual([await seen(late.iv, late), await seen(late.lead, late)], [NONE, ALL]);

    const gone = await closed();
    await k.aged(gone, 31);
    await k.drop(gone.lead, gone);
    assert.equal(await k.status(gone), undefined, "還沒跑排程也能刪除");
  });

  test("同意留用的照常；最後一天前撤回，到最後一天為止還看得到；之後才撤回，馬上看不到", LIMIT, async () => {
    const early = await closed({ keep: true }), late = await closed({ keep: true });
    await k.aged(early, 30); await k.aged(late, 60);
    await keep(early, false);
    assert.deepEqual([await seen(early.iv, early), await seen(late.iv, late)], [ALL, ALL]);
    await k.save(late.lead, late, "company");
    await keep(late, false);
    assert.deepEqual([await k.status(late), await seen(late.iv, late)], ["closed", NONE]);
    await refused(k.save(late.lead, late, "company"), ["candidate_disabled"]);
    await k.aged(early, 31);
    assert.deepEqual(await seen(early.iv, early), NONE);
  });

  test("不是負責人問不出有沒有停用；算到某個時間的那一個，網站不能叫", LIMIT, async () => {
    const r = await closed();
    await k.aged(r, 31);
    const ask = (who: Who) => k.run(who, async (q) => (await q("select iv.stopped($1) as x", [r.candidate]))[0]!.x);
    assert.equal(await ask(r.lead), true);
    for (const [what, who] of await strangers(r)) assert.notEqual(await ask(who).catch(() => false), true, what);
    assert.equal(await outcome(k.run(r.lead, (q) => q("select iv.stopped_at($1, now())", [r.candidate]))), "forbidden");
    assert.equal(await outcome(k.run(r.lead, (q) => q("select iv.last_export($1)", [r.candidate]))), "forbidden");
  });
});

test("結案前下載過：結案後看得到最後一次的時間；別人的、被拒絕的不算；之後再下載就換新的", LIMIT, async () => {
  const c = await k.company(), r = await k.interview(c), never = await k.interview(c), owing = await k.interview(c, { team: [c.lead, c.iv] });
  await k.save(c.lead, r, "copy"); await k.save(c.lead, r, "company"); await k.save(c.lead, r, "copy");
  await refused(k.save(c.lead, owing, "company"), ["own_scores_first"]);
  const at = (await k.sys("select max(at) as at, count(*)::int as n from iv.audit where target = $1 and action like 'candidates.export%'", [r.candidate]))[0]!;
  assert.equal(at.n, 3);
  await k.shut(c.lead, [r, never, owing]);
  assert.deepEqual((await k.closing(r))!.exported_at, at.at, "是最後一次");
  assert.deepEqual((await k.person(c.lead, r)).exported_at, at.at);
  assert.deepEqual([(await k.closing(never))!.exported_at, (await k.closing(owing))!.exported_at], [null, null]);
  await k.save(c.lead, r, "company");
  assert.ok((await k.closing(r))!.exported_at > at.at);
});

test("已結案卻沒有結案紀錄（正常不會有）：清單和個人頁照樣讀得到，也不會自己停用", LIMIT, async () => {
  const c = await k.company(), rs = [await k.interview(c, { name: "沒有紀錄一" }), await k.interview(c, { name: "沒有紀錄二" }), await k.interview(c, { name: "有紀錄" })];
  await k.shut(c.lead, rs);
  await k.sys("delete from iv.closings where candidate_id = any($1)", [rs.slice(0, 2).map((r) => r.candidate)]);
  assert.deepEqual((await k.list(c.lead)).people.map((p) => p.name).sort(), ["有紀錄", "沒有紀錄一", "沒有紀錄二"].sort());
  const p = await k.person(c.lead, rs[0]!);
  assert.deepEqual([p.status, p.closed_at, p.last_day, p.exported_at], ["closed", null, null, null]);
});

describe("刪除", () => {
  const SECRET = { name: "刪測甲乙丙", email: "erase-9q2w@example.com", resume: "履歷秘密段KJ31", line: "逐字稿秘密句WX84", ask: "追問秘密PL67", body: "要求秘密MN25", result: "回覆秘密RT90", score: "評分理由秘密UV12", draft: "草稿秘密BC43", ai: "機器理由秘密DE56", quote: "引用秘密FG78", why: "決定理由秘密HI99" };
  /** 每一種資料都有一份的應徵者。 */
  async function full() {
    const r = await k.ready({ name: SECRET.name, email: SECRET.email, talk: [["interviewer", "請說"], ["candidate", SECRET.line], ["unknown", SECRET.quote]] });
    await add(r, "resumes", { body: SECRET.resume, follow_ups: JSON.stringify([{ ask: SECRET.ask, quote: SECRET.resume }]) });
    await keep(r);
    await add(r, "requests", { kind: "correct", body: SECRET.body, handled_by: r.lead.me, result: SECRET.result });
    await add(r, "requests", { kind: "delete", body: SECRET.body });
    await k.put(r, r.iv, [3, 3, 3, 3], true, SECRET.score);
    await k.put(r, r.peer, [3, 3, 3, 3], false, SECRET.draft);
    await k.f.add("ai_scores", { tenant_id: r.tenant, interview_id: r.id, skill_id: r.skills[0], standard_id: r.standard, score: 3, reason: SECRET.ai, line_ids: [r.lines[1]], quotes: [SECRET.quote], model: "fake" });
    await k.decide(r, r.lead, { reason: SECRET.why });
    return r;
  }

  test("要先結案、姓名一字不差；答錯不動", LIMIT, async () => {
    const r = await k.ready();
    await refused(k.drop(r.lead, r), ["close_first"]);
    await refused(k.raw.drop(r.lead, r.candidate), ["close_first"]);
    await k.shut(r.lead, [r]);
    for (const name of ["", " ", "林", "林測試 二", "林測 試", null, undefined, 1, ["林測試"]]) await refused(k.run(r.lead, (q) => closing.deleteCandidate(q, r.candidate, name)), ["bad_confirm"], `${JSON.stringify(name)}`);
    await refused(k.run(r.lead, (q) => q("select iv.delete_candidate($1, null)", [r.candidate])), ["bad_confirm"], "null");
    assert.equal(await k.status(r), "closed");
    await k.drop(r.lead, r, "  林測試 ");
    assert.equal(await k.status(r), undefined);
  });

  test("刪完找遍每一張表都沒有內容，也沒有相關的列；只留公司、職缺、時間與沒有個資的稽核；別的應徵者一筆不少", LIMIT, async () => {
    const r = await full(), other = await k.interview(r, { name: "留下的人", email: "stay@example.com" });
    await k.put(other, r.iv, [4, 4, 4, 4]);
    const words = Object.values(SECRET);
    for (const w of words) assert.ok((await k.where([w])).length, `假資料裡要先有 ${w}`);
    await k.shut(r.lead, [r]);
    await k.save(r.lead, r, "copy"); await k.save(r.lead, r, "company");
    const ids = await k.sys(`select id::text from iv.invites where candidate_id = $1 union select id::text from iv.consents where candidate_id = $1 union select id::text from iv.requests where candidate_id = $1
      union select id::text from iv.resumes where candidate_id = $1 union select id::text from iv.decisions where candidate_id = $1 union select id::text from iv.lines where interview_id = $2 union select id::text from iv.scores where interview_id = $2`, [r.candidate, r.id]);
    const row = (await k.closing(r))!, stay = () => k.sys("select (select count(*) from iv.lines where interview_id = $1) as a, (select count(*) from iv.scores where interview_id = $1) as b, (select count(*) from iv.candidates where id = $2) as c", [other.id, other.candidate]), kept = await stay();
    await k.drop(r.lead, r, SECRET.name);
    assert.deepEqual(await k.where(words), []);
    // 編號只能剩在稽核與帳本
    for (const id of [r.candidate, r.id, ...ids.map((x) => x.id)]) for (const t of await k.where([id])) assert.match(t, /^iv\.(audit|quota_ledger):/, t);
    const left = (await k.sys("select * from iv.closings where id = $1", [row.id]))[0]!;
    assert.deepEqual([left.tenant_id, left.job_id, left.closed_at, left.candidate_id], [r.tenant, r.job, row.closed_at, null]);
    assert.ok(left.deleted_at);
    const log = await k.audits(r.candidate);
    assert.ok(log.some((x) => x.action === "candidates.delete" && x.actor === r.lead.me), "看得出誰刪的");
    for (const x of await k.sys("select action, target, detail from iv.audit where tenant_id = $1", [r.tenant])) {
      assert.match(x.target, /^[0-9a-f-]{36}(:[0-9a-f-]{36})?$/, x.action);
      for (const key of Object.keys(x.detail)) assert.equal(key, "changed", x.action);
    }
    assert.deepEqual(await stay(), kept);
    await refused(k.drop(r.lead, r, SECRET.name), NO, "再刪一次");
    await refused(k.save(r.lead, r, "copy"), NO);
  });

  test("刪掉的面試，id 不能再用：扣過場、手動、沒扣場都一樣，別家公司也不行；帳本不變", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { status: "live" }), hand = await k.another(r), plan = await k.another(r, c, "planned"), far = await k.ready(), next = await k.interview(c);
    const bill = () => k.sys("select * from iv.quota_ledger where tenant_id = $1 order by id", [c.tenant]);
    const money = await bill();
    assert.ok(money.some((x) => x.interview_id === r.id), "這一場扣過");
    await k.shut(c.lead, [r], [r.id]);
    await k.drop(c.lead, r);
    assert.deepEqual(await bill(), money);
    for (const id of [r.id, hand.id, plan.id]) for (const [who, x] of [[c.lead, next], [far.lead, far]] as const)
      await refused(k.run(who, (q) => q("insert into iv.interviews (id, tenant_id, candidate_id, standard_id, mode) values ($1, $2, $3, $4, 'manual')", [id, x.tenant, x.candidate, x.standard])), ["interview_used"], id);
    await k.run(c.lead, (q) => q("insert into iv.interviews (tenant_id, candidate_id, standard_id, mode) values ($1, $2, $3, 'manual')", [c.tenant, next.candidate, c.standard]));
  });
});

describe("要處理的清單", () => {
  test("負責人看得到自己職缺的人與順序；管理員只有數量，沒有姓名；別人什麼都沒有", LIMIT, async () => {
    const c = await k.company(), make = (name: string) => k.interview(c, { name, talk: [] });
    const open = await make("進行中"), late = await make("晚結案"), early = await make("早結案"), off = await make("已停用"), kept = await make("留用"), asked = await make("要求刪除");
    await k.joined([open, late, early, off, kept, asked].map((r) => r.candidate));
    await keep(kept);
    await k.f.add("requests", { tenant_id: c.tenant, candidate_id: asked.candidate, kind: "delete", body: "請刪除" });
    await k.shut(c.lead, [late, early, off, kept]);
    await k.aged(late, 5); await k.aged(early, 10); await k.aged(off, 31); await k.aged(kept, 50); await k.daily();
    const mine = await k.list(c.lead);
    assert.deepEqual(mine.people.map((p) => p.name), ["要求刪除", "已停用", "早結案", "晚結案", "留用"]);
    assert.deepEqual(mine.people.map((p) => [p.asked, p.kept]), [[true, false], [false, false], [false, false], [false, false], [false, true]]);
    const n = { still_open: 0, waiting: 2, disabled: 1, asked: 1 };
    const pick = (x: closing.Overview) => { const j = x.jobs.find((j) => j.id === c.job)!; return { still_open: j.still_open, waiting: j.waiting, disabled: j.disabled, asked: j.asked }; };
    assert.deepEqual(pick(mine), n);
    await k.sys("update iv.jobs set status = 'closed' where id = $1", [c.job]);
    const after = await k.list(c.lead);
    assert.deepEqual(after.people.map((p) => p.name), ["要求刪除", "已停用", "早結案", "晚結案", "進行中", "留用"], "職缺結案了，人還在進行中的也要列");
    assert.equal(pick(after).still_open, 2);
    const boss = await k.list(c.admin);
    assert.deepEqual([boss.people, pick(boss).disabled, boss.jobs.find((j) => j.id === c.job)!.mine], [[], 1, false]);
    for (const w of ["進行中", "早結案", "要求刪除"]) assert.ok(!JSON.stringify(boss).includes(w), w);
    assert.ok(boss.jobs.every((j) => j.id === c.job || j.id === c.job2), "只有自己公司的職缺");
    for (const who of [c.other, c.iv, c.onJob, (await k.company()).admin]) {
      const x = await k.list(who);
      assert.deepEqual([x.people, x.jobs.some((j) => j.id === c.job)], [[], false]);
      assert.ok(!(await k.raw.counts(who)).some((j) => j.job_id === c.job));
    }
    assert.equal(boss.jobs.find((j) => j.id === c.job)!.led, true);
  });

  test("備份天數取自最新發布的告知頁；沒發布過是 null", LIMIT, async () => {
    const r = await k.ready();
    assert.equal((await k.person(r.lead, r)).backup_days, 23);
    await k.f.notice(r.tenant, "新版", 41);
    assert.equal((await k.person(r.lead, r)).backup_days, 41);
    await k.sys("insert into iv.notices (tenant_id, version, body, backup_days, contact_email) values ($1, 9, '草稿', 99, 'hr@example.com')", [r.tenant]);
    assert.equal((await k.person(r.lead, r)).backup_days, 41, "還沒發布的不算");
  });
});

test("資料庫：套用、回復、再套用，規則和原來一樣；舊的結案從套用那天起算，不會馬上被停用", LIMIT, async () => {
  const fresh = await localDb(), o = closingKit(() => fresh), up = UP, down = DOWN;
  try {
    const rules = async () => (await o.sys(`select 'f' as kind, proname::text as name, regexp_replace(pg_get_functiondef(oid), '\\s+', ' ', 'g') || coalesce((select string_agg(a::text, ',' order by a::text) from unnest(proacl) a), '') as what from pg_proc where pronamespace = 'iv'::regnamespace
      union all select 'p', tablename || '.' || policyname, concat_ws(' ', cmd, roles, permissive, qual, with_check) from pg_policies where schemaname = 'iv'
      union all select 't', tgrelid::regclass || '.' || tgname, tgenabled::text || pg_get_triggerdef(oid) from pg_trigger where tgrelid::regclass::text like 'iv.%' and not tgisinternal
      union all select 'i', indexname, indexdef from pg_indexes where schemaname = 'iv'
      union all select 'r', c.relname, (select string_agg(a::text, ',' order by a::text) from unnest(c.relacl) a) from pg_class c where relnamespace = 'iv'::regnamespace and relkind = 'r'
      union all select 'a', attrelid::regclass || '.' || attname, concat_ws(' ', atttypid::regtype, attnotnull, (select string_agg(a::text, ',' order by a::text) from unnest(attacl) a)) from pg_attribute where attrelid::regclass::text like 'iv.%' and attnum > 0 and not attisdropped order by 1, 2, 3`)).map((r) => `${r.kind} ${r.name} ${r.what}`);
    await fresh.tx((q) => script(q, down));
    const plain = await rules();
    const c = await o.company(), closed = await o.interview(c), off = await o.interview(c), both = await o.interview(c), halted = await o.interview(c);
    await o.sys("update iv.candidates set status = 'closed' where id = any($1)", [[closed.candidate, both.candidate]]);
    await o.sys("update iv.candidates set status = 'disabled' where id = any($1)", [[off.candidate, halted.candidate]]);
    for (const x of [both, halted]) await o.sys("insert into iv.closings (tenant_id, job_id, candidate_id, closed_at) values ($1, $2, $3, now() - interval '3 days')", [c.tenant, c.job, x.candidate]);
    const [gave] = await o.sys("insert into iv.audit (tenant_id, actor, action, target) values ($1, $2, 'candidates.export_copy', $3) returning at", [c.tenant, c.lead.me, closed.candidate]);
    await fresh.tx((q) => script(q, up));
    const first = await rules();
    assert.deepEqual([(await o.closing(closed))!.exported_at, (await o.closing(both))!.exported_at], [gave!.at, null], "補登時也帶入最後一次下載的時間");
    assert.ok((await o.closing(closed))!.closed_at.getTime() > Date.now() - 60_000);
    const stamped = async (when: string) => {
      for (const [name, x] of [["沒有紀錄的", off], ["本來有紀錄的", halted]] as const) assert.ok((await o.closing(x))!.disabled_at, `${when}：停用者${name}要有停用時間`);
      for (const x of [closed, both]) assert.equal((await o.closing(x))!.disabled_at, null, `${when}：只有結案的沒有停用時間`);
      for (const x of [both, halted]) assert.ok((await o.closing(x))!.closed_at.getTime() < Date.now() - 2 * 86400_000, "本來有紀錄的結案時間不改");
    };
    await stamped("第一次套用");
    assert.equal((await o.daily()).disabled, 0);
    await fresh.tx((q) => script(q, down));
    assert.deepEqual(await rules(), plain, "回復後和原來一樣");
    // 身分是整個資料庫伺服器共用的，不能順手拿掉；留著，但什麼都不能做
    assert.equal((await o.sys("select 1 from pg_roles where rolname = 'iv_job'")).length, 1, "回復後 iv_job 還在");
    assert.equal((await o.sys("select has_schema_privilege('iv_job', 'iv', 'usage') as x"))[0]!.x, false, "沒有 schema 使用權");
    assert.deepEqual(await o.sys("select p.oid::regprocedure::text as f from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.proname not in ('leave_run', 'role_mail_all', 'role_mail_sent') and has_function_privilege('iv_job', p.oid, 'execute')"), [], "只剩 0015、0023 給的");
    assert.deepEqual(await o.sys("select c.relname from pg_class c where c.relnamespace = 'iv'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') and has_table_privilege('iv_job', c.oid, 'select, insert, update, delete')"), []);
    assert.equal((await o.run(off.iv, (q) => q("select 1 from iv.candidates where id = $1", [off.candidate]))).length, 1, "回復後面試官又看得到停用的人（約定寫明的後果）");
    await fresh.tx((q) => script(q, up));
    assert.deepEqual(await rules(), first);
    await stamped("回復後再套用");
    assert.equal((await o.run(off.iv, (q) => q("select 1 from iv.candidates where id = $1", [off.candidate]))).length, 0, "再套用後又看不到");
    assert.ok(!/\bdelete from iv\.(?!candidates\b)/i.test(readFileSync(up, "utf8")), "只有刪除應徵者這一種刪除");
  } finally {
    await fresh.end();
  }
});
