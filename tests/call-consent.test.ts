// 線上會議要另外同意（CONTRACT.md「線上會議」的「同意」）：應徵者頁的動作、真的 app/api/desk 路由、匯出、公司隔離與同時發生。
// App 收到之後怎麼停、怎麼刪由 desktop/live/tests/call.rs 檢查；畫面在 tests/pages/call-consent.ts 與 tests/pages/live-call.ts。
// 資料庫的提案在 tests/proposed-call-consent.sql；放進 db/ 之後（NNNN_call_consent.sql）這裡就用那一份。
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { after, before, beforeEach, describe, test } from "node:test";
import { as, localDb, type Db, type Query } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit, csv, script } from "./closing-kit.ts";
import { company, openPostgres, type Company, type Step } from "./quota-kit.ts";
import { LIMIT } from "./scores-kit.ts";

const STUBS: Record<string, string> = {
  "next/headers": "export const cookies = async () => ({ get: () => undefined }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
const added = readdirSync("db").find((f) => f.endsWith("_call_consent.sql"));
const UP = added ? `db/${added}` : "tests/proposed-call-consent.sql", DOWN = added ? `db/rollback/${added}` : "tests/proposed-call-consent-rollback.sql";
const load = (path: string) => import(path) as Promise<any>;
const nobody = { me: null, tenant: null };

let on: Db;
before(async () => {
  on = await localDb();
  (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(on);
  if (!added) await on.tx((q) => script(q, UP));
});
after(() => on?.end());
beforeEach(() => { process.env.OPENSAID_CALL = "on"; });

const k = closingKit(() => on);
type Who = { me: string; tenant: string };
type Item = "transcript" | "ai_score" | "keep" | "call";
async function device(who: Who) {
  const token = randomBytes(32).toString("base64url");
  await k.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
/** 一場排好的面試、面試官的 App 與應徵者手上的連結 */
async function planned(consent: Item[] = ["transcript", "call"]) {
  const c = await k.company();
  await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 5 });
  const r = await k.interview(c, { status: "planned", consent });
  return { ...r, app: await device(c.iv), link: (await k.f.link(c.tenant, r.candidate, c.notice)).token };
}
type Made = Awaited<ReturnType<typeof planned>>;
/** 桌面 App 的一次呼叫，回代碼或 200 */
async function desk(r: Made, method: string, path = "", body?: unknown, line?: string) {
  const at = line ? "/lines/[line]" : path, { [method]: go } = await load(`../app/api/desk/interviews/[id]${at}/route.ts`);
  const res: Response = await go(new Request(`https://opensaid.example.com/api/desk/interviews/${r.id}${path}`, { method, headers: { authorization: `Bearer ${r.app}` }, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id: r.id, ...(line && { line }) }) });
  const json = await res.json();
  return { said: res.status === 200 ? "好" : `${res.status} ${json.error?.code}`, json };
}
const start = async (r: Made, mode: string) => (await desk(r, "POST", "/start", { mode })).said;
const line = (text: string, way?: string) => ({ client_id: randomUUID(), speaker: "candidate", text, start_ms: 0, end_ms: 900, ...(way && { way }) });
const save = async (r: Made, ...lines: object[]) => (await desk(r, "POST", "/lines", { lines })).said;
const relabel = async (r: Made, id: string, speaker = "unknown") => (await desk(r, "PATCH", `/lines/${id}`, { speaker }, id)).said;
const look = async (r: Made) => (await desk(r, "GET")).json as { transcript: boolean; call: unknown };
const mode = async (r: Made) => (await k.sys("select mode from iv.interviews where id = $1", [r.id]))[0]!.mode;
const texts = async (r: Made) => (await k.sys("select text, way from iv.lines where interview_id = $1 order by created_at, text", [r.id])).map((l) => [l.text, l.way]);
const withdraw = (r: Made, item: Item) => k.f.consent(r.tenant, r.candidate, r.notice, item, false);
const agree = (r: Made, item: Item) => k.f.consent(r.tenant, r.candidate, r.notice, item);

