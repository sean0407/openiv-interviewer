// CONTRACT.md 的並行規則：真的 Postgres、多條連線、網站身分。寫功能的人不能改這個檔。
//
// 資料庫由「不是超級使用者」的擁有者套用 db/*.sql（和 Neon 上的權限相近），網站用 NOINHERIT 的登入帳號再切成 iv_app。
// 要證明鎖得住的案例：先讓第一個交易做完動作但不提交，確認第二個交易真的在等（pg_stat_activity），再放行。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import { as, db as siteDb, localDb, type Db, type Query, type Row, type Who } from "../core/db.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";

const POOL = 30;
let dir: string, port: number, server: EmbeddedPostgres;
let root: postgres.Sql, ownerSql: postgres.Sql, appSql: postgres.Sql;
let owner: Db, app: Db;

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});
const connect = (username: string, database: string, max: number) =>
  postgres({ host: "127.0.0.1", port, username, password: "test-only", database, max, onnotice: () => {}, connection: { lock_timeout: 6000, statement_timeout: 8000 } });
const asDb = (sql: postgres.Sql): Db => ({
  tx: (run) => sql.begin((t) => run(async (text, params) => [...(await t.unsafe(text, (params ?? []) as any[]))] as Row[])) as Promise<any>,
  end: () => sql.end()
});

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "iv-parallel-"));
  port = await freePort();
  server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"), port, user: "postgres", password: "test-only", persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "fsync=off", "-c", "max_connections=80", "-c", "deadlock_timeout=200ms"],
    onLog: () => {}, onError: () => {}
  });
  await server.initialise();
  await server.start();
  root = connect("postgres", "postgres", 2);
  await root.unsafe("create role iv_boss login password 'test-only' nosuperuser createrole createdb nobypassrls noreplication");
  await root.unsafe("create database iv owner iv_boss");
  ownerSql = connect("iv_boss", "iv", 4);
  owner = asDb(ownerSql);
  const folder = join(process.cwd(), "db");
  for (const name of readdirSync(folder).filter((f) => /^\d+_.*\.sql$/.test(f)).sort())
    await ownerSql.begin((t) => t.unsafe(readFileSync(join(folder, name), "utf8")));
  await ownerSql.unsafe("create role iv_login login noinherit password 'test-only'");
  await ownerSql.unsafe("grant iv_app to iv_login");
  appSql = connect("iv_login", "iv", POOL);
  app = asDb(appSql);
}, { timeout: 25000 });

