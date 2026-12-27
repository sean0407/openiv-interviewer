// 真的同時：結案、交分、開始面試、匯出、刪除、撤回、排程。真的 Postgres、多條連線、網站身分。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import * as c from "../core/closing.ts";
import { as, jobDb, type Db, type Query, type Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { assign } from "../core/hiring.ts";
import type { Staff } from "../core/scores.ts";
import * as s from "../core/scores.ts";
import { closingKit, DOWN, script, UP } from "./closing-kit.ts";
import { openPostgres, settle, type Outcome } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => {
  pg = await openPostgres();
  // 只為了測試：網站的登入帳號也能切成 iv_job，真的用好幾條連線跑排程
  await pg.owner.tx((q) => q("grant iv_job to iv_login"));
  await pg.owner.tx((q) => q("grant iv_job to iv_boss with inherit false, set true"));
}, { timeout: 60_000 });
after(() => pg?.close());
const k = closingKit(() => pg.owner, () => pg.app);
const SLOW = { timeout: 90_000 }, ROUNDS = 6;
type Room = Awaited<ReturnType<typeof k.ready>>;
type Go = [Who, (q: Query) => Promise<unknown>];
const real = <T,>(x: Outcome<T>) => { if (x.error?.message === "todo") throw x.error; return x; };
const won = (x: Outcome<unknown>, what = "") => { if (real(x).error) assert.fail(`${what} 應該成功：${x.error!.message}`); };
const lost = (x: Outcome<unknown>, codes: string[], what = "") => { assert.ok(real(x).error, `${what} 應該被拒絕`); assert.ok(codes.includes(codeOf(x.error)), `${what} ${codeOf(x.error)} ${x.error!.message}`); };
const NO = ["not_found", "forbidden"];

const shut = (r: Room, live: string[] = [], who: Staff = r.lead): Go => [who, (q) => c.closeCandidates(q, [r.candidate], live)];
const drop = (r: Room, who: Staff = r.lead): Go => [who, (q) => c.deleteCandidate(q, r.candidate, "林測試")];
const save = (r: Room, kind = "company"): Go => [r.lead, (q) => c.exportFile(q, r.candidate, kind)];
const begin = (r: Room, mode = "room"): Go => [r.iv, (q) => q("select iv.start_interview($1, $2)", [r.id, mode])];
const hand = async (r: Room, who: Staff): Promise<Go> => { const mark = (await k.sheet(r, who)).mine.mark; return [who, async (q) => { const x = await s.submit(q, who, r.id, mark, k.items(r)); assert.ok(x.ok); }]; };
const daily: Go = [{ me: null, tenant: null }, async (q) => { await q("set local role iv_job"); return (await q("select * from iv.closing_run(200)"))[0]; }];

test("結案和交分：先交的留著；先結案的就不能交；不會交了一半", SLOW, async () => {
  const co = await k.company();
  const a = await k.interview(co, { talk: [] }), first = await pg.inTurn(await hand(a, a.iv), shut(a));
  won(first.first, "交分"); won(first.second, "結案");
  assert.equal((await k.mine(a, a.iv)).filter((x) => x.submitted_at).length, 4);
  const b = await k.interview(co, { talk: [] }), then = await pg.inTurn(shut(b), await hand(b, b.iv));
  won(then.first, "結案"); lost(then.second, ["candidate_closed"], "交分");
  assert.equal((await k.mine(b, b.iv)).length, 0);
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co, { talk: [] }), [x, y] = await pg.together([shut(r), await hand(r, r.iv)]);
    won(x!, "結案");
    if (y!.error) lost(y!, ["candidate_closed", "40P01"]);
    assert.equal((await k.mine(r, r.iv)).filter((m) => m.submitted_at).length, y!.error ? 0 : 4);
    assert.equal(await k.status(r), "closed");
  }
});