// 應徵者頁：看到的狀態與送出的表單
const visit = async (r: Made) => { const { visit } = await load("../core/candidates.ts"); return ((await as(nobody, (q) => visit(q, r.link), on)) as any).choices as Record<Item, { granted: boolean; id: string | null; current: boolean } | undefined>; };
/** 照畫面的樣子填好表單：picked 是勾起來的；old 是還沒有這一項的舊分頁 */
async function form(r: Made, picked: Item[], { old = false, wording = "1", seen = undefined as Awaited<ReturnType<typeof visit>> | undefined } = {}) {
  const at = seen ?? (await visit(r)), f = new FormData();
  f.set("token", r.link);
  for (const i of ["transcript", "ai_score", "keep", ...(old ? [] : ["call"])] as Item[]) { f.set(`seen_${i}`, at[i]?.id ?? ""); if (picked.includes(i)) f.set(i, "on"); }
  if (!old) f.set("wording", wording);
  return f;
}
const choose = async (f: FormData) => (await load("../app/c/[token]/actions.ts")).choose(f) as Promise<{ ok?: string; error?: string }>;
const history = async (r: Made) => (await k.sys("select granted, wording from iv.consents where candidate_id = $1 and item = 'call' order by seq", [r.candidate])).map((x) => [x.granted, x.wording]);

test("舊的逐字稿同意不沿用：不能開始、不能從面對面換過去、線上會議的句子不收；面對面照舊", LIMIT, async () => {
  const r = await planned(["transcript", "ai_score", "keep"]);
  assert.deepEqual([(await look(r)).transcript, (await look(r)).call], [true, false]);
  assert.equal(await start(r, "call"), "409 no_call_consent");
  assert.deepEqual((await k.sys("select status, started_at from iv.interviews where id = $1", [r.id]))[0], { status: "planned", started_at: null });
  assert.equal(await start(r, "room"), "好");
  assert.equal(await start(r, "call"), "409 no_call_consent");
  assert.equal(await mode(r), "room", "換不成就連方式都不能變");
  assert.equal(await save(r, line("線上會議的", "call")), "409 no_call_consent");
  assert.equal(await save(r, line("一起送的", "room"), line("線上會議的", "call")), "409 no_call_consent", "一批裡有一句不行就整批不收");
  assert.equal(await save(r, line("面對面的", "room"), line("舊版 App")), "好");
  assert.deepEqual(await texts(r), [["舊版 App", "room"], ["面對面的", "room"]]);
  // 反過來：只有線上會議這一項，沒有逐字稿，兩種都不行
  const only = await planned(["call"]);
  for (const m of ["call", "room"]) assert.equal(await start(only, m), "409 no_consent");
  assert.equal((await look(only)).call, false);
});

test("兩項都同意就能開始；單獨撤回後不能再開始、重送開始也不行、線上的句子不收，面對面照常", LIMIT, async () => {
  const r = await planned(), kept = line("撤回前存的", "call"), room = line("面對面存的", "room");
  assert.equal((await look(r)).call, true);
  assert.equal(await start(r, "call"), "好");
  assert.equal(await save(r, kept), "好");
  assert.equal(await start(r, "room"), "好");
  // 換了方式之後才補送先前線上的句子：有同意就收
  assert.equal(await save(r, room, line("補送線上的", "call")), "好");
  await start(r, "call");
  await withdraw(r, "call");
  assert.deepEqual([(await look(r)).transcript, (await look(r)).call], [true, false]);
  assert.equal(await start(r, "call"), "409 no_call_consent", "已經是線上會議的那一場，再按一次開始也要查");
  assert.equal(await save(r, line("撤回後", "call")), "409 no_call_consent");
  assert.equal(await save(r, line("舊版 App 沒說怎麼收")), "409 no_call_consent", "沒說就照這一場的方式");
  assert.equal(await save(r, kept), "好", "已經存過的重送照樣略過");
  assert.equal(await relabel(r, kept.client_id), "409 no_call_consent");
  assert.equal(await relabel(r, room.client_id), "好");
  assert.equal(await start(r, "room"), "好");
  assert.equal(await save(r, line("改用面對面", "room")), "好");
  assert.equal(await save(r, line("晚到的線上", "call")), "409 no_call_consent", "換成面對面也不能把線上的補進來");
  assert.deepEqual((await texts(r)).map((x) => x[0]).sort(), ["撤回前存的", "改用面對面", "面對面存的", "補送線上的"].sort());
  // 重新同意就又可以
  await agree(r, "call");
  assert.equal(await start(r, "call"), "好");
  // 逐字稿撤回，兩種都不行
  await withdraw(r, "transcript");
  assert.deepEqual([(await look(r)).transcript, (await look(r)).call], [false, false]);
  for (const m of ["call", "room"]) assert.equal(await start(r, m), "409 no_consent");
  assert.equal((await k.sys("select 1 from iv.quota_ledger where tenant_id = $1 and kind = 'use'", [r.tenant])).length, 1, "換來換去只算一場");
});

