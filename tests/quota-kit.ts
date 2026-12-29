// 扣場測試共用：真的 Postgres、多條連線、網站身分。做法和 tests/parallel.test.ts 一樣，假資料用 tests/candidates-kit.ts。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import postgres from "postgres";
import type { Line } from "../core/contract.ts";
import { as, type Db, type Query, type Row, type Who } from "../core/db.ts";
import { codeOf, MESSAGES } from "../core/errors.ts";
import type { Staff } from "../core/quota.ts";
import { fixtures, rows, sha, shop } from "./candidates-kit.ts";
import { outside } from "./outside.ts";
import { batch, one, wire } from "./wire.ts";

const POOL = 24;
export type Step<T = unknown> = (q: Query) => Promise<T>;
export type Outcome<T = unknown> = { value: T; error?: undefined } | { value?: undefined; error: Error };
export const settle = <T>(p: Promise<T>): Promise<Outcome<T>> => p.then((value) => ({ value }), (error: Error) => ({ error }));

/** 要被這個代碼拒絕，而且有給人看的句子。 */
export async function refused(p: Promise<unknown>, code: string): Promise<Error> {
  const { error } = await settle(p);
  assert.ok(error, `應該被拒絕（${code}），卻成功了`);
  assert.equal(codeOf(error), code, `應該是 ${code}，得到：${error.message}`);
  assert.ok(MESSAGES[code]);
  return error;
}

export const line = (text = "一句", more: Partial<Line> = {}): Line => ({ client_id: randomUUID(), speaker: "candidate", text, start_ms: 0, end_ms: 1, ...more });
export const idsOf = (lines: Line[]) => lines.map((l) => l.client_id);

/** jsonb 的處理要和 core/db.ts 的正式連線一樣，不然這裡過了、上線才壞。 */
const json = { to: 114, from: [114, 3802], serialize: (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)), parse: (v: string) => JSON.parse(v) as unknown };