test("結案和開始面試：先開始的話結案要重看；先結案就開始不了；絕不會有結案後還在進行的面試，也不多占場次", SLOW, async () => {
  const co = await k.company();
  await k.f.add("quota_ledger", { tenant_id: co.tenant, kind: "trial", amount: 50 });
  const a = await k.interview(co, { status: "planned" }), x = await pg.inTurn(begin(a), shut(a));
  won(x.first, "開始"); lost(x.second, ["changed"], "結案");
  assert.equal(await k.status(a), "active");
  assert.equal(await k.shut(a.lead, [a], [a.id]), 1);
  const b = await k.interview(co, { status: "planned" }), y = await pg.inTurn(shut(b), begin(b));
  won(y.first, "結案"); lost(y.second, ["candidate_closed", "interview_ended"], "開始");
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co, { status: "planned" }), [e, z] = await pg.together([shut(r), begin(r, i % 2 ? "room" : "manual")]);
    assert.ok(!e!.error || !z!.error, "至少一個成功");
    if (real(e!).error) lost(e!, ["changed", "40P01"]);
    if (z!.error) lost(z!, ["candidate_closed", "interview_ended", "40P01"]);
    const left = await k.sys("select 1 from iv.interviews i join iv.candidates c on c.id = i.candidate_id where c.id = $1 and c.status <> 'active' and i.status <> 'ended'", [r.candidate]);
    assert.deepEqual(left, []);
    if (e!.error) await k.shut(r.lead, [r], [r.id]);
  }
  assert.equal((await k.sys("select iv.pending($1)::int as n", [co.tenant]))[0]!.n, 0);
});

test("結案和排面試：結案還沒存好時排的要等，然後被拒；先排好的跟著結案一起結束；已結案的人身上不會多出一場", SLOW, async () => {
  const co = await k.company(), plan = (r: Room): Go => [r.lead, (q) => q("insert into iv.interviews (tenant_id, candidate_id, standard_id, mode) values ($1, $2, $3, 'room')", [r.tenant, r.candidate, r.standard])];
  const close = (r: Room): Go => [r.lead, (q) => q("select iv.close_candidates(array[$1::uuid], '{}')", [r.candidate])];
  const left = (r: Room) => k.sys("select 1 from iv.interviews where candidate_id = $1 and status <> 'ended'", [r.candidate]);
  const a = await k.interview(co, { talk: [] }), x = await pg.inTurn(close(a), plan(a));
  won(x.first, "結案"); lost(x.second, ["candidate_closed"], "排面試");
  const b = await k.interview(co, { talk: [] }), y = await pg.inTurn(plan(b), close(b));
  won(y.first, "排面試"); won(y.second, "結案");
  assert.deepEqual([await left(a), await left(b)], [[], []]);
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co, { talk: [] }), [e, z] = await pg.together([close(r), plan(r)]);
    won(e!, "結案");
    if (z!.error) lost(z!, ["candidate_closed"], "排面試");
    assert.deepEqual(await left(r), []);
  }
});

test("結案和晚到的句子：不是在結案前存好，就是被拒絕；帳本每場最多扣一次", SLOW, async () => {
  const co = await k.company();
  await k.f.add("quota_ledger", { tenant_id: co.tenant, kind: "trial", amount: 50 });
  const say = (r: Room): Go => [r.iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, gen_random_uuid(), 'candidate', '一句', 0, 1)", [r.tenant, r.id])];
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co, { status: "live", talk: [] }), [a, b] = await pg.together([shut(r, [r.id]), say(r)]);
    won(a!, "結案");
    const lines = (await k.sys("select 1 from iv.lines where interview_id = $1", [r.id])).length;
    assert.equal(lines, b!.error ? 0 : 1);
    assert.equal((await k.sys("select 1 from iv.quota_ledger where interview_id = $1", [r.id])).length, lines);
  }
});