test("亂填怎麼收的不行；結案的人不算有同意", LIMIT, async () => {
  const r = await planned();
  await start(r, "call");
  for (const way of ["phone", "CALL", "manual"]) assert.notEqual(await save(r, line("一句", way)), "好", way);
  for (const way of [null, 1, {}]) assert.notEqual(await save(r, { ...line("一句"), way }), "好");
  await k.close(r);
  assert.equal((await look(r)).call, false);
  assert.equal(await start(r, "call"), "409 candidate_closed");
});

test("網站沒打開 OPENSAID_CALL：不能開始、查詢是 false、告知頁沒有這一項、不能預收；撤回照樣寫得進", LIMIT, async () => {
  const r = await planned(), seen = await visit(r);
  assert.ok(seen.call);
  for (const v of [undefined, "", "off", "true", "1", "ON", " on"]) {
    if (v === undefined) delete process.env.OPENSAID_CALL; else process.env.OPENSAID_CALL = v;
    assert.equal((await visit(r)).call, undefined, `${v} 不算打開`);
    assert.equal((await look(r)).call, false);
    assert.equal(await start(r, "call"), "409 no_call_consent");
    const { page } = await load("../core/live.ts");
    assert.equal(((await as(r.iv, (q) => page(q, r.id), on)) as any).call, false);
  }
  const none = await planned(["transcript"]);
  assert.ok((await choose(await form(none, ["transcript", "call"]))).error, "硬送這一項也不收");
  assert.deepEqual(await history(none), []);
  assert.ok((await choose(await form(r, ["transcript"], { seen }))).ok, "開放時同意過的人，關掉之後還是要能撤回");
  assert.deepEqual(await history(r), [[true, 1], [false, null]]);
  process.env.OPENSAID_CALL = "on";
  assert.equal(await start(none, "room"), "好");
});

test("告知頁：看到第幾版說明就記第幾版；版本不對、舊分頁、連點、重送都不會多出同意", LIMIT, async () => {
  const { CALL_NOTICE } = await load("../core/call.ts");
  assert.equal(CALL_NOTICE.text, "線上面試時，會把電腦播放的聲音和面試官的麥克風轉成文字；不錄影，也不存聲音檔。");
  assert.equal((await k.sys("select iv.call_wording() as v"))[0]!.v, CALL_NOTICE.version, "網站和資料庫說的要是同一版，改字時兩邊一起加");
  const r = await planned([]), first = await visit(r);
  assert.deepEqual(first.call, { granted: false, id: null, current: false }, "不能預先同意");
  // 舊網頁只有三項：送出不動這一項
  assert.ok((await choose(await form(r, ["transcript"], { old: true }))).ok);
  assert.deepEqual(await history(r), []);
  for (const wording of ["2", "0", "", "x"]) assert.ok((await choose(await form(r, ["transcript", "call"], { wording }))).error, `說明版本「${wording}」不是現在的`);
  assert.deepEqual(await history(r), []);
  const f = await form(r, ["transcript", "call"]);
  assert.ok((await choose(f)).ok);
  await choose(f);
  assert.deepEqual(await history(r), [[true, 1]], "連點、重送只有一筆");
  // 舊網頁再送一次，不能變成撤回
  assert.ok((await choose(await form(r, ["transcript"], { old: true }))).ok);
  assert.equal((await visit(r)).call!.granted, true);
  // 撤回之後，先前那張表單晚到又重送：不能變回同意
  assert.ok((await choose(await form(r, ["transcript"]))).ok);
  assert.ok((await choose(f)).error);
  assert.deepEqual(await history(r), [[true, 1], [false, null]]);
  assert.equal((await visit(r)).transcript!.granted, true, "只撤回這一項，逐字稿的同意還在");
});