/** 還沒套用的資料庫提案放在 tests/ops/，檔名和 db/ 的一樣：有就先用它，套用之後把提案拿掉。 */
export function sqlFile(name: string) {
  const plan = join(process.cwd(), "tests/ops", name);
  return existsSync(plan) ? plan : join(process.cwd(), "db", name);
}
const free = () => new Promise<number>((resolve, reject) => {
  const x = createServer().once("error", reject);
  x.listen(0, "127.0.0.1", () => { const p = (x.address() as AddressInfo).port; x.close(() => resolve(p)); });
});
/** 內建的 Postgres，和 tests/outside.ts 開在外面的回傳一樣的東西。 */
export async function inside(pick = free) {
  const dir = mkdtempSync(join(tmpdir(), "iv-quota-"));
  let said = "", port = 0, up = false;
  const make = () => new EmbeddedPostgres({
    databaseDir: join(dir, "data"), port, user: "postgres", password: "test-only", persistent: false, initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "fsync=off", "-c", "max_connections=80", "-c", "deadlock_timeout=200ms"], onLog: (x) => { if (!up) said += x; }, onError: () => {}
  });
  let server = make();
  try {
    await server.initialise();
    // 問到空的埠之後、開起來之前，可能被別的程式佔走：換一個再開。別的原因就失敗，並說出 Postgres 講了什麼
    for (let left = 5; ; left--) {
      port = await pick();
      said = "";
      server = make();
      const { error } = await settle(server.start().then(() => true, (cause) => { throw new Error(`Postgres 開不起來：${said}`, { cause }); }));
      if (!error) { up = true; break; }
      // 已經結束了，讓套件忘記它：不然測試檔結束時套件會等它 5 秒
      (server as unknown as { process?: unknown }).process = undefined;
      if (left <= 1 || !said.includes("could not bind")) throw error;
    }
  } catch (e) {
    // 開不起來的已經自己結束了，不能 stop()：它會一直等，整個檔就沒有結果
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const close = async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); };
  return { host: "127.0.0.1", port, ssl: false as const, database: "iv", user: "postgres", pass: "postgres", close, secret: (_name: string) => "test-only", urlOf: (name: string) => `postgres://${name}:test-only@127.0.0.1:${port}/iv`, another: null };
}
/** 有設 TEST_DATABASE_URL 就開在外面；不能用就失敗，不退回內建的。 */
export async function openPostgres() {
  const on = (await outside()) ?? (await inside());
  const all: postgres.Sql<any>[] = [];
  /** 主資料庫的名稱。測試檔都從這裡拿，不能寫死：開在外面時不會叫 iv。 */
  const { database, secret, urlOf } = on;
  /** 自己開連線；結束時一起關。max 之外的設定蓋過這裡的。 */
  const link = (username: string, more: postgres.Options<any> = {}): postgres.Sql<any> => {
    const sql = postgres({ host: on.host, port: on.port, ssl: on.ssl, username, password: secret(username), database, prepare: false, onnotice: () => {}, ...more });
    all.push(sql);
    return sql;
  };
  const connect = (username: string, on: string, max: number) => link(username, { database: on, max, prepare: true, types: { json }, connection: { lock_timeout: 4000, statement_timeout: 6000 } });
  const close = async () => {
    await Promise.all(all.map((s) => s.end({ timeout: 1 })));
    await on.close();
  };
  try {
    const root = connect(on.user, on.pass, 2);
    if (!on.another) {
      await root.unsafe(`create role iv_boss login password '${secret("iv_boss")}' nosuperuser createrole createdb nobypassrls noreplication`);
      await root.unsafe("create database iv owner iv_boss");
    }
    const ownerSql = connect("iv_boss", database, 4), folder = join(process.cwd(), "db");
    for (const name of readdirSync(folder).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) await ownerSql.unsafe(readFileSync(sqlFile(name), "utf8")); // 好幾句一次送，資料庫自己當成一個交易，一趟就好
    await ownerSql.unsafe(`create role iv_login login noinherit password '${secret("iv_login")}'`);
    await ownerSql.unsafe("grant iv_app to iv_login");
    // 只為了 candidates-kit 的 shop()：它用同一個連線開公司，也用負責人的身分開職缺
    await (on.another ? ownerSql : root).unsafe("grant iv_app to iv_boss with inherit false, set true");
    const app = wire(connect("iv_login", database, POOL));
    const waiting = async () => (await root`select 1 from pg_stat_activity where datname = ${database} and wait_event_type = 'Lock'`).length > 0;

    /** 另一個程式：自己的一條連線。kill 是從伺服器端切斷，沒提交的都不算。 */
    const program = async () => {
      const db = wire(connect("iv_login", database, 1));
      const pid = (await db.tx((q) => q("select pg_backend_pid() as pid")))[0]!.pid as number;
      return {
        db,
        kill: async () => {
          await root`select pg_terminate_backend(${pid})`;
          for (let i = 0; (await root`select 1 from pg_stat_activity where pid = ${pid}`).length; i++) {
            assert.ok(i < 300, "連線切不斷");
            await sleep(10);
          }
        }
      };
    };

    /**
     * first 做完先不提交，second 開始後一定要卡住等它，再放行。fail：first 做完之後整個取消，不提交。
     * 只等「真的在等鎖」這件事，不等固定秒數。
     */
    async function inTurn<A, B>(first: [Who, Step<A>], second: [Who, Step<B>], fail = false): Promise<{ first: Outcome<A>; second: Outcome<B> }> {
      let release!: () => void, ready!: () => void;
      const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<void>((r) => { ready = r; });
      const a = settle(as(first[0], async (q) => {
        const r = await first[1](q);
        ready();
        await gate;
        if (fail) throw new Error("程式中途失敗");
        return r;
      }, app));
      let b: Promise<Outcome<B>>;
      try {
        const early = await Promise.race([reached, a]);
        if (early) assert.fail(`第一個就失敗了：${early.error?.message}`);
        let done = false;
        b = settle(as(second[0], second[1], app)).finally(() => { done = true; });
        for (let i = 0; !(await waiting()); i++) {
          if (done) assert.fail(`第二個沒有等第一個：${(await b).error?.message ?? "直接成功了"}`);
          assert.ok(i < 300, "等不到第二個卡在鎖上");
          await sleep(10);
        }
      } finally {
        release();
      }
      return { first: await a, second: await b };
    }

    /** 每個都先開好自己的交易，全部到齊才一起動手。 */
    async function together<T>(jobs: [Who, Step<T>][]): Promise<Outcome<T>[]> {
      assert.ok(jobs.length <= POOL);
      let arrived = 0, go!: () => void;
      const ready = new Promise<void>((r) => { go = r; });
      return Promise.all(jobs.map(([who, step]) => settle(as(who, async (q) => {
        if (++arrived === jobs.length) go();
        await ready;
        return step(q);
      }, app))));
    }
    /** 另一個登入帳號，和正式環境一樣：NOINHERIT，只屬於 group。url 給要自己連線的程式用。 */
    const login = async (name: string, group: string) => {
      await ownerSql.unsafe(`create role ${name} login noinherit password '${secret(name)}'`);
      await ownerSql.unsafe(`grant ${group} to ${name}`);
      return { db: wire(connect(name, database, 4)), url: urlOf(name) };
    };
    /** 再開一個空的資料庫，擁有者是 iv_boss。回傳真正的名稱。 */
    const another = async (name: string) => { if (on.another) return on.another(); await root.unsafe(`create database ${name} owner iv_boss`); return name; };
    return { owner: wire(ownerSql), app, close, program, inTurn, together, login, root, database, link, secret, urlOf, another };
  } catch (e) {
    await close();
    throw e;
  }
}