test("匯出和刪除：先匯出的拿到完整的一份，刪除等它；先刪除的，匯出說找不到，不會拿到一半", SLOW, async () => {
  const co = await k.company();
  for (const kind of ["copy", "company"]) {
    const a = await k.interview(co), b = await k.interview(co);
    await k.shut(co.lead, [a, b]);
    const whole = (await k.save(co.lead, a, kind)).body;
    const x = await pg.inTurn(save(a, kind), drop(a));
    won(x.first, "匯出"); won(x.second, "刪除");
    assert.equal((x.first.value as c.File).body, whole);
    assert.equal(await k.status(a), undefined);
    const y = await pg.inTurn(drop(b), save(b, kind));
    won(y.first, "刪除"); lost(y.second, NO, "匯出");
  }
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co);
    await k.shut(co.lead, [r]);
    const [e, d] = await pg.together([save(r), drop(r)]);
    won(d!, "刪除");
    if (e!.error) lost(e!, NO); else assert.ok((e!.value as c.File).body.includes("下架"), "內容要完整");
  }
});

test("匯出時別人改決定或交分：讀到的是同一刻的內容", SLOW, async () => {
  const co = await k.company(), r = await k.interview(co, { talk: [] });
  const x = await pg.inTurn(save(r), [r.lead, (q) => k.insert(q, r, r.lead)]);
  won(x.first, "匯出"); won(x.second, "決定");
  assert.ok(!(x.first.value as c.File).body.includes("\"決定\""));
});

const line = (r: Room) => k.sys("select id, text from iv.lines where interview_id = $1 and speaker = 'candidate' order by start_ms limit 1", [r.id]);
const WAITS: [string, { status?: "live" }, (r: Room) => Promise<Go>][] = [
  ["逐字稿", { status: "live" }, async (r) => [r.iv, (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, gen_random_uuid(), 'candidate', '一句', 0, 1)", [r.tenant, r.id])]],
  ["新的分數", {}, async (r) => [r.iv, (q) => q("insert into iv.scores (tenant_id, interview_id, account_id, skill_id, score, reason) values ($1, $2, $3, $4, 3, '草稿')", [r.tenant, r.id, r.iv.me, r.skills[0]])]],
  ["AI 分數", {}, async (r) => { const [l] = await line(r); return [r.lead, (q) => q("insert into iv.ai_scores (tenant_id, interview_id, skill_id, standard_id, score, reason, line_ids, quotes, model) values ($1, $2, $3, $4, 3, '依原話', array[$5::uuid], array[$6::text], 'fake')", [r.tenant, r.id, r.skills[0], r.standard, l!.id, l!.text])]; }]
];
for (const [what, how, write] of WAITS) test(`匯出還沒做完時，${what}要等它，不會插進同一份檔案中間`, SLOW, async () => {
  const co = await k.company();
  await k.f.add("quota_ledger", { tenant_id: co.tenant, kind: "trial", amount: 50 });
  const r = await k.interview(co, how), x = await pg.inTurn([r.lead, (q) => q("select iv.note_export($1, 'company')", [r.candidate])], await write(r));
  won(x.first, "匯出"); won(x.second, what);
});

test("匯出中途有人交草稿、回覆要求（這兩件不會等匯出）：檔案裡還是同一刻的內容", SLOW, async () => {
  const co = await k.company(), r = await k.interview(co, { talk: [] }), all = [r.iv, r.peer];
  for (const who of all) await k.put(r, who, [3, 3, 3, 3], false);
  await k.f.add("requests", { tenant_id: r.tenant, candidate_id: r.candidate, kind: "review", body: "請再看一次" });
  // 匯出每問一次資料庫之前，都有人存好一次：交一項分數，同一個交易也把回覆改成同一個版本
  const drafts = await k.sys("select id from iv.scores where interview_id = $1 order by id", [r.id]);
  let step = 0;
  const change = async () => {
    const d = drafts[step];
    if (!d) return;
    step += 1;
    await pg.owner.tx(async (q) => {
      await q("update iv.scores set reason = $2, submitted_at = now() where id = $1", [d.id, `第${step}版的分數`]);
      await q("update iv.requests set result = $2, handled_by = $3 where candidate_id = $1", [r.candidate, `第${step}版的回覆`, r.lead.me]);
    });
  };
  const got = await k.run(r.lead, (q) => c.exportFile(async (sql, params) => { await change(); return q(sql, params); }, r.candidate, "company"));
  assert.ok(step >= 2, "匯出前後都要有人存東西，這個檢查才算數");
  const scores = [...got.body.matchAll(/第(\d)版的分數/g)].length, reply = Number(got.body.match(/第(\d)版的回覆/)?.[1] ?? 0);
  assert.ok(scores > 0);
  assert.equal(scores, reply, "分數和回覆要是同一刻的");
});

test("兩人同時刪、連點：只有一個真的刪，另一個說找不到；記錄只有一筆", SLOW, async () => {
  const co = await k.company(), second = await k.person_(co, "第二位負責人");
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co, { talk: [] });
    await k.shut(co.lead, [r]);
    const id = (await k.closing(r))!.id, got = await pg.together([drop(r), drop(r, i % 2 ? second : r.lead)]);
    assert.equal(got.filter((x) => !real(x).error).length, 1);
    lost(got.find((x) => x.error)!, NO);
    assert.ok((await k.sys("select deleted_at from iv.closings where id = $1", [id]))[0]!.deleted_at);
    assert.equal((await k.audits(r.candidate)).filter((x) => x.action === "candidates.delete").length, 1);
  }
});