test("資料庫自己也擋：沒有版本、版本不對、看到的不是最後一筆、走舊的函式都不收", LIMIT, async () => {
  const r = await planned(["transcript"]), code = (sql: string, params: unknown[]) => as(nobody, (q) => q(sql, params), on).then(() => "好", codeOf);
  const give = (seen: string | null, wording: number | null, granted = true) => code("select iv.invite_call_consent($1, $2, $3, $4)", [r.link, granted, seen, wording]);
  for (const wording of [null, 0, 2]) assert.equal(await give(null, wording), "changed");
  assert.equal(await give(randomUUID(), 1), "changed");
  assert.notEqual(await code("select iv.invite_consent($1, 'call', true, null)", [r.link]), "好", "舊的函式沒帶說明版本，不能拿來同意");
  assert.deepEqual(await history(r), []);
  assert.equal(await give(null, 1), "好");
  assert.equal(await give(null, 1), "changed");
  assert.equal(await give(null, null, false), "好", "撤回不比對");
  assert.equal(await code("select iv.invite_call_consent($1, true, null, 1)", ["x".repeat(32)]), "bad_invite");
  assert.equal((await as(nobody, (q) => q("select item from iv.invite_consents($1)", [r.link]), on)).length, 3, "舊網頁用的函式還是三項");
  // 欄位也擋：同意一定要有版本，別的項目不能有
  for (const [item, granted, wording] of [["call", true, null], ["call", false, 1], ["transcript", true, 1]] as const)
    await assert.rejects(k.f.add("consents", { tenant_id: r.tenant, candidate_id: r.candidate, item, granted, notice_id: r.notice, wording }));
});

test("說明改版、公司換了新的告知：之前的同意不算數，要重新選", LIMIT, async () => {
  const r = await planned(), bump = (v: number) => k.sys(`create or replace function iv.call_wording() returns integer language sql immutable set search_path = pg_catalog, pg_temp as $$ select ${v} $$`);
  assert.equal(await start(r, "call"), "好");
  await bump(2);
  try {
    assert.equal((await look(r)).call, false);
    assert.equal(await start(r, "call"), "409 no_call_consent");
    assert.deepEqual([(await visit(r)).call!.granted, (await visit(r)).call!.current, (await visit(r)).transcript!.current], [true, false, true], "只有這一項要重選");
    const { losing } = await load("../core/candidates.ts");
    assert.ok(!((await as(r.lead, (q) => losing(q, r.candidate), on)) as string[]).includes("call"));
  } finally { await bump(1); }
  assert.equal((await look(r)).call, true);
  const next = await k.f.notice(r.tenant), { losing } = await load("../core/candidates.ts");
  assert.ok(((await as(r.lead, (q) => losing(q, r.candidate), on)) as string[]).includes("call"), "產生新連結之前要先告訴負責人這一項也會失效");
  await k.f.link(r.tenant, r.candidate, next);
  assert.equal((await look(r)).call, false);
});

test("負責人看得到、可以代為登記撤回，不能代為同意；面試官不行；稽核看得到是同意還是撤回、第幾版，沒有個資", LIMIT, async () => {
  const r = await planned(), { candidate, withdrawFor } = await load("../core/candidates.ts");
  const c = (await as(r.lead, (q) => candidate(q, r.candidate), on)) as any;
  assert.deepEqual([c.consents.call.granted, c.consents.call.current], [true, true]);
  for (const who of [r.iv, r.other, r.admin]) await assert.rejects(as(who, (q) => withdrawFor(q, r.candidate, "call"), on));
  assert.equal((await look(r)).call, true);
  await as(r.lead, (q) => withdrawFor(q, r.candidate, "call"), on);
  assert.equal((await look(r)).call, false);
  const rows = await as(r.admin, (q) => q("select actor, detail, target from iv.audit where action = 'consents.call' order by at"), on);
  assert.deepEqual(rows.map((x) => [x.actor, x.detail]), [[null, { granted: true, wording: 1 }], [r.lead.me, { granted: false, wording: null }]]);
  assert.doesNotMatch(JSON.stringify(rows), /林測試|example\.com/);
});