/** 一家公司，帳上有 credits 場。面試官三位：iv、onJob、other（other 是別的職缺的負責人）。 */
export async function company(owner: Db, credits: number) {
  const sys = one(owner);
  const n = async (sql: string, params: unknown[]) => Number((await sys(sql, params))[0]!.n);
  const f = fixtures(sys), s = await shop(owner), tenant = s.tenant, t = { tenant_id: tenant };
  const standard = randomUUID(), skills = [1, 2, 3, 4].map(() => randomUUID() as string);
  await batch(owner, [
    rows("standards", [{ id: standard, ...t, job_id: s.job, version: 1 }]),
    rows("skills", skills.map((id, i) => ({ id, ...t, standard_id: standard, name: "能力", description: "說明", questions: ["題"], levels: ["1", "2", "3", "4", "5"], position: i + 1 }))),
    ["update iv.standards set status = 'final' where id = $1", [standard]]
  ]);
  const notice = await f.notice(tenant);
  const pay = (kind: "trial" | "purchase" | "refund", amount: number) => f.add("quota_ledger", { ...t, kind, amount });
  if (credits) await pay("trial", credits);
  return {
    ...s, name: (await sys("select name from iv.tenants where id = $1", [tenant]))[0]!.name as string, skills, pay, sys,
    /** 一位應徵者與一場排定的面試。 */
    planned: async (interviewers: Staff[] = [s.iv], consent = true) => {
      const candidate = randomUUID(), id = randomUUID(), agreed = { ...t, candidate_id: candidate, granted: true, notice_id: notice }, call = consent && (await f.asksCall());
      await batch(owner, [
        rows("candidates", [{ id: candidate, ...t, job_id: s.job, name: "林測試", email: "lin.test@example.com" }]),
        rows("invites", [{ ...t, candidate_id: candidate, notice_id: notice, token_hash: sha(randomUUID()) }]),
        ...(consent ? [rows("consents", [{ ...agreed, item: "transcript" }])] : []), ...(call ? [rows("consents", [{ ...agreed, item: "call", wording: 1 }])] : []),
        ...(interviewers.length ? [rows("assignments", interviewers.map((p) => ({ ...t, candidate_id: candidate, account_id: p.me })))] : []),
        rows("interviews", [{ id, ...t, candidate_id: candidate, standard_id: standard, mode: "room" }])
      ]);
      return { id, candidate };
    },
    /** 另外加一位成員，不屬於任何職缺。 */
    person: async (more: { is_admin?: boolean; can_hire?: boolean; active?: boolean } = {}): Promise<Staff> => {
      const email = `p-${randomUUID()}@example.com`, me = (await f.add("accounts", { email })).id as string;
      await f.add("memberships", { ...t, account_id: me, email, name: "成員", ...more });
      return { me, tenant };
    },
    suspend: () => sys("update iv.tenants set status = 'suspended' where id = $1", [tenant]),
    // 以下直接看資料表，不經過被測的程式
    sum: () => n("select coalesce(sum(amount), 0) as n from iv.quota_ledger where tenant_id = $1", [tenant]),
    /** 扣過的場次，每扣一次一筆 */
    used: async () => (await sys("select interview_id, amount from iv.quota_ledger where tenant_id = $1 and kind = 'use' order by at, id", [tenant])).map((r) => { assert.equal(r.amount, -1); return r.interview_id as string; }),
    lines: async (interview: string) => (await sys("select client_id, text from iv.lines where interview_id = $1 order by created_at, start_ms, id", [interview])) as { client_id: string; text: string }[],
    row: async (interview: string) => (await sys("select status, mode, started_at, ended_at from iv.interviews where id = $1", [interview]))[0]! as { status: string; mode: string; started_at: Date | null; ended_at: Date | null }
  };
}
export type Company = Awaited<ReturnType<typeof company>>;