test("兩人同時結案、批次順序相反：不會互相卡死，只有一筆紀錄，時間不重算", SLOW, async () => {
  const co = await k.company(), second = await k.person_(co, "第二位負責人");
  for (let i = 0; i < ROUNDS; i++) {
    const rs: Room[] = [];
    for (let n = 0; n < 5; n++) rs.push(await k.interview(co, { talk: [] }));
    const ids = rs.map((r) => r.candidate);
    const [a, b] = await pg.together<unknown>([[co.lead, (q) => c.closeCandidates(q, ids, [])], [second, (q) => c.closeCandidates(q, [...ids].reverse(), [])]]);
    won(a!); won(b!);
    assert.equal(Number(a!.value) + Number(b!.value), 5, "每一位只算一次");
    assert.equal((await k.sys("select 1 from iv.closings where candidate_id = any($1)", [ids])).length, 5);
  }
});

test("排隊時不再是這個職缺的負責人：拿到鎖之後重查，結案、匯出、刪除都說找不到", SLOW, async () => {
  const co = await k.company(), second = co.other;
  const cases = [["結案", false, (r: Room) => shut(r, [], second)], ["匯出", true, (r: Room): Go => [second, save(r, "copy")[1]]], ["刪除", true, (r: Room) => drop(r, second)]] as const;
  for (const [what, closed, go] of cases) {
    await k.run(co.lead, (q) => assign(q, co.tenant, co.job, second.me, true));
    const r = await k.interview(co, { talk: [] }) as Room;
    if (closed) await k.shut(co.lead, [r]);
    const x = await pg.inTurn([co.lead, async (q) => {
      await q("update iv.candidates set name = name where id = $1", [r.candidate]);
      await q("update iv.job_members set lead = false where job_id = $1 and account_id = $2", [co.job, second.me]);
    }], go(r));
    won(x.first, "取消負責人"); lost(x.second, NO, what);
    assert.equal(await k.status(r), closed ? "closed" : "active", what);
  }
});

test("改名和刪除同時：用舊名字確認的不會刪掉已經改名的人", SLOW, async () => {
  const r = await k.ready({ talk: [] });
  await k.shut(r.lead, [r]);
  const x = await pg.inTurn([r.lead, (q) => q("update iv.candidates set name = '改過的名字' where id = $1", [r.candidate])], drop(r));
  won(x.first); lost(x.second, ["bad_confirm"]);
  assert.equal(await k.status(r), "closed");
});