test("兩種匯出都列出這一項：什麼時候、第幾版告知、第幾版說明，撤回也在", LIMIT, async () => {
  const r = await planned(["transcript", "ai_score", "call"]);
  await withdraw(r, "call");
  const copy = (await k.save(r.lead, r as any, "copy")).body;
  assert.match(copy, /線上面試轉成文字：同意（第 1 版告知、第 1 版線上面試說明）/);
  assert.match(copy, /線上面試轉成文字：.*(?:撤回|不同意)/);
  const rows = csv((await k.save(r.lead, r as any, "company")).body).filter((x) => x[0] === "同意" && x[3] === "線上面試轉成文字");
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.join(), /第 1 版線上面試說明/);
});

test("別家公司：看不到、改不了、也不受影響", LIMIT, async () => {
  const a = await planned(), b = await planned(), { withdrawFor, candidate } = await load("../core/candidates.ts");
  for (const who of [b.lead, b.admin, b.iv]) {
    await assert.rejects(as(who, (q) => withdrawFor(q, a.candidate, "call"), on));
    await assert.rejects(as(who, (q) => candidate(q, a.candidate), on));
    assert.equal((await as(who, (q) => q("select 1 from iv.consents where candidate_id = $1", [a.candidate]), on)).length, 0);
  }
  assert.equal((await as(b.admin, (q) => q("select 1 from iv.audit where action = 'consents.call' and tenant_id = $1", [a.tenant]), on)).length, 0);
  // 用 b 的連結、帶 a 看到的那一筆：動不到 a，也不算數
  const f = await form(b, ["transcript"], { seen: await visit(a) });
  await choose(f);
  assert.deepEqual([await history(a), await history(b)], [[[true, 1]], [[true, 1], [false, null]]]);
  assert.equal(await start({ ...a, app: b.app }, "call"), "404 not_found");
  assert.equal(await save({ ...a, app: b.app }, line("別家的", "call")), "404 not_found");
  assert.deepEqual([(await look(a)).call, (await look(b)).call], [true, false]);
  for (const sql of ["update iv.consents set granted = true", "insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id, wording) select tenant_id, candidate_id, 'call', true, notice_id, 1 from iv.consents", "update iv.lines set way = 'room'"])
    await assert.rejects(as(a.lead, (q) => q(sql), on), `網站的身分不能直接 ${sql}`);
});