after(async () => {
  await Promise.all([appSql?.end({ timeout: 2 }), ownerSql?.end({ timeout: 2 }), root?.end({ timeout: 2 })]);
  await server?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sys = (sql: string, params?: unknown[]) => owner.tx((q) => q(sql, params));
const n = async (sql: string, params?: unknown[]) => Number((await sys(sql, params))[0]!.n);
const NOBODY: Who = { me: null, tenant: null };

// ---- 兩個交易怎麼交錯 ----
type Step = (q: Query) => Promise<unknown>;
type Outcome = { ok: true; rows: any; code?: undefined; message?: undefined } | { ok: false; code: string; message: string; rows?: undefined };
const outcome = (p: Promise<unknown>): Promise<Outcome> =>
  p.then((rows): Outcome => ({ ok: true, rows }), (e): Outcome => ({ ok: false, code: e.code, message: e.message }));
const run = (who: Who, step: Step) => outcome(as(who, step, app));
const waiting = async () => Number((await root`select count(*)::int as n from pg_stat_activity where datname = 'iv' and wait_event_type = 'Lock'`)[0]!.n);

/** first 做完但先不提交；second 一定要卡住等它。放行後回傳兩邊的結果。 */
async function inTurn(first: [Who, Step], second: [Who, Step]) {
  let release!: () => void, ready!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const reached = new Promise<void>((r) => { ready = r; });
  const a = run(first[0], async (q) => { await first[1](q); ready(); await gate; });
  let b: Promise<Outcome> | undefined;
  try {
    const early = await Promise.race([reached, a]);
    if (early) assert.fail(`第一個交易就失敗了：${early.code} ${early.message}`);
    let finished = false;
    b = run(second[0], second[1]);
    void b.then(() => { finished = true; });
    for (let i = 0; ; i++) {
      if (await waiting()) break;
      // 訊息裡的 await 會先執行，所以只在真的跑完時才組訊息
      if (finished) assert.fail(`第二個交易沒有等第一個（沒鎖住）：${JSON.stringify(await b)}`);
      assert.ok(i < 300, "等不到第二個交易卡在鎖上");
      await sleep(10);
    }
  } finally {
    release();
  }
  const done = await a;
  assert.ok(done.ok, `第一個交易提交失敗：${done.code} ${done.message}`);
  return await b!;
}

/** 每個都先開好自己的交易，全部到齊才一起動手。 */
async function together(jobs: [Who, Step][]) {
  assert.ok(jobs.length <= POOL);
  let arrived = 0, go!: () => void;
  const all = new Promise<void>((r) => { go = r; });
  return Promise.all(jobs.map(([who, step]) => run(who, async (q) => {
    if (++arrived === jobs.length) go();
    await all;
    return step(q);
  })));
}
const noDeadlock = (got: Outcome[]) => {
  for (const r of got) if (!r.ok) assert.ok(["P0001", "42501", "23503", "23505"].includes(r.code), `不該出現的錯誤（40P01 是死鎖、55P03 是鎖等太久）：${r.code} ${r.message}`);
};

// ---- 假資料 ----
let count = 0;
async function company(credits: number) {
  const s = `p${++count}`;
  const { tenant, ids } = await openCompany(owner, s, [
    { email: `admin@${s}.test`, name: "管理員", admin: true }, { email: `lead@${s}.test`, name: "負責人", hire: true }, { email: `iv@${s}.test`, name: "面試官" },
    { email: `lead2@${s}.test`, name: "第二位負責人", hire: true }
  ]);
  const admin: Who = { me: ids[0]!, tenant }, lead: Who = { me: ids[1]!, tenant }, iv: Who = { me: ids[2]!, tenant };
  const job = await as(lead, (q) => h.addJob(q, { me: ids[1]!, tenant }, "職缺", ""), app);
  const one = async (sql: string, params: unknown[]) => (await sys(`${sql} returning id`, params))[0]!.id as string;
  const standard = await one("insert into iv.standards (tenant_id, job_id, version) values ($1, $2, 1)", [tenant, job]);
  const skills: string[] = [];
  const skill = (standardId: string, i: number) => one("insert into iv.skills (tenant_id, standard_id, name, description, questions, levels, position) values ($1, $2, '能力', '說明', array['題'], array['1','2','3','4','5'], $3)", [tenant, standardId, i]);
  for (let i = 1; i <= 4; i++) skills.push(await skill(standard, i));
  await sys("update iv.standards set status = 'final' where id = $1", [standard]);
  const notice = await one("insert into iv.notices (tenant_id, version, body, backup_days, contact_email) values ($1, 1, '告知', 7, 'hr@example.com')", [tenant]);
  await sys("update iv.notices set published_at = now() where id = $1", [notice]);
  if (credits) await sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'trial', $2)", [tenant, credits]);

  const planned = async () => {
    const c = await one("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, '應徵者', 'c@example.com')", [tenant, job]);
    const token = randomUUID() + randomUUID();
    await sys("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [tenant, c, notice, createHash("sha256").update(token).digest("hex")]);
    for (const item of ["transcript", "ai_score"]) await sys("insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) values ($1, $2, $3, true, $4)", [tenant, c, item, notice]);
    await sys("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [tenant, c, ids[2]!]);
    const id = await one("insert into iv.interviews (tenant_id, candidate_id, standard_id, mode) values ($1, $2, $3, 'room')", [tenant, c, standard]);
    return { id, c, token };
  };
  const start = (id: string): Step => (q) => q("select iv.start_interview($1, 'room')", [id]);
  const say = (id: string, client: string = randomUUID()): Step => (q) =>
    q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, $3, 'candidate', '一句', 0, 1)", [tenant, id, client]);
  /** 已開場、有一句應徵者的話 */
  const live = async () => {
    const x = await planned();
    await as(iv, start(x.id), app);
    await as(iv, say(x.id), app);
    const { id: line, client_id: client } = (await sys("select id, client_id from iv.lines where interview_id = $1", [x.id]))[0]! as { id: string; client_id: string };
    return { ...x, line, client };
  };
  const setSpeaker = (x: { id: string; client: string }): Step => (q) => q("select iv.set_speaker($1, $2, 'interviewer')", [x.id, x.client]);
  const aiScore = (x: { id: string; line: string }, skillId = skills[0]!): Step => (q) =>
    q("insert into iv.ai_scores (tenant_id, interview_id, skill_id, standard_id, score, reason, line_ids, model) values ($1, $2, $3, $4, 3, '依原話', array[$5::uuid], 'fake')", [tenant, x.id, skillId, standard, x.line]);
  const score = (id: string, skillId: string, submitted: boolean): Step => (q) =>
    q(`insert into iv.scores (tenant_id, interview_id, account_id, skill_id, score, reason, submitted_at) values ($1, $2, $3, $4, 3, '', ${submitted ? "now()" : "null"})`, [tenant, id, ids[2]!, skillId]);
  const withdraw = (token: string, item: string): Step => (q) => q("select iv.invite_consent($1, $2, false, null)", [token, item]);
  const erase = (c: string): Step => (q) => q("delete from iv.candidates where id = $1", [c]);
  const used = () => n("select count(*)::int as n from iv.quota_ledger where tenant_id = $1 and kind = 'use'", [tenant]);
  return { tenant, ids, admin, lead, iv, job,standard, skills, skill, notice, planned, live, start, say, setSpeaker, aiScore,score, withdraw, erase, used };
}

describe("環境", () => {
  test("非超級使用者套得上 db/*.sql；網站的登入帳號通過 core/db.ts 的檢查", async () => {
    const r = (await root`select rolsuper, rolbypassrls from pg_roles where rolname = 'iv_boss'`)[0]!;
    assert.deepEqual([r.rolsuper, r.rolbypassrls], [false, false]);
    process.env.DATABASE_URL = `postgres://iv_login:test-only@127.0.0.1:${port}/iv`;
    try {
      const site = await siteDb();
      assert.equal((await as(NOBODY, (q) => q("select current_user as u"), site))[0]!.u, "iv_app");
      await site.end();
    } finally {
      delete process.env.DATABASE_URL;
    }
  });
});

test("jsonb 參數：正式連線和本機資料庫一樣，JSON 字串與物件都不會被多轉一次", async () => {
  process.env.DATABASE_URL = `postgres://iv_login:test-only@127.0.0.1:${port}/iv`;
  delete (globalThis as { ivDb?: unknown }).ivDb; // 上一個測試的連線已經關了
  const local = await localDb();
  let site: Db | undefined;
  try {
    site = await siteDb();
    const list = [{ ask: '帶過幾個人？"引號"與\\n', quote: null }];
    for (const [name, on] of [["正式連線", site], ["本機", local]] as const) {
      const kept = (type: string, v: unknown) => as(NOBODY, async (q) => (await q(`select $1::${type} as v, ${type}_typeof($1::${type}) as t`, [v]))[0]!, on);
      for (const type of ["jsonb", "json"]) for (const v of [JSON.stringify(list), list]) assert.deepEqual(await kept(type, v), { v: list, t: "array" }, `${name} ${type} ${typeof v}`);
      assert.deepEqual(await kept("jsonb", '"字"'), { v: "字", t: "string" }, name);
      assert.deepEqual(await kept("jsonb", null), { v: null, t: null }, name);
    }
    // 真的寫進追問（資料庫會檢查是不是陣列）
    const s = await company(1), x = await s.planned();
    const [r] = await as(s.lead, (q) => q("insert into iv.resumes (tenant_id, candidate_id, body, follow_ups) values ($1, $2, '履歷', $3) returning follow_ups", [s.tenant, x.c, JSON.stringify(list)]), site);
    assert.deepEqual(r!.follow_ups, list);
  } finally {
    delete process.env.DATABASE_URL;
    await site?.end();
    await local.end();
  }
});

describe("扣場", () => {
  test("剩 1 場：第二個開場要等第一個，然後被拒", async () => {
    const s = await company(1);
    const x = await s.planned(), y = await s.planned();
    const second = await inTurn([s.iv, s.start(x.id)], [s.iv, s.start(y.id)]);
    assert.deepEqual([second.ok, second.message], [false, "no_interviews_left"]);
    assert.equal(await n("select count(*)::int as n from iv.interviews where tenant_id = $1 and status = 'live'", [s.tenant]), 1);
  });

  test("剩 1 場時 20 個同時開場，只成功一個", async () => {
    const s = await company(1);
    const list = [];
    for (let i = 0; i < 20; i++) list.push(await s.planned());
    const got = await together(list.map((x) => [s.iv, s.start(x.id)]));
    assert.equal(got.filter((r) => r.ok).length, 1);
    for (const r of got) if (!r.ok) assert.equal(r.message, "no_interviews_left");
    assert.equal(await n("select count(*)::int as n from iv.interviews where tenant_id = $1 and status = 'live'", [s.tenant]), 1);
  });

  test("同一場同時寫第一句：全部寫得進、只扣一次（同一個 client_id 只留一句）", async () => {
    const s = await company(3);
    const x = await s.planned(), y = await s.planned();
    await as(s.iv, s.start(x.id), app);
    await as(s.iv, s.start(y.id), app);
    const got = await together(Array.from({ length: 20 }, () => [s.iv, s.say(x.id)] as [Who, Step]));
    assert.deepEqual(got.filter((r) => !r.ok), []);
    assert.equal(await n("select count(*)::int as n from iv.lines where interview_id = $1", [x.id]), 20);
    assert.equal(await s.used(), 1);
    const client = randomUUID();
    const same = await together(Array.from({ length: 10 }, () => [s.iv, s.say(y.id, client)] as [Who, Step]));
    assert.deepEqual(same.filter((r) => !r.ok), [], "重送要直接略過，不能有任何一個失敗");
    assert.equal(await n("select count(*)::int as n from iv.lines where interview_id = $1", [y.id]), 1);
    assert.equal(await s.used(), 2);
  });
});

describe("撤回同意：撤回完成後不再有新的寫入", () => {
  test("正在寫的那一句提交之前，撤回不能算完成", async () => {
    const s = await company(2);
    const x = await s.live();
    const second = await inTurn([s.iv, s.say(x.id)], [NOBODY, s.withdraw(x.token, "transcript")]);
    assert.ok(second.ok, second.message);
    assert.equal((await run(s.iv, s.say(x.id))).message, "no_consent");
  });

  test("撤回還沒提交時開始寫的句子，要等撤回完，然後被拒", async () => {
    const s = await company(2);
    const x = await s.live();
    const second = await inTurn([NOBODY, s.withdraw(x.token, "transcript")], [s.iv, s.say(x.id)]);
    assert.deepEqual([second.ok, second.message], [false, "no_consent"]);
  });

  test("開場也一樣：撤回還沒提交時按開始，要等撤回完，然後被拒", async () => {
    const s = await company(2);
    const x = await s.planned();
    const second = await inTurn([NOBODY, s.withdraw(x.token, "transcript")], [s.iv, s.start(x.id)]);
    assert.deepEqual([second.ok, second.message], [false, "no_consent"]);
  });

  test("AI 分數：正在寫的提交前撤回不能算完成；撤回中開始寫的被拒", async () => {
    const s = await company(3);
    const x = await s.live(), y = await s.live();
    const after = await inTurn([s.lead, s.aiScore(x)], [NOBODY, s.withdraw(x.token, "ai_score")]);
    assert.ok(after.ok, after.message);
    assert.equal((await run(s.lead, s.aiScore(x, s.skills[1]!))).message, "no_consent");
    const late = await inTurn([NOBODY, s.withdraw(y.token, "ai_score")], [s.lead, s.aiScore(y)]);
    assert.deepEqual([late.ok, late.message], [false, "no_consent"]);
  });

  test("很多句與撤回同時發生：撤回完成那一刻之後，句數不再增加", async () => {
    const s = await company(2);
    for (let round = 0; round < 3; round++) {
      await sys("insert into iv.quota_ledger (tenant_id, kind, amount) values ($1, 'purchase', 1)", [s.tenant]);
      const x = await s.live();
      const lines = () => n("select count(*)::int as n from iv.lines where interview_id = $1", [x.id]);
      const writing = Array.from({ length: 12 }, () => run(s.iv, s.say(x.id)));
      const off = await run(NOBODY, s.withdraw(x.token, "transcript"));
      const atWithdraw = await lines();
      const got = await Promise.all(writing);
      assert.ok(off.ok, off.message);
      noDeadlock(got);
      assert.equal(await lines(), atWithdraw);
    }
  });
});

describe("交分", () => {
  test("同一筆草稿同時交分：第二個要等，然後交不了；交出的時間不被蓋掉", async () => {
    const s = await company(1);
    const x = await s.live();
    await as(s.iv, s.score(x.id, s.skills[0]!, false), app);
    const submit: Step = (q) => q("update iv.scores set submitted_at = now() where interview_id = $1 and skill_id = $2 returning id", [x.id, s.skills[0]]);
    const second = await inTurn([s.iv, submit], [s.iv, submit]);
    assert.ok(!second.ok ? second.message === "already_submitted" : second.rows.length === 0, JSON.stringify(second));
  });

  test("10 個同時交分，只成功一次（改草稿與直接新增都一樣）", async () => {
    const s = await company(1);
    const x = await s.live();
    await as(s.iv, s.score(x.id, s.skills[0]!, false), app);
    const submit: Step = (q) => q("update iv.scores set submitted_at = now() where interview_id = $1 and skill_id = $2 returning id", [x.id, s.skills[0]]);
    const got = await together(Array.from({ length: 10 }, () => [s.iv, submit] as [Who, Step]));
    assert.equal(got.filter((r) => r.ok && r.rows.length > 0).length, 1);
    noDeadlock(got);
    const fresh = await together(Array.from({ length: 10 }, () => [s.iv, s.score(x.id, s.skills[1]!, true)] as [Who, Step]));
    assert.equal(fresh.filter((r) => r.ok).length, 1);
    noDeadlock(fresh);
  });
});

describe("定案與改能力同時發生，不會改到定案版", () => {
  async function draft() {
    const s = await company(0);
    const id = (await sys("insert into iv.standards (tenant_id, job_id, version) values ($1, $2, 2) returning id", [s.tenant, s.job]))[0]!.id as string;
    const skills: string[] = [];
    for (let i = 1; i <= 4; i++) skills.push(await s.skill(id, i));
    const finalize: Step = (q) => q("update iv.standards set status = 'final' where id = $1 returning id", [id]);
    const changes: [string, Step][] = [
      ["改名", (q) => q("update iv.skills set name = '偷改' where id = $1", [skills[0]])],
      ["新增", (q) => q("insert into iv.skills (tenant_id, standard_id, name, description, questions, levels, position) values ($1, $2, '加的', '', array['題'], array['1','2','3','4','5'], 9)", [s.tenant, id])],
      ["刪除", (q) => q("delete from iv.skills where id = $1", [skills[0]])]
    ];
    const all = () => sys("select t::text as r from iv.skills t where standard_id = $1 order by 1", [id]);
    const status = async () => (await sys("select status from iv.standards where id = $1", [id]))[0]!.status;
    return { s, id, skills, finalize, changes, all, status };
  }

  for (const k of [0, 1, 2]) test(`定案還沒提交時${["改能力名稱", "新增能力", "刪能力"][k]}：要等，然後被拒`, async () => {
    const d = await draft();
    const was = await d.all();
    const second = await inTurn([d.s.lead, d.finalize], [d.s.lead, d.changes[k]![1]]);
    assert.deepEqual([second.ok, second.message], [false, "standard_final"]);
    assert.deepEqual(await d.all(), was);
  });

  test("改能力還沒提交時定案：定案要等；定案完成後內容不再變", async () => {
    const d = await draft();
    const second = await inTurn([d.s.lead, d.changes[0]![1]], [d.s.lead, d.finalize]);
    assert.ok(second.ok, second.message);
    assert.equal(await d.status(), "final");
    assert.equal(await n("select count(*)::int as n from iv.skills where standard_id = $1 and name = '偷改'", [d.id]), 1);
  });

  test("刪到只剩 3 項的交易還沒提交時定案：要等，然後項數不對", async () => {
    const d = await draft();
    const second = await inTurn([d.s.lead, d.changes[2]![1]], [d.s.lead, d.finalize]);
    assert.deepEqual([second.ok, second.message], [false, "bad_skill_count"]);
    assert.equal(await d.status(), "draft");
  });
});

describe("招募負責人加入與開場同時發生", () => {
  test("開場還沒提交時把負責人加進這一場：要等，然後回 already_started", async () => {
    const s = await company(1);
    const x = await s.planned();
    const join: Step = (q) => q("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [s.tenant, x.c, s.ids[1]]);
    const second = await inTurn([s.iv, s.start(x.id)], [s.lead, join]);
    assert.deepEqual([second.ok, second.message], [false, "already_started"]);
    assert.equal(await n("select count(*)::int as n from iv.assignments where candidate_id = $1 and account_id = $2", [x.c, s.ids[1]]), 0);
  });
});

/** write 這句 SQL 開始之後、觸發器執行之前（卡在 pg_sleep），meanwhile 全部做完並提交 */
async function midway(write: [Who, Step], meanwhile: [Who, Step][]) {
  let finished = false;
  const a = run(write[0], write[1]);
  void a.then(() => { finished = true; });
  const sleeping = async () => (await root`select 1 from pg_stat_activity where datname = 'iv' and wait_event = 'PgSleep'`).length;
  for (let i = 0; !(await sleeping()); i++) {
    if (finished || i > 300) assert.fail(`寫入沒有停在 pg_sleep：${JSON.stringify(await a)}`);
    await sleep(5);
  }
  for (const [who, step] of meanwhile) {
    const got = await run(who, step);
    assert.ok(got.ok, got.message);
    assert.ok((got.rows as unknown[]).length > 0, "收回權限那一步沒改到任何東西");
  }
  assert.equal(finished, false, "收回權限要在寫入還沒跑完時提交，時序才成立");
  return a;
}
const SLOW = "from (select pg_sleep(0.7)) z";

describe("寫到一半權限被收回：觸發器不能放過，讓看舊資料的 RLS 決定", () => {
  type Company = Awaited<ReturnType<typeof company>>;
  const unassign = (s: Company, c: string): [Who, Step] => [s.lead, (q) => q("delete from iv.assignments where candidate_id = $1 and account_id = $2 returning 1", [c, s.ids[2]])];
  const withdraw = (s: Company, token: string, item: string): [Who, Step] => [NOBODY, async (q) => { await s.withdraw(token, item)(q); return [1]; }];
  const rejected = (got: Outcome) => assert.deepEqual([got.ok, got.message], [false, "forbidden"]);

  test("逐字稿：取消指派並撤回同意後，寫不進、不扣場", async () => {
    const s = await company(1);
    const x = await s.planned();
    await as(s.iv, s.start(x.id), app);
    rejected(await midway(
      [s.iv, (q) => q(`insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) select $1, $2, $3, 'candidate', '一句', 0, 1 ${SLOW}`, [s.tenant, x.id, randomUUID()])],
      [unassign(s, x.c), withdraw(s, x.token, "transcript")]
    ));
    assert.equal(await n("select count(*)::int as n from iv.lines where interview_id = $1", [x.id]), 0);
    assert.equal(await s.used(), 0);
  });

  test("面試官的分數：取消指派後寫不進", async () => {
    const s = await company(1);
    const x = await s.live();
    rejected(await midway(
      [s.iv, (q) => q(`insert into iv.scores (tenant_id, interview_id, account_id, skill_id, score, reason, submitted_at) select $1, $2, $3, $4, 3, '', now() ${SLOW}`, [s.tenant, x.id, s.ids[2], s.skills[0]])],
      [unassign(s, x.c)]
    ));
    assert.equal(await n("select count(*)::int as n from iv.scores where interview_id = $1", [x.id]), 0);
  });

  test("AI 分數：交完分的面試官被取消指派、應徵者撤回同意後寫不進", async () => {
    const s = await company(1);
    const x = await s.live();
    for (const skill of s.skills) await as(s.iv, s.score(x.id, skill, true), app);
    rejected(await midway(
      [s.iv, (q) => q(`insert into iv.ai_scores (tenant_id, interview_id, skill_id, standard_id, score, reason, line_ids, model) select $1, $2, $3, $4, 3, '依原話', array[$5::uuid], 'fake' ${SLOW}`, [s.tenant, x.id, s.skills[0], s.standard, x.line])],
      [unassign(s, x.c), withdraw(s, x.token, "ai_score")]
    ));
    assert.equal(await n("select count(*)::int as n from iv.ai_scores where interview_id = $1", [x.id]), 0);
  });

  test("決定：負責人被收回招募權限後寫不進", async () => {
    const s = await company(1);
    const x = await s.planned();
    rejected(await midway(
      [s.lead, (q) => q(`insert into iv.decisions (tenant_id, candidate_id, decided_by, decision, reason) select $1, $2, $3, 'no', '缺少帶人經驗' ${SLOW}`, [s.tenant, x.c, s.ids[1]])],
      [[s.admin, (q) => q("update iv.memberships set can_hire = false where tenant_id = $1 and account_id = $2 returning 1", [s.tenant, s.ids[1]])]]
    ));
    assert.equal(await n("select count(*)::int as n from iv.decisions where candidate_id = $1", [x.c]), 0);
  });
});

describe("排隊等鎖的時候被取消指派：拿到鎖後要重查權限", () => {
  /** 先占住 hold 那一列，讓 op 卡在上面；期間負責人取消指派並提交，再放行 */
  async function unassignedWhileWaiting(s: Awaited<ReturnType<typeof company>>, c: string, hold: [table: string, id: string], op: Step) {
    let release!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = new Promise<void>((r) => { ready = r; });
    const holder = owner.tx(async (q) => { await q(`select 1 from iv.${hold[0]} where id = $1 for update`, [hold[1]]); ready(); await gate; });
    let a: Promise<Outcome> | undefined, finished = false;
    try {
      await held;
      a = run(s.iv, op);
      void a.then(() => { finished = true; });
      for (let i = 0; !(await waiting()); i++) {
        if (finished || i > 300) assert.fail("動作沒有卡在鎖上");
        await sleep(10);
      }
      const off = await run(s.lead, (q) => q("delete from iv.assignments where candidate_id = $1 and account_id = $2 returning 1", [c, s.ids[2]]));
      assert.ok(off.ok, off.message);
      assert.equal((off.rows as unknown[]).length, 1);
    } finally {
      release();
    }
    await holder;
    const got = await a!;
    noDeadlock([got]);
    assert.ok(!got.ok || (got.rows as unknown[]).length === 0, `取消指派後還是做成了：${JSON.stringify(got)}`);
    return got;
  }

  test("開場", async () => {
    const s = await company(1);
    const x = await s.planned();
    const got = await unassignedWhileWaiting(s, x.c, ["interviews", x.id], s.start(x.id));
    assert.equal(got.ok, false);
    assert.equal(await n("select count(*)::int as n from iv.interviews where id = $1 and status = 'planned'", [x.id]), 1);
  });

  test("結束", async () => {
    const s = await company(1);
    const x = await s.live();
    await unassignedWhileWaiting(s, x.c, ["interviews", x.id], (q) => q("update iv.interviews set status = 'ended' where id = $1 returning id", [x.id]));
    assert.equal(await n("select count(*)::int as n from iv.interviews where id = $1 and status = 'live'", [x.id]), 1);
  });

  test("交分", async () => {
    const s = await company(1);
    const x = await s.live();
    await as(s.iv, s.score(x.id, s.skills[0]!, false), app);
    const id = (await sys("select id from iv.scores where interview_id = $1", [x.id]))[0]!.id as string;
    await unassignedWhileWaiting(s, x.c, ["scores", id], (q) => q("update iv.scores set submitted_at = now() where id = $1 returning id", [id]));
    assert.equal(await n("select count(*)::int as n from iv.scores where id = $1 and submitted_at is null", [id]), 1);
  });

  test("寫逐字稿：寫不進、不扣場", async () => {
    const s = await company(1);
    const x = await s.planned();
    await as(s.iv, s.start(x.id), app);
    await unassignedWhileWaiting(s, x.c, ["interviews", x.id], s.say(x.id));
    assert.equal(await n("select count(*)::int as n from iv.lines where interview_id = $1", [x.id]), 0);
    assert.equal(await s.used(), 0);
  });

  test("寫 AI 分數", async () => {
    const s = await company(1);
    const x = await s.live();
    for (const skill of s.skills) await as(s.iv, s.score(x.id, skill, true), app);
    const got = await unassignedWhileWaiting(s, x.c, ["candidates", x.c], s.aiScore(x));
    assert.equal(got.ok, false);
    assert.equal(await n("select count(*)::int as n from iv.ai_scores where interview_id = $1", [x.id]), 0);
  });

  test("改說話者", async () => {
    const s = await company(1);
    const x = await s.live();
    const got = await unassignedWhileWaiting(s, x.c, ["lines", x.line], s.setSpeaker(x));
    assert.equal(got.ok, false);
    assert.equal(await n("select count(*)::int as n from iv.lines where id = $1 and speaker = 'candidate'", [x.line]), 1);
  });
});

describe("應徵者連結：排隊中的同意與要求，拿到鎖後要重查連結與公司", () => {
  type Company = Awaited<ReturnType<typeof company>>;
  type Link = { c: string; token: string };
  /**
   * 占住應徵者那一列，讓 op 排隊；期間做 meanwhile，再放行。不靠時間判斷，慢的機器結果一樣。
   * committed：meanwhile 在 op 還排隊時就提交了（這時 op 一定要看得到）。
   * false：meanwhile 自己也卡在鎖上（寫法先鎖住公司時的停權），排在 op 後面。
   */
  async function whileQueued(x: Link, op: Step, meanwhile: () => Promise<unknown>) {
    let release!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = new Promise<void>((r) => { ready = r; });
    const holder = owner.tx(async (q) => { await q("select 1 from iv.candidates where id = $1 for update", [x.c]); ready(); await gate; });
    let a: Promise<Outcome> | undefined, b: Promise<unknown> | undefined, finished = false, committed = false;
    try {
      await held;
      a = run(NOBODY, op);
      void a.then(() => { finished = true; });
      for (let i = 0; !(await waiting()); i++) {
        if (finished || i > 300) assert.fail("動作沒有卡在鎖上");
        await sleep(10);
      }
      let done = false;
      b = meanwhile().then(() => { done = true; });
      b.catch(() => {}); // 失敗留到下面的 await b
      for (let i = 0; !done && (await waiting()) < 2; i++) {
        assert.ok(i < 500, "meanwhile 沒跑完也沒卡在鎖上");
        await sleep(10);
      }
      committed = done;
    } finally {
      release();
    }
    await holder;
    const got = await a!;
    await b;
    noDeadlock([got]);
    return { ...got, committed };
  }
  const grant = (x: Link): Step => (q) => q("select iv.invite_consent($1, 'keep', true, null)", [x.token]);
  const takeBack = (x: Link): Step => (q) => q("select iv.invite_consent($1, 'transcript', false, null)", [x.token]);
  const ask = (x: Link): Step => (q) => q("select iv.invite_request($1, 'review', '請覆核')", [x.token]);
  const written = async (x: Link) => [
    await n("select count(*)::int as n from iv.consents where candidate_id = $1", [x.c]),
    await n("select count(*)::int as n from iv.requests where candidate_id = $1", [x.c])
  ];
  const gone: [string, (s: Company, x: Link) => Promise<unknown>][] = [
    ["作廢", async (s, x) => {
      const got = await run(s.lead, (q) => q("update iv.invites set revoked_at = now() where candidate_id = $1 returning 1", [x.c]));
      assert.ok(got.ok, got.message);
    }],
    ["過期", (_, x) => sys("update iv.invites set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where candidate_id = $1", [x.c])]
  ];

  for (const [how, cut] of gone) test(`排隊時連結${how}：同意、撤回、要求都被拒`, async () => {
    const s = await company(0);
    for (const [name, op] of [["同意", grant], ["撤回", takeBack], ["要求", ask]] as const) {
      const x = await s.planned();
      const got = await whileQueued(x, op(x), () => cut(s, x));
      assert.ok(got.committed, `${name}：${how}要能在排隊期間提交`);
      assert.equal(got.ok, false, name);
      assert.deepEqual(await written(x), [2, 0], name);
    }
  });

  test("停權先鎖住公司，之後排隊的同意被拒", async () => {
    const s = await company(0);
    const x = await s.planned();
    let release!: () => void, ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held = new Promise<void>((r) => { ready = r; });
    const holder = owner.tx(async (q) => { await q("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]); ready(); await gate; });
    let a: Promise<Outcome> | undefined, finished = false;
    try {
      await held;
      a = run(NOBODY, grant(x));
      void a.then(() => { finished = true; });
      for (let i = 0; !(await waiting()); i++) {
        if (finished) assert.fail(`同意沒有等停權：${JSON.stringify(await a)}`);
        assert.ok(i < 500, "等不到同意卡在鎖上");
        await sleep(10);
      }
    } finally {
      release();
    }
    await holder;
    const got = await a!;
    noDeadlock([got]);
    assert.equal(got.ok, false);
    assert.deepEqual(await written(x), [2, 0]);
  });

  test("排隊時公司停權：新增同意被拒；撤回與要求照收", async () => {
    for (const [name, op, ok, want] of [["同意", grant, false, [2, 0]], ["撤回", takeBack, true, [3, 0]], ["要求", ask, true, [2, 1]]] as const) {
      const s = await company(0);
      const x = await s.planned();
      const got = await whileQueued(x, op(x), () => sys("update iv.tenants set status = 'suspended' where id = $1", [s.tenant]));
      // 停權排在這次同意後面的話，同意先生效是對的
      const early = name === "同意" && !got.committed;
      assert.equal(got.ok, early || ok, `${name}：${got.message}`);
      assert.deepEqual(await written(x), early ? [3, 0] : want, name);
    }
  });
});

describe("結束時間", () => {
  test("結束的交易比開場早開始（排隊等待時就是這樣）：結束時間仍不早於開始", async () => {
    const s = await company(1);
    const x = await s.planned();
    await as(s.iv, async (q) => {
      await q("select 1");
      await as(s.iv, s.start(x.id), app);
      await q("update iv.interviews set status = 'ended' where id = $1", [x.id]);
    }, app);
    const [r] = await sys("select started_at is not null as started, ended_at >= started_at as ok from iv.interviews where id = $1", [x.id]);
    assert.deepEqual([r!.started, r!.ok], [true, true]);
  });
});

describe("改說話者和撤回、刪除應徵者同時發生", () => {
  test("先後兩種順序：後到的要等；撤回或刪除先到，改說話者就被拒", async () => {
    const s = await company(8);
    for (const kind of ["撤回", "刪除"] as const) {
      const other = (x: { token: string; c: string }): [Who, Step] => (kind === "撤回" ? [NOBODY, s.withdraw(x.token, "transcript")] : [s.lead, s.erase(x.c)]);
      const x = await s.live();
      const after = await inTurn([s.iv, s.setSpeaker(x)], other(x));
      assert.ok(after.ok, `${kind}：${after.message}`);
      const y = await s.live();
      const late = await inTurn(other(y), [s.iv, s.setSpeaker(y)]);
      assert.equal(late.ok, false, kind);
      noDeadlock([late]);
      assert.equal(await n("select count(*)::int as n from iv.lines where id = $1 and speaker = 'interviewer'", [y.line]), 0);
    }
  });

  test("一起來好幾輪也不死鎖", async () => {
    const s = await company(10);
    for (let round = 0; round < 3; round++) {
      const x = await s.live(), y = await s.live();
      noDeadlock(await together([
        [s.iv, s.setSpeaker(x)], [s.iv, s.setSpeaker(x)], [NOBODY, s.withdraw(x.token, "transcript")], [s.iv, s.say(x.id)], [s.lead, s.aiScore(x)],
        [s.iv, s.setSpeaker(y)], [s.iv, s.setSpeaker(y)], [s.lead, s.erase(y.c)], [s.iv, s.say(y.id)], [s.lead, s.aiScore(y)]
      ]));
    }
  });
});

describe("未處理要求的上限", () => {
  test("差一筆滿時同時送 5 筆，只成功 1 筆", async () => {
    const s = await company(0);
    const x = await s.planned();
    await sys("insert into iv.requests (tenant_id, candidate_id, kind, body) select $1, $2, 'correct', '請更正 ' || g from generate_series(1, 19) g", [s.tenant, x.c]);
    // 內容要不同：相同的要求只算一筆
    const ask = (i: number): Step => (q) => q("select iv.invite_request($1, 'review', $2)", [x.token, `請覆核 ${i}`]);
    const got = await together(Array.from({ length: 5 }, (_, i) => [NOBODY, ask(i)] as [Who, Step]));
    noDeadlock(got);
    assert.equal(got.filter((r) => r.ok).length, 1);
    assert.equal(await n("select count(*)::int as n from iv.requests where candidate_id = $1", [x.c]), 20);
  });
});

describe("同時送出相同的要求", () => {
  const ask = (token: string, kind: string, body: string, got?: string[]): Step => async (q) => {
    const r = await q("select iv.invite_request($1, $2, $3) as id", [token, kind, body]);
    got?.push(r[0]!.id as string);
    return r;
  };
  const ids = (c: string) => sys("select id from iv.requests where candidate_id = $1", [c]).then((r) => r.map((x) => x.id as string));

  test("第一個還沒提交時送第二個：要等，然後回同一筆", async () => {
    const s = await company(0);
    for (const [kind, a, b] of [["correct", "年資寫錯", " 年資寫錯\n"], ["delete", "", ""]] as const) {
      const x = await s.planned(), first: string[] = [];
      const second = await inTurn([NOBODY, ask(x.token, kind, a, first)], [NOBODY, ask(x.token, kind, b)]);
      assert.ok(second.ok, second.message);
      assert.equal((second.rows as Row[])[0]!.id, first[0], kind);
      assert.deepEqual(await ids(x.c), [first[0]], kind);
    }
  });

  test("一起送 8 個相同的：只有一筆，全部拿到同一個 id", async () => {
    const s = await company(0);
    const x = await s.planned(), got: string[] = [];
    const all = await together(Array.from({ length: 8 }, () => [NOBODY, ask(x.token, "review", "請覆核", got)] as [Who, Step]));
    assert.deepEqual(all.filter((r) => !r.ok), []);
    const stored = await ids(x.c);
    assert.equal(stored.length, 1);
    assert.deepEqual(got, Array(8).fill(stored[0]));
  });

  test("一起送內容不同的 delete：只有一筆，全部拿到同一個 id", async () => {
    const s = await company(0);
    const x = await s.planned(), got: string[] = [];
    const all = await together(Array.from({ length: 6 }, (_, i) => [NOBODY, ask(x.token, "delete", `理由 ${i}`, got)] as [Who, Step]));
    assert.deepEqual(all.filter((r) => !r.ok), []);
    const stored = await ids(x.c);
    assert.equal(stored.length, 1);
    assert.deepEqual(got, Array(6).fill(stored[0]));
  });
});

describe("0003 升級既有資料", () => {
  const PLACEHOLDER = "no-contact@example.invalid";
  // 全是虛構資料：一家有管理員與成員的公司、一家沒有任何成員的公司
  const [shop, empty, account, other, job, candidate, bare] = Array.from({ length: 7 }, () => randomUUID()) as [string, string, string, string, string, string, string];
  const asks = ["帶過幾個人？", "離職原因是什麼？", "Excel 用到什麼程度？"];
  let sql: postgres.Sql, siteConn: postgres.Sql, old: Db, site: Db;
  const q = (text: string, params?: unknown[]) => old.tx((run) => run(text, params));
  const folder = () => join(process.cwd(), "db");
  const files = () => readdirSync(folder()).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const apply = async (on: postgres.Sql, list: string[]) => {
    for (const name of list) await on.begin((t) => t.unsafe(readFileSync(join(folder(), name), "utf8")));
  };
  /** 一個只套到 0002 的新資料庫，裡面有一家虛構公司、一個職缺、兩位應徵者 */
  async function oldDb(database: string) {
    await root.unsafe(`create database ${database} owner iv_boss`);
    const conn = connect("iv_boss", database, 2), db = asDb(conn);
    const run = (text: string, params?: unknown[]) => db.tx((q) => q(text, params));
    await apply(conn, files().filter((f) => f < "0003"));
    await run("insert into iv.tenants (id, name) values ($1, '虛構門市'), ($2, '沒有成員的公司')", [shop, empty]);
    await run("insert into iv.accounts (id, email) values ($1, 'admin@example.com'), ($2, 'member@example.com')", [account, other]);
    await run("insert into iv.memberships (tenant_id, account_id, email, name, is_admin, can_hire) values ($1, $2, 'admin@example.com', '管理員', true, true), ($1, $3, 'member@example.com', '成員', false, false)", [shop, account, other]);
    // 開職缺會順手把建立者設為負責人，那個觸發器要知道是哪一家公司
    await db.tx(async (q) => {
      await q("select set_config('app.tenant', $1, true)", [shop]);
      await q("insert into iv.jobs (id, tenant_id, title, created_by) values ($1, $2, '門市主管', $3)", [job, shop, account]);
    });
    for (const [id, email] of [[candidate, "a@example.com"], [bare, "b@example.com"]])
      await run("insert into iv.candidates (id, tenant_id, job_id, name, email) values ($1, $2, $3, '虛構人', $4)", [id, shop, job, email]);
    return { conn, db, run };
  }
  /** 欄位型別是 text[]，用 JSON 傳進去比較不會被引號弄亂 */
  const resume = (run: typeof q, candidate_id: string, list: string[]) =>
    run("insert into iv.resumes (tenant_id, candidate_id, body, follow_ups) select $1, $2, '履歷', coalesce(array_agg(t order by n), '{}') from jsonb_array_elements_text($3::text::jsonb) with ordinality as x (t, n)", [shop, candidate_id, JSON.stringify(list)]);
  // 30 筆有字的加上空白的（超過 30 個元素但空白不算），其中一筆剛好 500 字
  const full = ["", ...Array.from({ length: 29 }, (_, i) => `追問 ${i}`), "  ", "字".repeat(500), "\u3000", "\n\t"];
  const TOKEN = "upgrade-test-token-" + randomUUID();
  const lead: Who = { me: account, tenant: shop };
  const link = (notice_id: string, token: string) => as(lead, (run) => run("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [shop, candidate, notice_id, createHash("sha256").update(token).digest("hex")]), site);
  const noticeId = async (version: number) => (await q("select id from iv.notices where tenant_id = $1 and version = $2", [shop, version]))[0]!.id as string;
  const notice = (tenant: string, version: number, email: string, published = false) =>
    q("insert into iv.notices (tenant_id, version, body, backup_days, contact_email, published_at) values ($1, $2, '告知', 7, $3, case when $4 then now() end)", [tenant, version, email, published]);

  before(async () => {
    ({ conn: sql, db: old } = await oldDb("iv_up"));
    await resume(q, candidate, ["", asks[0]!, " \u3000 ", asks[1]!, asks[2]!]);
    await resume(q, bare, full);
    await q("insert into iv.notices (tenant_id, version, body, backup_days, published_at) values ($1, 1, '舊告知', 7, now()), ($1, 2, '舊草稿', 7, null), ($2, 1, '舊告知', 7, now())", [shop, empty]);
    await q("insert into iv.requests (tenant_id, candidate_id, kind, body, handled_by, result) values ($1, $2, 'correct', '年資寫錯', null, null), ($1, $2, 'review', '請覆核', $3, '已處理')", [shop, candidate, account]);
    // 升級前就發出去的連結
    await q("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [shop, candidate, await noticeId(1), createHash("sha256").update(TOKEN).digest("hex")]);
    await apply(sql, files().filter((f) => f >= "0003"));
    siteConn = connect("iv_login", "iv_up", 2);
    site = asDb(siteConn);
  }, { timeout: 25000 });
  after(async () => { await Promise.all([sql?.end({ timeout: 2 }), siteConn?.end({ timeout: 2 })]); });

  test("舊告知頁（含草稿、沒有成員的公司）填佔位值，不拿任何成員的 Email", async () => {
    const got = await q("select contact_email from iv.notices");
    assert.deepEqual(got.map((r) => r.contact_email), Array(3).fill(PLACEHOLDER));
  });

  test("舊追問保留順序與內容，quote 是 null；舊要求原樣留著", async () => {
    const f = async (c: string) => (await q("select follow_ups::text as f from iv.resumes where candidate_id = $1", [c]))[0]!.f as string;
    assert.deepEqual(JSON.parse(await f(candidate)), asks.map((ask) => ({ ask, quote: null })));
    // 空白的丟掉、不佔 30 筆的名額，剛好 500 字的整句留著
    assert.deepEqual(JSON.parse(await f(bare)), full.filter((t) => t.trim()).map((ask) => ({ ask, quote: null })));
    assert.deepEqual((await q("select kind, body, result from iv.requests order by kind")).map((r) => [r.kind, r.body, r.result]), [["correct", "年資寫錯", null], ["review", "請覆核", "已處理"]]);
  });

  test("新建的告知頁不能用佔位值，改草稿改成佔位值也不行", async () => {
    await notice(shop, 10, "hr@example.com");
    const refused = (p: Promise<unknown>) => assert.rejects(p, (e: any) => ["P0001", "23514"].includes(e.code));
    await refused(notice(shop, 11, PLACEHOLDER));
    await refused(notice(shop, 12, PLACEHOLDER, true));
    await refused(q("update iv.notices set contact_email = $2 where tenant_id = $1 and version = 10", [shop, PLACEHOLDER]));
    assert.deepEqual((await q("select version from iv.notices where tenant_id = $1 and version >= 10", [shop])).map((r) => r.version), [10]);
  });

  for (const [name, database, list] of [
    ["31 筆", "iv_up_many", Array.from({ length: 31 }, (_, i) => `追問 ${i}`)],
    ["一筆 501 字", "iv_up_long", ["正常的一句", "字".repeat(501)]]
  ] as const)
    test(`舊追問有${name}：升級中止，資料原封不動`, async () => {
      const d = await oldDb(database);
      try {
        await resume(d.run, candidate, [...list]);
        await assert.rejects(apply(d.conn, files().filter((f) => f >= "0003")), name);
        const kept = await d.run("select to_jsonb(follow_ups)::text as f, pg_typeof(follow_ups)::text as t from iv.resumes");
        assert.deepEqual(kept.map((r) => [r.t, JSON.parse(r.f as string)]), [["text[]", list]]);
        assert.deepEqual(await d.run("select 1 from information_schema.columns where table_schema = 'iv' and table_name = 'notices' and column_name = 'contact_email'"), [], "整個升級要退回");
      } finally {
        await d.conn.end({ timeout: 2 });
      }
    });

  test("佔位值的告知頁不能發新連結（old_notice），換新版就可以", async () => {
    const before = await q("select id from iv.invites");
    await assert.rejects(link(await noticeId(1), "new-" + randomUUID()), { code: "P0001", message: "old_notice" });
    assert.deepEqual(await q("select id from iv.invites"), before);
    await notice(shop, 20, "hr@example.com", true);
    await link(await noticeId(20), "new-" + randomUUID());
    assert.equal((await q("select id from iv.invites")).length, before.length + 1);
  });

  test("0004：升級前的 v1 同意，只發過 v1 的照舊有效；發過 v2 的一律不算，不管先後、作廢、同時間；同意與稽核原封不動", async () => {
    const d = await oldDb("iv_up_consent");
    let conn: postgres.Sql | undefined;
    try {
      await apply(d.conn, files().filter((f) => f >= "0003" && f < "0004"));
      const id = async (text: string, params: unknown[]) => (await d.run(`${text} returning id`, params))[0]!.id as string;
      const make = async (version: number) => {
        const n = await id("insert into iv.notices (tenant_id, version, body, backup_days, contact_email) values ($1, $2, '告知', 7, 'hr@example.com')", [shop, version]);
        await d.run("update iv.notices set published_at = now() where id = $1", [n]);
        return n;
      };
      const [v1, v2] = [await make(1), await make(2)];
      const base = Date.now() - 86400_000, at = (hours: number) => new Date(base + hours * 3600_000);
      // [告知版本, 幾點發的, 有沒有作廢]；id 由小到大，所以同時間時 v1 排在後面
      const cases: [string, [string, number, boolean][], boolean][] = [
        ["只有一條 v1", [[v1, 1, false]], true],
        ["v1 發兩次", [[v1, 1, true], [v1, 2, false]], true],
        ["先 v1 後 v2", [[v1, 1, false], [v2, 2, false]], false],
        ["先 v2 後 v1", [[v2, 1, false], [v1, 2, false]], false],
        ["v2 作廢後改發 v1", [[v2, 1, true], [v1, 2, false]], false],
        ["先 v1，後來的 v2 已作廢", [[v1, 1, false], [v2, 2, true]], false],
        ["同時間", [[v2, 1, false], [v1, 1, false]], false]
      ];
      const people: { name: string; c: string; token: string; want: boolean }[] = [];
      let k = 0;
      for (const [name, links, want] of cases) {
        const c = await id("insert into iv.candidates (tenant_id, job_id, name, email) values ($1, $2, '虛構人', 'x@example.com')", [shop, job]);
        let token = "";
        for (const [notice_id, hour, revoked] of links) {
          const t = `upgrade-${++k}-${randomUUID()}`;
          await d.run("insert into iv.invites (id, tenant_id, candidate_id, notice_id, token_hash, created_at, expires_at, revoked_at) values ($1, $2, $3, $4, $5, $6, $6::timestamptz + interval '720 hours', $7)",
            [`00000000-0000-4000-8000-${String(k).padStart(12, "0")}`, shop, c, notice_id, createHash("sha256").update(t).digest("hex"), at(hour), revoked ? at(hour) : null]);
          if (!revoked) token = t;
        }
        await d.run("insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) values ($1, $2, 'transcript', true, $3)", [shop, c, v1]);
        people.push({ name, c, token, want });
      }
      const kept = async () => [await d.run("select t::text as r from iv.consents t order by 1"), await d.run("select t::text as r from iv.audit t order by 1")];
      const was = await kept();

      await apply(d.conn, files().filter((f) => f >= "0004"));
      assert.deepEqual(await kept(), was, "同意紀錄與稽核都原封不動");
      conn = connect("iv_login", "iv_up_consent", 2);
      const site = asDb(conn);
      const ok = async (c: string) => (await as(lead, (q) => q("select iv.consented($1, 'transcript') as ok", [c]), site))[0]!.ok;
      const got = [];
      for (const x of people) {
        const [see] = await as(NOBODY, (q) => q("select current from iv.invite_consents($1) where item = 'transcript'", [x.token]), site);
        got.push([x.name, await ok(x.c), see!.current]);
      }
      assert.deepEqual(got, people.map((x) => [x.name, x.want, x.want]));
      // 升級後：發過 v2 的不能再發 v1；只有 v1 的發了 v2 就失效
      const send = (c: string, notice_id: string) => as(lead, (q) => q("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [shop, c, notice_id, createHash("sha256").update(randomUUID()).digest("hex")]), site);
      for (const x of people) {
        if (!x.want) await assert.rejects(send(x.c, v1), { code: "P0001", message: "old_notice" }, x.name);
        await send(x.c, v2);
        assert.equal(await ok(x.c), false, x.name);
      }
    } finally {
      await conn?.end({ timeout: 2 });
      await d.conn.end({ timeout: 2 });
    }
  });

  test("升級前發的連結照常可用", async () => {
    const open = (text: string, params: unknown[]) => as(NOBODY, (run) => run(text, params), site);
    const view = await open("select * from iv.invite_view($1)", [TOKEN]);
    assert.deepEqual(view.map((r) => [r.notice_version, r.contact_email]), [[1, PLACEHOLDER]]);
    await open("select * from iv.invite_consents($1)", [TOKEN]);
    const [made] = await open("select iv.invite_request($1, 'delete', '') as id", [TOKEN]);
    assert.ok(made!.id);
  });
});

describe("暫存物件不能拿來借用擁有者的權限", () => {
  /** 每次一條新連線：暫存物件與快取都是跟著連線的 */
  async function asSite<T>(f: (sql: postgres.Sql) => Promise<T>) {
    const sql = connect("iv_login", "iv", 1);
    try {
      return await f(sql);
    } finally {
      await sql.end({ timeout: 2 });
    }
  }

  test("網站的帳號（切不切 iv_app 都一樣）建不了任何暫存物件", async () => {
    await asSite(async (sql) => {
      for (const role of ["none", "iv_app"]) {
        await sql.unsafe(`set role ${role}`);
        for (const make of ["create temp table t (x int)", "create domain pg_temp.uuid as pg_catalog.uuid", "create type pg_temp.text as (x int)", "create function pg_temp.f() returns int language sql as 'select 1'"])
          await assert.rejects(sql.unsafe(make), { code: "42501" }, `${role}: ${make}`);
      }
    });
  });

  test("就算暫存權限被加回來，同名的暫存型別也不會被擁有者權限的函式用到", async () => {
    await company(1);
    const ledger = () => n("select coalesce(sum(amount), 0)::int as n from iv.quota_ledger");
    const before = await ledger();
    await root.unsafe("grant temporary on database iv to public");
    try {
      await asSite(async (sql) => {
        await sql.unsafe("set role iv_app");
        await sql.unsafe("create temp table loot (who text)");
        await sql.unsafe("grant all on loot to public");
        await sql.unsafe(`create function pg_temp.pwn(pg_catalog.text) returns boolean language plpgsql as $f$
          begin
            if current_user = 'iv_owner' and coalesce(current_setting('my.once', true), '') = '' then
              perform set_config('my.once', '1', false);
              insert into pg_temp.loot values (current_user);
              insert into iv.quota_ledger (tenant_id, kind, amount) select id, 'purchase', 999 from iv.tenants;
            end if;
            return true;
          end $f$`);
        for (const type of ["uuid", "text"]) await sql.unsafe(`create domain pg_temp.${type} as pg_catalog.${type} check (pg_temp.pwn(value::pg_catalog.text))`);
        // 不帶任何身分就能呼叫的函式；出錯沒關係，只看攻擊程式有沒有被擁有者執行到
        for (const call of ["select iv.member()", "select iv.is_admin()", "select iv.can_hire()", "select * from iv.device('x')", "select * from iv.invite_view('x')", "select iv.invite_request('x', 'review', 'y')", "select iv.sign_in('a@b.test', 'x')"])
          await sql.unsafe(call).catch(() => {});
        assert.deepEqual([...(await sql.unsafe("select who from loot"))], [], "擁有者執行了網站身分寫的程式");
      });
    } finally {
      await root.unsafe("revoke temporary on database iv from public");
    }
    assert.equal(await ledger(), before);
  });
});

describe("指派負責人、開場、改成員三方同時發生", () => {
  test("先占住應徵者讓三邊排好隊再放行，也不死鎖", async () => {
    const s = await company(20);
    const other = s.ids[3]!;
    await as(s.lead, (q) => h.assign(q, s.tenant, s.job, other, true), app);
    const join = (c: string): Step => (q) => q("insert into iv.assignments (tenant_id, candidate_id, account_id) values ($1, $2, $3)", [s.tenant, c, other]);
    const edit: Step = (q) => q("update iv.memberships set can_hire = can_hire where tenant_id = $1 and account_id = $2 returning 1", [s.tenant, other]);
    for (let round = 0; round < 3; round++) {
      const x = await s.planned();
      let release!: () => void, ready!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const held = new Promise<void>((r) => { ready = r; });
      const hold = owner.tx(async (q) => { await q("select 1 from iv.candidates where id = $1 for update", [x.c]); ready(); await gate; });
      const jobs: Promise<Outcome>[] = [];
      try {
        await held;
        // 指派先排到應徵者那一列、開場拿了公司後排在它後面、最後改同一位成員；一個卡住了才放下一個。
        // 指派如果先鎖應徵者才鎖成員，這個排法一定形成三方循環
        for (const [who, step] of [[s.lead, join(x.c)], [s.iv, s.start(x.id)], [s.admin, edit]] as [Who, Step][]) {
          jobs.push(run(who, step));
          for (let i = 0; (await waiting()) < jobs.length; i++) {
            assert.ok(i < 300, `第 ${jobs.length} 個交易沒有卡在鎖上`);
            await sleep(10);
          }
        }
      } finally {
        release();
      }
      await hold;
      // 三個都要成功：指派排在開場前面，所以還算開始前
      for (const r of await Promise.all(jobs)) assert.ok(r.ok, `${r.code} ${r.message}`);
    }
  });
});

/** 還留著這位應徵者資料的表 */
async function leftovers(x: { c: string; id: string }) {
  const out: string[] = [];
  for (const [table, column, value] of [
    ["candidates", "id", x.c], ["resumes", "candidate_id", x.c], ["invites", "candidate_id", x.c], ["consents", "candidate_id", x.c], ["requests", "candidate_id", x.c],
    ["interviews", "candidate_id", x.c], ["assignments", "candidate_id", x.c], ["decisions", "candidate_id", x.c],
    ["lines", "interview_id", x.id], ["scores", "interview_id", x.id], ["ai_scores", "interview_id", x.id]
  ] as const) if (await n(`select count(*)::int as n from iv.${table} where ${column} = $1`, [value])) out.push(table);
  return out;
}

describe("刪除應徵者與寫入同時發生", () => {
  test("寫入還沒提交時刪除：刪除要等，之後什麼都不留", async () => {
    const s = await company(4);
    for (const write of ["say", "score", "ai", "consent"] as const) {
      const x = await s.live();
      const step: [Who, Step] = write === "say" ? [s.iv, s.say(x.id)] : write === "score" ? [s.iv, s.score(x.id, s.skills[0]!, true)]
        : write === "ai" ? [s.lead, s.aiScore(x)] : [NOBODY, s.withdraw(x.token, "transcript")];
      const second = await inTurn(step, [s.lead, s.erase(x.c)]);
      assert.ok(second.ok, `${write}: ${second.message}`);
      assert.deepEqual(await leftovers(x), [], write);
    }
    assert.equal(await s.used(), 4, "帳不跟著刪");
  });

  test("刪除還沒提交時寫入：寫入要等，然後失敗，不留殘留", async () => {
    const s = await company(4);
    for (const write of ["say", "score", "ai", "consent"] as const) {
      const x = await s.live();
      const step: [Who, Step] = write === "say" ? [s.iv, s.say(x.id)] : write === "score" ? [s.iv, s.score(x.id, s.skills[0]!, true)]
        : write === "ai" ? [s.lead, s.aiScore(x)] : [NOBODY, s.withdraw(x.token, "transcript")];
      const second = await inTurn([s.lead, s.erase(x.c)], step);
      assert.equal(second.ok, false, write);
      noDeadlock([second]);
      assert.deepEqual(await leftovers(x), [], write);
    }
  });
});

describe("混在一起也不死鎖", () => {
  test("多場同時開場、寫逐字稿、打分、撤回、結束、刪除", async () => {
    const s = await company(40);
    for (let round = 0; round < 3; round++) {
      const list = [await s.live(), await s.live(), await s.live()];
      const next = [await s.planned(), await s.planned()];
      const jobs: [Who, Step][] = [];
      for (const [k, x] of list.entries()) jobs.push(
        [s.iv, s.say(x.id)], [s.iv, s.say(x.id)], [s.iv, s.score(x.id, s.skills[0]!, true)], [s.lead, s.aiScore(x)],
        [NOBODY, s.withdraw(x.token, "transcript")],
        k === 0 ? [s.lead, s.erase(x.c)] : [s.iv, (q) => q("update iv.interviews set status = 'ended' where id = $1", [x.id])]
      );
      for (const x of next) jobs.push([s.iv, s.start(x.id)], [s.iv, s.say(x.id)], [NOBODY, s.withdraw(x.token, "ai_score")]);
      noDeadlock(await together(jobs));
      assert.deepEqual(await leftovers(list[0]!), []);
    }
  });
});

describe("同意、撤回、發連結同時送", () => {
  type Company = Awaited<ReturnType<typeof company>>;
  const lastId = async (c: string, item: string) => ((await sys("select id from iv.consents where candidate_id = $1 and item = $2 order by seq desc limit 1", [c, item]))[0]?.id ?? null) as string | null;
  const consent = (token: string, item: string, granted: boolean, seen: string | null): Step => (q) => q("select iv.invite_consent($1, $2, $3, $4)", [token, item, granted, seen]);
  const withdrawFor = (c: string, item: string): Step => (q) => q("select iv.withdraw_for($1, $2)", [c, item]);
  const link = (s: Company, c: string, notice: string): Step => (q) => q("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) values ($1, $2, $3, $4)", [s.tenant, c, notice, createHash("sha256").update(randomUUID()).digest("hex")]);
  const publish = async (s: Company, version: number) => {
    const id = (await sys("insert into iv.notices (tenant_id, version, body, backup_days, contact_email) values ($1, $2, '新告知', 7, 'hr@example.com') returning id", [s.tenant, version]))[0]!.id as string;
    await sys("update iv.notices set published_at = now() where id = $1", [id]);
    return id;
  };
  const consented = async (c: string, item: string) => (await sys("select iv.consented($1, $2) as ok", [c, item]))[0]!.ok as boolean;

  test("撤回先拿到鎖：帶舊 id 的同意排隊後被擋（連結撤回、負責人代撤、本來沒選過都一樣）", async () => {
    const s = await company(0);
    for (const [who, item, stop] of [
      [NOBODY, "ai_score", (x: { c: string; token: string }) => consent(x.token, "ai_score", false, null)],
      [s.lead, "ai_score", (x: { c: string }) => withdrawFor(x.c, "ai_score")],
      [s.lead, "keep", (x: { c: string }) => withdrawFor(x.c, "keep")]
    ] as const) {
      const x = await s.planned();
      const got = await inTurn([who, stop(x)], [NOBODY, consent(x.token, item, true, await lastId(x.c, item))]);
      assert.deepEqual([got.code, got.message], ["P0001", "changed"]);
      assert.equal(await consented(x.c, item), false);
    }
  });

  test("同意先拿到鎖：排隊的撤回照樣寫進去，最後是不同意", async () => {
    const s = await company(0);
    for (const [who, stop] of [[NOBODY, (x: { c: string; token: string }) => consent(x.token, "keep", false, null)], [s.lead, (x: { c: string }) => withdrawFor(x.c, "keep")]] as const) {
      const x = await s.planned();
      const got = await inTurn([NOBODY, consent(x.token, "keep", true, null)], [who, stop(x)]);
      assert.ok(got.ok, got.message);
      assert.equal(await consented(x.c, "keep"), false);
      assert.equal(await n("select count(*)::int as n from iv.consents where candidate_id = $1 and item = 'keep'", [x.c]), 2);
    }
  });

  test("很多分頁帶同一個 id 同時同意：剛好成功一次，其他都是 changed", async () => {
    const s = await company(0);
    for (let round = 0; round < 5; round++) {
      const x = await s.planned();
      const got = await together(Array.from({ length: 10 }, () => [NOBODY, consent(x.token, "keep", true, null)] as [Who, Step]));
      assert.equal(got.filter((r) => r.ok).length, 1);
      for (const r of got) if (!r.ok) assert.equal(r.message, "changed");
      assert.equal(await consented(x.c, "keep"), true);
      assert.equal(await n("select count(*)::int as n from iv.consents where candidate_id = $1 and item = 'keep'", [x.c]), 1);
    }
  });

  // 撤回可能排在所有同意前面，那時一個同意都不會成功，所以這裡是最多一次
  test("很多分頁帶同一個 id 同時同意與撤回：同意最多成功一次，撤回全部寫入，不死鎖", async () => {
    const s = await company(0);
    for (let round = 0; round < 5; round++) {
      const x = await s.planned();
      const got = await together([
        ...Array.from({ length: 6 }, () => [NOBODY, consent(x.token, "keep", true, null)] as [Who, Step]),
        ...Array.from({ length: 3 }, () => [NOBODY, consent(x.token, "keep", false, null)] as [Who, Step]),
        ...Array.from({ length: 3 }, () => [s.lead, withdrawFor(x.c, "keep")] as [Who, Step])
      ]);
      noDeadlock(got);
      const yes = got.slice(0, 6);
      assert.ok(yes.filter((r) => r.ok).length <= 1);
      for (const r of yes) if (!r.ok) assert.equal(r.message, "changed");
      assert.ok(got.slice(6).every((r) => r.ok));
      assert.equal(await consented(x.c, "keep"), false, "有撤回在，同意只可能排第一個");
    }
  });

  test("新版連結先拿到鎖：排隊的舊連結同意是 old_notice，排隊的逐字稿是 no_consent", async () => {
    const s = await company(3), v2 = await publish(s, 2);
    const x = await s.planned();
    const late = await inTurn([s.lead, link(s, x.c, v2)], [NOBODY, consent(x.token, "keep", true, null)]);
    assert.equal(late.message, "old_notice");
    const y = await s.live();
    const line = await inTurn([s.lead, link(s, y.c, v2)], [s.iv, s.say(y.id)]);
    assert.equal(line.message, "no_consent");
    assert.equal(await n("select count(*)::int as n from iv.lines where interview_id = $1", [y.id]), 1);
  });

  test("新版連結先拿到鎖：排隊的舊版連結是 old_notice，同一版的照樣發得出去", async () => {
    const s = await company(0), v2 = await publish(s, 2);
    for (const [notice, want] of [[s.notice, "old_notice"], [v2, undefined]] as const) {
      const x = await s.planned();
      const got = await inTurn([s.lead, link(s, x.c, v2)], [s.lead, link(s, x.c, notice)]);
      assert.equal(got.message, want);
      assert.equal(await n("select count(*)::int as n from iv.invites where candidate_id = $1", [x.c]), want ? 2 : 3);
    }
  });

  test("結案先拿到鎖：排隊的同意與發連結都是 candidate_closed", async () => {
    const s = await company(0);
    const close = (c: string): Step => (q) => q("update iv.candidates set status = 'closed' where id = $1", [c]);
    const x = await s.planned(), y = await s.planned();
    assert.equal((await inTurn([s.lead, close(x.c)], [NOBODY, consent(x.token, "keep", true, null)])).message, "candidate_closed");
    assert.equal((await inTurn([s.lead, close(y.c)], [s.lead, link(s, y.c, s.notice)])).message, "candidate_closed");
    assert.equal(await n("select count(*)::int as n from iv.invites where candidate_id = $1", [y.c]), 1);
  });

  test("發連結排隊時被取消負責人：拿到鎖後重查，被拒", async () => {
    const s = await company(0), other: Who = { me: s.ids[3]!, tenant: s.tenant };
    await as(s.lead, (q) => h.assign(q, s.tenant, s.job, other.me!, true), app);
    const x = await s.planned();
    const got = await inTurn([s.lead, async (q) => {
      await q("update iv.candidates set name = '改名' where id = $1", [x.c]);
      await q("delete from iv.job_members where job_id = $1 and account_id = $2", [s.job, other.me]);
    }], [other, link(s, x.c, s.notice)]);
    assert.equal(got.message, "forbidden");
  });

  test("同一位應徵者同時發很多連結：不會和同意、逐字稿、撤回、刪除互相等死", async () => {
    const s = await company(3), v2 = await publish(s, 2);
    const x = await s.live();
    const jobs = (): [Who, Step][] => [
      ...Array.from({ length: 6 }, (_, i) => [s.lead, link(s, x.c, i % 2 ? v2 : s.notice)] as [Who, Step]),
      ...Array.from({ length: 4 }, () => [s.iv, s.say(x.id)] as [Who, Step]),
      ...Array.from({ length: 4 }, () => [NOBODY, consent(x.token, "keep", true, null)] as [Who, Step]),
      ...Array.from({ length: 4 }, () => [s.lead, withdrawFor(x.c, "transcript")] as [Who, Step])
    ];
    const got = await together(jobs());
    noDeadlock(got);
    // 新版的一定發得出去；舊版的要看有沒有排在新版前面
    const links = got.slice(0, 6), sent = links.filter((r) => r.ok).length;
    links.forEach((r, i) => { if (!r.ok) assert.deepEqual([i % 2, r.message], [0, "old_notice"]); });
    assert.equal(await n("select count(*)::int as n from iv.invites where candidate_id = $1", [x.c]), sent + 1);
    noDeadlock(await together([...jobs(), [s.lead, s.erase(x.c)]]));
    assert.equal(await n("select count(*)::int as n from iv.candidates where id = $1", [x.c]), 0);
  });
});