test("排程：同時跑兩次不重複；剛好撤回留用或刪除時照先後；不擋住也不弄壞別人", SLOW, async () => {
  const co = await k.company(), late = async () => { const r = await k.interview(co, { talk: [] }); await k.shut(co.lead, [r]); await k.aged(r, 31); return r; };
  const logs = async (r: Room) => (await k.audits(r.candidate)).filter((x) => x.action === "candidates.update").length;
  for (let i = 0; i < ROUNDS; i++) {
    const rs = [await late(), await late(), await late()], [a, b] = await pg.together([daily, daily]);
    won(a!); won(b!);
    const n = (x: Outcome<unknown>) => (x.value as { disabled: number }).disabled;
    assert.equal(n(a!) + n(b!), 3);
    for (const r of rs) { assert.equal(await k.status(r), "disabled"); assert.equal(await logs(r), 2, "結案一次、停用一次"); }
  }
  // 撤回留用還沒存好時排程來了：等它，再照撤回後的算
  const agreed = await k.interview(co, { talk: [], consent: ["keep"] });
  await k.shut(co.lead, [agreed]); await k.aged(agreed, 31);
  await k.daily();
  assert.equal(await k.status(agreed), "closed");
  const x = await pg.together([[co.lead, (q) => q("select iv.withdraw_for($1, 'keep')", [agreed.candidate])], daily]);
  won(x[0]!, "撤回"); won(x[1]!, "排程");
  await k.daily();
  assert.equal(await k.status(agreed), "disabled");
  const gone = await late(), y = await pg.inTurn(drop(gone), daily);
  won(y.first, "刪除"); won(y.second, "排程");
  assert.equal((y.second.value as { disabled: number }).disabled, 0);
  const held = await late(), z = await pg.inTurn(daily, drop(held));
  won(z.first, "排程"); won(z.second, "刪除");
  assert.equal(await k.status(held), undefined);
});

test("排程跑到一半斷掉：這一批都不算，再跑一次就補完", SLOW, async () => {
  const co = await k.company(), r = await k.interview(co, { talk: [] });
  await k.shut(co.lead, [r]); await k.aged(r, 31);
  const half: Db = { tx: (run) => pg.app.tx(async (q) => { await q("set local role iv_job"); await run(q); throw new Error("斷線"); }), end: async () => {} };
  assert.ok((await settle(c.sweep(half))).error);
  assert.equal(await k.status(r), "closed");
  assert.equal((await c.sweep({ ...half, tx: (run) => pg.app.tx(async (q) => { await q("set local role iv_job"); return run(q); }) })).done, true);
  assert.equal(await k.status(r), "disabled");
});

test("本人同意留用和結案同時：不管先後，同意有存就看得到，沒存就是被拒絕", SLOW, async () => {
  const co = await k.company();
  const grant = (t: string): Go => [{ me: null, tenant: null }, (q) => q("select iv.invite_consent($1, 'keep', true, null)", [t])];
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(co, { talk: [], consent: [] }), { token } = await k.f.link(r.tenant, r.candidate, r.notice);
    const [a, b] = await pg.together([shut(r), grant(token)]);
    won(a!, "結案");
    if (b!.error) lost(b!, ["candidate_closed"], "同意");
    assert.equal(!!(await k.closing(r))!.keep_at, !b!.error);
    assert.equal((await k.person(r.lead, r)).kept, !b!.error);
  }
});