describe("真的 Postgres：同時發生", () => {
  let pg: Awaited<ReturnType<typeof openPostgres>>, c: Company;
  before(async () => { pg = await openPostgres(); if (!added) await pg.owner.tx((q) => script(q, UP)); c = await company(pg.owner, 30); });
  after(() => pg?.close());
  const go = (id: string, m = "call"): Step => (q) => q("select iv.start_interview($1, $2)", [id, m]);
  const say = (id: string, way = "call"): Step => (q) => q("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms, way) values ($1, $2, $3, 'candidate', '一句', 0, 1, $4)", [c.tenant, id, randomUUID(), way]);
  const off = (candidate: string): Step => (q) => q("select iv.withdraw_for($1, 'call')", [candidate]);
  const link = async (candidate: string) => {
    const token = randomBytes(24).toString("base64url");
    await c.sys("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash) select tenant_id, candidate_id, notice_id, $2 from iv.invites where candidate_id = $1 limit 1", [candidate, sha(token)]);
    return token;
  };
  const last = async (candidate: string) => (await c.sys("select id, granted from iv.consents where candidate_id = $1 and item = 'call' order by seq desc limit 1", [candidate]))[0]!;

  test("撤回和開始、換方式、寫句子：撤回先成立就一定不行；另一個先成立就算數，之後的不行", LIMIT, async () => {
    const cases: [string, (id: string) => Step, (id: string) => Promise<unknown>][] = [
      ["第一次開始", (id) => go(id), async () => {}],
      ["從面對面換過去", (id) => go(id), (id) => as(c.iv, go(id, "room"), pg.app)],
      ["寫句子", (id) => say(id), (id) => as(c.iv, go(id), pg.app)]
    ];
    for (const [name, step, ready] of cases) {
      const x = await c.planned([c.iv]);
      await ready(x.id);
      const r = await pg.inTurn([c.lead, off(x.candidate)], [c.iv, step(x.id)]);
      assert.equal(codeOf(r.second.error), "no_call_consent", `${name}：撤回先`);
      const y = await c.planned([c.iv]);
      await ready(y.id);
      const s = await pg.inTurn([c.iv, step(y.id)], [c.lead, off(y.candidate)]);
      assert.deepEqual([s.first.error, s.second.error], [undefined, undefined], `${name}：先開始`);
      await assert.rejects(as(c.iv, say(y.id), pg.app), (e) => ["no_call_consent"].includes(codeOf(e)), "撤回一成立，下一句就不收");
      await as(c.iv, go(y.id, "room"), pg.app);
      await as(c.iv, say(y.id, "room"), pg.app);
    }
  });

  test("兩個分頁同時同意只成立一筆；同意和撤回同時，看過舊狀態的同意不能蓋掉撤回", LIMIT, async () => {
    const x = await c.planned([c.iv]), token = await link(x.candidate), seen = (await last(x.candidate)).id;
    await as(c.lead, off(x.candidate), pg.app);
    const now = (await last(x.candidate)).id;
    const yes = (at: string): [typeof nobody, Step] => [nobody, (q) => q("select iv.invite_call_consent($1, true, $2, 1)", [token, at])];
    assert.equal(await as(...yes(seen), pg.app).then(() => "好", codeOf), "changed");
    const r = await pg.inTurn(yes(now), yes(now));
    assert.deepEqual([r.first.error, codeOf(r.second.error)], [undefined, "changed"]);
    const at = (await last(x.candidate)).id, s = await pg.inTurn([c.lead, off(x.candidate)], yes(at));
    assert.equal(codeOf(s.second.error), "changed");
    assert.equal((await last(x.candidate)).granted, false);
  });

  test("同時按很多次開始：都成功、時間一樣、只算一場", LIMIT, async () => {
    const x = await c.planned([c.iv]), all = await pg.together(Array.from({ length: 4 }, () => [c.iv, go(x.id)] as [Who, Step]));
    assert.deepEqual(all.map((r) => r.error), all.map(() => undefined));
    await as(c.iv, say(x.id), pg.app);
    assert.equal((await c.used()).filter((i) => i === x.id).length, 1);
  });

  test("回復：不再收這一項、紀錄與句子都還在；再套用接得上；權限沒有變多；套用兩次也行", LIMIT, async () => {
    const x = await c.planned([c.iv]), y = await c.planned([c.iv]);
    await as(c.iv, go(x.id), pg.app);
    await as(c.iv, say(x.id), pg.app);
    await as(c.lead, off(y.candidate), pg.app);
    const names = ["consented", "call_wording", "invite_call", "invite_call_consent", "note_call", "withdraw_for", "start_interview", "check_line", "set_speaker"];
    const acl = (q: Query) => q("select proname, proowner::regrole::text as o, coalesce(proacl::text, '') as a, prosecdef as s from pg_proc where pronamespace = 'iv'::regnamespace and proname = any($1) order by proname", [names]);
    const was = await pg.owner.tx(acl), rows = async () => (await c.sys("select count(*)::int as n from iv.consents where item = 'call'"))[0]!.n, n = await rows();
    assert.equal(was.length, names.length);
    for (const f of was) assert.doesNotMatch(f.a, /[{,]=X/, `${f.proname} 不能給所有人執行`);
    await pg.owner.tx((q) => script(q, DOWN));
    assert.equal(await rows(), n);
    await assert.rejects(as(c.lead, off(y.candidate), pg.app), "回復之後沒有這一項");
    await as(c.iv, go(y.id, "room"), pg.app);
    for (let i = 0; i < 2; i++) await pg.owner.tx((q) => script(q, UP));
    assert.deepEqual(await pg.owner.tx(acl), was);
    await as(c.iv, say(x.id), pg.app);
    assert.equal(await as(c.iv, go(y.id), pg.app).then(() => "好", codeOf), "no_call_consent", "之前的撤回還算數");
  });
});
