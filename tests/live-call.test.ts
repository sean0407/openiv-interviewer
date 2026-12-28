// 線上會議從開始到下載（CONTRACT.md「線上會議」）：真的 app/api/desk 路由、真的逐字稿頁、評分與下載；聲音與說話的人由 desktop/live/tests/call.rs 檢查。
// 資料庫要多准一種情形（面對面和線上會議之間換），提案在 tests/proposed-call.sql；放進 db/ 之後（NNNN_call.sql）這裡就用那一份。
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { as, localDb, type Db } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { mine, page } from "../core/live.ts";
import { endInterview, startInterview } from "../core/quota.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit, csv, script } from "./closing-kit.ts";
import { company, openPostgres, type Company, type Step } from "./quota-kit.ts";
import { LIMIT, TALK } from "./scores-kit.ts";

process.env.AUTH_SECRET = "k".repeat(32);
const added = readdirSync("db").find((f) => f.endsWith("_call.sql"));
const UP = added ? `db/${added}` : "tests/proposed-call.sql", DOWN = added ? `db/rollback/${added}` : "tests/proposed-call-rollback.sql";
/** 一次一句；函式內容裡的分號不算 */
async function run(db: Db, path: string) {
  const [head, body, tail] = readFileSync(path, "utf8").replace(/^--.*$/gm, "").split("$$"), before = head!.split(";"), create = before.pop()!, [end, ...rest] = tail!.split(";");
  await db.tx(async (q) => { for (const s of [...before, `${create}$$${body}$$${end}`, ...rest]) if (s.trim()) await q(s); });
}
// 線上會議另外的同意也是提案時一起套用；它的規則在 tests/call-consent.test.ts
const asked = readdirSync("db").some((f) => f.endsWith("_call_consent.sql"));
const addConsent = async (db: Db) => { if (!asked) await db.tx((q) => script(q, "tests/proposed-call-consent.sql")); };
process.env.OPENSAID_CALL = "on";
let on: Db;
before(async () => {
  on = await localDb();
  (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(on);
  if (!added) await run(on, UP);
  await addConsent(on);
});
after(() => on?.end());

const k = closingKit(() => on);
type Who = { me: string; tenant: string };
async function device(who: Who) {
  const token = randomBytes(32).toString("base64url");
  await k.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
const load = (path: string) => import(path) as Promise<any>;
/** 桌面 App 的一次呼叫 */
async function desk(token: string, id: string, method: string, path: string, body?: unknown, line?: string) {
  const at = line ? "/lines/[line]" : path, { [method]: go } = await load(`../app/api/desk/interviews/[id]${at}/route.ts`);
  const r: Response = await go(new Request(`https://opensaid.example.com/api/desk/interviews/${id}${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id, ...(line && { line }) }) });
  return { status: r.status, ...(await r.json()) } as { status: number; error?: { code: string }; started_at?: string; saved?: string[] };
}
const start = (token: string, id: string, mode: string) => desk(token, id, "POST", "/start", { mode });
const mode = async (id: string) => (await k.sys("select mode from iv.interviews where id = $1", [id]))[0]!.mode;
async function planned(consent = true) {
  const c = await k.company();
  await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 5 });
  const r = await k.interview(c, { status: "planned", consent: consent ? ["transcript", "ai_score", "call"] : [] });
  return { ...r, token: await device(c.iv) };
}
const said = (speaker: string, text: string, i: number) => ({ client_id: randomUUID(), speaker, text, start_ms: i * 1000, end_ms: i * 1000 + 1500 });

test("線上會議：說話的人從送出、存檔、重開、逐字稿、評分到兩種下載都沒有變", LIMIT, async () => {
  const r = await planned();
  const began = await start(r.token, r.id, "call");
  assert.equal(began.status, 200);
  // 每一句都和下一句重疊半秒（兩個人同時說話），順序不能亂
  const lines = TALK.map(([speaker, text], i) => said(speaker, text, i));
  for (const part of [lines.slice(3), lines.slice(0, 5)]) assert.equal((await desk(r.token, r.id, "POST", "/lines", { lines: part })).status, 200, "晚到、重送都收");
  // 手動改一句再改回來
  for (const speaker of ["unknown", "candidate"]) assert.equal((await desk(r.token, r.id, "PATCH", `/lines/${lines[1]!.client_id}`, { speaker }, lines[1]!.client_id)).status, 200);
  const want = lines.map((l) => [l.speaker, l.text]);
  // 重開 App：開始再送一次，時間不變
  assert.equal((await start(r.token, r.id, "call")).started_at, began.started_at);
  const seen = await as(r.iv, (q) => page(q, r.id), on) as unknown as { mode: string };
  assert.equal(seen.mode, "call");
  assert.equal((await as(r.iv, (q) => mine(q), on)).find((i) => i.id === r.id)!.mode, "call", "名單也說得出是線上會議");
  assert.deepEqual((await k.sys("select speaker, text from iv.lines where interview_id = $1 order by start_ms", [r.id])).map((l) => [l.speaker, l.text]), want);
  assert.equal((await desk(r.token, r.id, "POST", "/end")).status, 200);
  // 評分頁與 AI：只有應徵者說的能當依據
  assert.deepEqual((await k.sheet(r, r.iv)).lines.map((l) => [l.speaker, l.text]), want);
  await k.submit(r, r.iv);
  const b = k.bot(), ai = await k.ask(r, r.iv, b);
  assert.equal(b.calls.length, 1);
  assert.deepEqual(ai.map((x) => x.score), [4, 5, 3, 4]);
  const wrong = await planned();
  await start(wrong.token, wrong.id, "call");
  await desk(wrong.token, wrong.id, "POST", "/lines", { lines: TALK.map(([, text], i) => said("interviewer", text, i)) });
  await desk(wrong.token, wrong.id, "POST", "/end");
  await k.submit(wrong, wrong.iv);
  await assert.rejects(k.ask(wrong, wrong.iv), "標成面試官的話不能當應徵者的依據");
  // 下載
  const copy = (await k.save(r.lead, r, "copy")).body, name: Record<string, string> = { candidate: "你", interviewer: "面試官", unknown: "不確定" };
  for (const [i, [speaker, text]] of TALK.entries()) assert.ok(copy.includes(`[0:0${i}] ${name[speaker]}：${text}`), text);
  assert.match(copy, /線上會議/);
  const rows = csv((await k.save(r.lead, r, "company")).body).filter((x) => x[0] === "逐字稿"), who: Record<string, string> = { ...name, candidate: "應徵者" };
  assert.deepEqual(rows.map((x) => [x[4], x[6]]), TALK.map(([speaker, text]) => [who[speaker], text]));
  assert.ok(rows.every((x) => /線上會議/.test(x[2]!)), "下載檔要看得出是線上會議；畫面上選的是哪個字，檔案就寫哪個字");
});

test("沒有同意就不能開始線上會議；撤回之後不能換方式、不能再存", LIMIT, async () => {
  const no = await planned(false);
  assert.equal((await start(no.token, no.id, "call")).error?.code, "no_consent");
  const r = await planned();
  assert.equal((await start(r.token, r.id, "room")).status, 200);
  await k.withdraw(r, "transcript");
  assert.equal((await start(r.token, r.id, "call")).error?.code, "no_consent");
  assert.equal(await mode(r.id), "room");
  assert.equal((await desk(r.token, r.id, "POST", "/lines", { lines: [said("candidate", "撤回後的話", 1)] })).error?.code, "no_consent");
});

test("開始之後可以在面對面和線上會議之間換，只算一場；舊版 App 一律送 room 也接得上", LIMIT, async () => {
  const r = await planned(), other = await device(r.peer);
  const first = await start(r.token, r.id, "call");
  await desk(r.token, r.id, "POST", "/lines", { lines: [said("candidate", "線上說的", 1)] });
  for (const next of ["room", "room", "call", "room"]) {
    const again = await start(r.token, r.id, next);
    assert.deepEqual([again.status, again.started_at, await mode(r.id)], [200, first.started_at, next], "開始時間不變，字的時間才接得上");
  }
  // 別台正在收，換方式也搶不走；換不成就連方式都不能變
  assert.equal((await start(other, r.id, "call")).error?.code, "other_device");
  assert.equal(await mode(r.id), "room");
  await desk(r.token, r.id, "POST", "/lines", { lines: [said("unknown", "面對面說的", 2)] });
  await desk(r.token, r.id, "POST", "/end");
  assert.deepEqual((await k.sys("select amount from iv.quota_ledger where tenant_id = $1 and kind = 'use'", [r.tenant])).map((x) => x.amount), [-1]);
  for (const next of ["call", "room"]) assert.equal((await start(r.token, r.id, next)).error?.code, "interview_ended");
  assert.equal(await mode(r.id), "room");
});

test("手動和收音之間還是不能換；亂填的方式不行；結案後不能換", LIMIT, async () => {
  const by = (r: Who & { id: string; iv: Who }, m: unknown) => as(r.iv, (q) => startInterview(q, r.id, m), on).then(() => "好", codeOf);
  const hand = await planned() as any;
  assert.equal(await by(hand, "manual"), "好");
  for (const m of ["call", "room"]) assert.equal(await by(hand, m), "already_started");
  const r = await planned() as any;
  assert.equal(await by(r, "call"), "好");
  assert.equal(await by(r, "manual"), "already_started", "不能先收音再改成不扣場");
  for (const m of ["phone", "", null, "CALL"]) assert.equal(await by(r, m), "bad_mode");
  await k.close(r);
  assert.equal(await by(r, "room"), "candidate_closed");
  assert.equal(await mode(r.id), "call");
});

describe("真的 Postgres", () => {
  let pg: Awaited<ReturnType<typeof openPostgres>>, c: Company;
  before(async () => { pg = await openPostgres(); if (!added) await run(pg.owner, UP); await addConsent(pg.owner); c = await company(pg.owner, 9); });
  after(() => pg?.close());
  const go = (id: string, m: string): Step => (q) => q("select iv.start_interview($1, $2)", [id, m]);

  test("換方式和結束同時發生：後到的看得到先到的結果", async () => {
    const { id } = await c.planned([c.iv]);
    await pg.inTurn([c.iv, go(id, "room")], [c.iv, go(id, "call")]);
    assert.equal((await c.row(id)).mode, "call");
    const r = await pg.inTurn([c.iv, (q) => endInterview(q, id)], [c.iv, go(id, "room")]);
    assert.equal(codeOf(r.second.error), "interview_ended");
    assert.equal((await c.row(id)).mode, "call");
  });

  test("回復之後開始了就不能換，換過的資料還在；再套用一次也行；權限沒有變多", async () => {
    // 照順序回復：另外的同意比較晚套用，要先回復
    const later = readdirSync("db").find((f) => f.endsWith("_call_consent.sql"));
    await pg.owner.tx((q) => script(q, later ? `db/rollback/${later}` : "tests/proposed-call-consent-rollback.sql"));
    const { id } = await c.planned([c.iv]), start = (m: string) => as(c.iv, go(id, m), pg.app).then(() => "好", codeOf);
    const acl = async () => (await c.sys("select proowner::regrole::text as o, coalesce(proacl::text, '') as a, prosecdef as s from pg_proc where proname = 'start_interview'"));
    const was = await acl();
    assert.deepEqual([await start("room"), await start("call")], ["好", "好"]);
    await run(pg.owner, DOWN);
    assert.deepEqual([await start("room"), await start("call")], ["already_started", "好"]);
    assert.deepEqual(await acl(), was);
    await run(pg.owner, UP);
    assert.deepEqual([await start("room"), (await acl()).length], ["好", 1]);
    assert.deepEqual(await acl(), was);
  });
});