/** 換掉環境變數與記住的連線，做完還原。連線只到本機測試用的 Postgres。 */
async function env<T>(set: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const names = ["DATABASE_URL", "JOB_DATABASE_URL", "NODE_ENV"], old = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  const kept = globalThis as unknown as { ivDb?: Promise<Db>; ivJob?: Promise<Db> }, was = { ivDb: kept.ivDb, ivJob: kept.ivJob };
  const put = (v: Record<string, string | undefined>) => { for (const n of names) if (v[n] === undefined) delete process.env[n]; else (process.env as Record<string, string>)[n] = v[n]!; };
  put(set); kept.ivDb = undefined; kept.ivJob = undefined;
  try {
    return await run();
  } finally {
    await (await (kept.ivJob as Promise<Db> | undefined)?.catch(() => undefined))?.end();
    put(old); Object.assign(kept, was);
  }
}

test("jobDb：沒設 JOB_DATABASE_URL 時，有網站連線或正式環境都報錯，不會退回用別的連線；都沒設的本機才共用", SLOW, async () => {
  const port = (await pg.owner.tx((q) => q("select current_setting('port') as p")))[0]!.p, site = `postgres://iv_login:test-only@127.0.0.1:${port}/iv`;
  for (const [what, set] of [["有網站連線", { DATABASE_URL: site }], ["正式環境", { NODE_ENV: "production" }], ["正式環境又有網站連線", { NODE_ENV: "production", DATABASE_URL: site }], ["只有空白", { DATABASE_URL: site, JOB_DATABASE_URL: "  " }]] as const)
    await env(set, async () => assert.throws(() => jobDb(), { message: "JOB_DATABASE_URL is missing" }, what));
  await env({}, async () => {
    (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(pg.app);
    assert.equal((await (await jobDb()).tx((q) => q("select current_user as u")))[0]!.u, "iv_job");
  });
});

test("jobDb：登入帳號只能是單純屬於 iv_job 的一般帳號，其他一律拒絕；拒絕過不會記住", SLOW, async () => {
  const port = (await pg.owner.tx((q) => q("select current_setting('port') as p")))[0]!.p, url = (name: string) => `postgres://${name}:test-only@127.0.0.1:${port}/iv`;
  const make = (name: string, how: string, ...grants: string[]) => pg.owner.tx(async (q) => {
    await q(`create role ${name} login password 'test-only' ${how}`);
    for (const g of grants) await q(g.replace("$", name));
  });
  await make("job_ok", "noinherit", "grant iv_job to $");
  await make("job_none", "noinherit");
  await make("job_site", "noinherit", "grant iv_app to $");
  await make("job_both", "noinherit", "grant iv_app to $", "grant iv_job to $");
  await make("job_inherit", "inherit", "grant iv_job to $");
  await make("job_admin", "noinherit", "grant iv_job to $ with admin option");
  await make("job_maker", "noinherit createrole", "grant iv_job to $");
  await make("job_owner", "noinherit", "grant iv_job to $", "grant iv_owner to $");
  const no = { message: "the database login must be a plain NOINHERIT member of iv_job only" }, log = console.error, said: string[] = [];
  console.error = (...x: unknown[]) => { said.push(x.join(" ")); };
  try {
    for (const name of ["job_none", "job_site", "job_both", "job_inherit", "job_admin", "job_maker", "job_owner"]) await env({ JOB_DATABASE_URL: url(name) }, async () => {
      await assert.rejects(jobDb(), no, name);
      process.env.JOB_DATABASE_URL = url("job_ok");
      assert.equal((await (await jobDb()).tx((q) => q("select current_user as u")))[0]!.u, "iv_job", `${name} 被拒絕後改對就能用`);
    });
  } finally {
    console.error = log;
  }
  assert.ok(said.length >= 7 && !said.join().includes("test-only") && !said.join().includes("postgres://"), "紀錄不含連線字串與密碼");
  await env({ JOB_DATABASE_URL: url("job_ok"), DATABASE_URL: url("iv_login"), NODE_ENV: "production" }, async () => {
    const job = await jobDb(), sum = await c.sweep(job).catch((e) => e as Error);
    if (sum instanceof Error) assert.equal(sum.message, "todo", "功能寫好後要跑得動");
    assert.equal((await job.tx((q) => q("select * from iv.closing_run(200)"))).length, 1);
    await assert.rejects(job.tx((q) => q("select 1 from iv.candidates")), { code: "42501" });
    await assert.rejects(as({ me: null, tenant: null }, (q) => q("select 1"), job), { code: "42501" }, "切不成網站身分");
  });
});

/** 檔案第一個會鎖表的句子要是 lock table，照網站的順序。回傳鎖了哪些表。 */
function lockedFirst(path: string): string[] {
  const sql = readFileSync(path, "utf8").replace(/--[^\n]*/g, ""), at = sql.search(/^\s*lock table /im);
  assert.ok(at >= 0, `${path} 沒有先鎖表`);
  const early = /\b(?:alter table|drop (?:policy|trigger|index)|create (?:policy|trigger|index|unique index)|insert into|update iv|revoke [^;]* on (?:table )?iv\.)/i.exec(sql.slice(0, at));
  assert.equal(early?.[0], undefined, `${path}：鎖表之前就動到表`);
  const [, tables] = /lock table ([^;]+?) in access exclusive mode\s*;/i.exec(sql.slice(at)) ?? [];
  assert.ok(tables, `${path}：要一次鎖好，而且是 access exclusive`);
  return tables.split(",").map((t) => t.trim());
}
test("套用與回復 0009：開頭照網站的順序（應徵者 → 面試 → closings）鎖好會動到的每一張表", SLOW, async () => {
  for (const path of [DOWN, UP]) {
    const tables = lockedFirst(path), at = ["iv.candidates", "iv.interviews", "iv.closings"].map((t) => tables.indexOf(t));
    assert.ok(at[0] === 0 && at[1]! > 0 && at[2]! > at[1]!, `${path}：${tables.join("、")}`);
    // 真的跑一次，看鎖了哪些原有的表；新的鎖不能是中途才拿的
    const held = await pg.owner.tx(async (q) => {
      await script(q, path);
      return (await q("select distinct 'iv.' || c.relname as t from pg_locks l join pg_class c on c.oid = l.relation where l.pid = pg_backend_pid() and c.relkind in ('r', 'p') and c.relnamespace = 'iv'::regnamespace and l.mode in ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')")).map((r) => r.t as string);
    });
    assert.deepEqual(held.filter((t) => !tables.includes(t)), [], `${path} 還會鎖別的表`);
  }
});
for (const path of [DOWN, UP]) test(`${path === UP ? "套用" : "回復"} 0009 時剛好有人結案：排隊等，不會互相卡死`, SLOW, async () => {
  if (path === UP) await pg.owner.tx((q) => script(q, DOWN));
  const r = await k.ready();
  let go!: () => void, ready!: () => void;
  const gate = new Promise<void>((ok) => { go = ok; }), reached = new Promise<void>((ok) => { ready = ok; });
  // 和結案一樣的順序：先鎖應徵者，等套用的人開始排隊，再寫 closings
  const site = settle(pg.owner.tx(async (q) => {
    await q("select 1 from iv.candidates where id = $1 for no key update", [r.candidate]);
    ready();
    await gate;
    await q("insert into iv.closings (tenant_id, job_id, candidate_id) values ($1, $2, $3)", [r.tenant, r.job, r.candidate]);
  }));
  await reached;
  const file = settle(pg.owner.tx((q) => script(q, path)));
  try {
    for (let i = 0; !(await pg.owner.tx((q) => q("select 1 from pg_stat_activity where datname = 'iv' and wait_event_type = 'Lock'")))[0]; i++) { assert.ok(i < 300, "套用的人沒有排隊"); await new Promise((ok) => setTimeout(ok, 10)); }
  } finally { go(); }
  won(await site, "結案"); won(await file, path);
  if (path === DOWN) await pg.owner.tx((q) => script(q, UP));
});
