// 關掉 OPENSAID_CALL 等於撤回：已經開始的線上會議，新的句子與更正都不收；重送存過的、面對面的照常。補 tests/call-consent.test.ts 沒有的。
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, before, test } from "node:test";
import { as, localDb, type Db } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit, script } from "./closing-kit.ts";
import { LIMIT } from "./scores-kit.ts";

const STUBS: Record<string, string> = {
  "next/headers": "export const cookies = async () => ({ get: () => undefined }); export const headers = async () => new Headers();",
  "next/navigation": "export const redirect = (to) => { throw new Error('redirect ' + to); }; export const notFound = () => { throw new Error('not found'); };",
  "next/cache": "export const revalidatePath = () => {};"
};
registerHooks({ resolve: (name, context, next) => (STUBS[name] ? { url: `data:text/javascript,${encodeURIComponent(STUBS[name])}`, shortCircuit: true } : next(name, context)) });
process.env.AUTH_SECRET = "k".repeat(32);
let on: Db;
before(async () => { on = await localDb(); (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(on); });
after(() => on?.end());
const k = closingKit(() => on);

test("收到一半關掉開關：線上會議的句子、沒說怎麼收的、更正都不收，也不扣場；存過的重送與面對面照常", LIMIT, async () => {
  const c = await k.company(), token = randomBytes(32).toString("base64url");
  await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 5 });
  await k.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [c.iv.tenant, c.iv.me, sha(token)]);
  const meet = () => k.interview(c, { status: "planned", consent: ["transcript", "call"] });
  const call = async (id: string, method: string, path: string, body: object, line?: string) => {
    const { [method]: go } = await import(`../app/api/desk/interviews/[id]${line ? "/lines/[line]" : path}/route.ts`);
    const res: Response = await go(new Request(`https://opensaid.example.com/api/desk/interviews/${id}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), { params: Promise.resolve({ id, line }) });
    return res.status === 200 ? "好" : (await res.json()).error.code;
  };
  const line = (text: string, way?: string) => ({ client_id: randomUUID(), speaker: "candidate", text, start_ms: 0, end_ms: 900, ...(way && { way }) });
  const start = (id: string, mode: string) => call(id, "POST", "/start", { mode }), save = (id: string, ...lines: object[]) => call(id, "POST", "/lines", { lines });
  const fix = (id: string, l: { client_id: string }) => call(id, "PATCH", `/lines/${l.client_id}`, { speaker: "unknown" }, l.client_id);
  const texts = async (id: string) => (await k.sys("select text, speaker from iv.lines where interview_id = $1 order by created_at", [id])).map((l) => [l.text, l.speaker]);
  const used = async () => (await k.sys("select interview_id from iv.quota_ledger where tenant_id = $1 and kind = 'use'", [c.tenant])).map((x) => x.interview_id);

  process.env.OPENSAID_CALL = "on";
  const a = (await meet()).id, b = (await meet()).id, kept = line("關掉前存的", "call"), room = line("面對面", "room");
  assert.deepEqual([await start(a, "call"), await save(a, kept), await start(b, "call")], ["好", "好", "好"]);
  delete process.env.OPENSAID_CALL;
  for (const late of [[line("晚到的", "call")], [line("沒說怎麼收的")], [line("一起送的", "room"), line("晚到的", "call")], [kept, line("晚到的", "call")]]) assert.equal(await save(a, ...late), "no_call_consent");
  assert.deepEqual([await save(a, kept), await fix(a, kept), await save(b, line("第一句", "call"))], ["好", "no_call_consent", "no_call_consent"]);
  assert.deepEqual([await start(a, "call"), await start(a, "room"), await save(a, room), await fix(a, room)], ["no_call_consent", "好", "好", "好"]);
  assert.equal(await save(a, line("換了方式才補送", "call")), "no_call_consent");
  assert.deepEqual(await texts(a), [["關掉前存的", "candidate"], ["面對面", "unknown"]]);
  assert.deepEqual([await texts(b), await used()], [[], [a]], "整批取消，沒有存進去就不扣場");
});

test("開放時同意過的人，關掉開關之後看得到這一項、撤得回；不能新同意；沒同意過的人看不到", LIMIT, async () => {
  const { visit } = await import("../core/candidates.ts"), { choose } = await import("../app/c/[token]/actions.ts");
  const c = await k.company(), nobody = { me: null, tenant: null };
  const someone = async (consent: ("transcript" | "call")[]) => { const r = await k.interview(c, { status: "planned", consent }); return { ...r, link: (await k.f.link(c.tenant, r.candidate, c.notice)).token }; };
  type One = Awaited<ReturnType<typeof someone>>;
  const seen = async (r: One) => (await as(nobody, (q) => visit(q, r.link), on))!.choices;
  const history = async (r: One) => (await k.sys("select granted from iv.consents where candidate_id = $1 and item = 'call' order by seq", [r.candidate])).map((x) => x.granted);
  const send = async (r: One, picked: string[]) => {
    const now = await seen(r), f = new FormData();
    f.set("token", r.link); f.set("wording", "1"); f.set("seen_call", (now.call ?? now.revocable)?.id ?? "");
    for (const i of ["transcript", "ai_score", "keep"] as const) f.set(`seen_${i}`, now[i].id ?? "");
    for (const i of picked) f.set(i, "on");
    return choose(f);
  };
  const yes = await someone(["transcript", "call"]), no = await someone(["transcript"]);
  process.env.OPENSAID_CALL = "on";
  assert.deepEqual([(await seen(yes)).call?.granted, (await seen(yes)).revocable], [true, undefined]);
  delete process.env.OPENSAID_CALL;
  assert.deepEqual([(await seen(yes)).call, (await seen(yes)).revocable?.granted, (await seen(no)).revocable], [undefined, true, undefined]);
  // 沒動這一項、只改別的：存得進，也不多一筆
  assert.ok((await send(yes, ["transcript", "keep", "call"])).ok);
  assert.deepEqual([await history(yes), (await seen(yes)).keep.granted], [[true], true]);
  const r = await send(yes, ["transcript", "keep"]);
  assert.ok(r.ok);
  assert.equal(r.data?.revocable, undefined, "撤回後就沒有這一項");
  assert.deepEqual([await history(yes), (await seen(yes)).transcript.granted], [[true, false], true]);
  for (const x of [yes, no]) assert.ok((await send(x, ["transcript", "call"])).error, "關著不能新同意");
  assert.deepEqual([await history(yes), await history(no)], [[true, false], []]);
});

test("會查同意的角色都能查現在是第幾版說明：結案排程、收費、維運的流程不會因此出錯", LIMIT, async () => {
  const who = await k.sys(`select r.rolname, has_function_privilege(r.oid, 'iv.consented(uuid, text)', 'execute') as asks, has_function_privilege(r.oid, 'iv.call_wording()', 'execute') as knows from pg_roles r where r.rolname like 'iv\\_%' order by 1`);
  assert.deepEqual(who.map((r) => r.rolname), ["iv_app", "iv_job", "iv_ops", "iv_owner", "iv_pay"], "多了角色就要想一下它會不會查同意");
  assert.deepEqual(who.filter((r) => r.asks !== r.knows), []);
  // 真的走一次：結案排程用 iv_job，中間會查留用同意
  const c = await k.company(), r = await k.interview(c, { status: "ended", consent: ["transcript", "call"] });
  await k.close(r);
  await on.tx(async (q) => { await q("set local role iv_job"); await q("select * from iv.closing_run(10)"); });
  // 每一個查同意的函式不是用擁有者執行，就只有網站能叫
  const funcs = await k.sys(`select p.proname, p.prosecdef as own, array(select r.rolname::text from pg_roles r where r.rolname in ('iv_job', 'iv_ops', 'iv_pay') and has_function_privilege(r.oid, p.oid, 'execute')) as others
    from pg_proc p where p.pronamespace = 'iv'::regnamespace and p.prosrc like '%iv.consented(%'`);
  assert.ok(funcs.length > 4);
  assert.deepEqual(funcs.filter((f) => !f.own && (f.others as string[]).length), []);
});

test("只回復資料庫、網頁是舊版：沒有線上會議同意的句子還是不收、不能改；0014 接著也回復得了，再套用接得上", LIMIT, async () => {
  const db = await localDb(), my = closingKit(() => db);
  try {
    const c = await my.company(), sql = (path: string) => db.tx((q) => script(q, `db/${path}`));
    await my.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 5 });
    const r = await my.interview(c, { status: "planned", consent: ["transcript", "call"] }), said = randomUUID(), room = randomUUID();
    const run = (text: string, params: unknown[]) => as(c.iv, (q) => q(text, params), db).then(() => "好", codeOf);
    const start = (mode: string) => run("select iv.start_interview($1, $2)", [r.id, mode]);
    // 舊網頁不寫 way
    const old = (id: string) => run("insert into iv.lines (tenant_id, interview_id, client_id, speaker, text, start_ms, end_ms) values ($1, $2, $3, 'candidate', '一句', 0, 1)", [c.tenant, r.id, id]);
    const fix = (id: string) => run("select iv.set_speaker($1, $2, 'unknown')", [r.id, id]);
    assert.deepEqual([await start("room"), await old(room), await start("call"), await old(said)], ["好", "好", "好", "好"]);
    await my.f.consent(r.tenant, r.candidate, r.notice, "call", false);
    await sql("rollback/0016_call_consent.sql");
    const guarded = async (when: string) => assert.deepEqual([await old(randomUUID()), await fix(said), await fix(room)], ["no_call_consent", "no_call_consent", "好"], when);
    await guarded("回復 0016 之後");
    await sql("rollback/0014_call.sql");
    await guarded("再回復 0014 之後");
    assert.equal(await start("room"), "already_started");
    await sql("0014_call.sql");
    for (let i = 0; i < 2; i++) await sql("0016_call_consent.sql");
    await guarded("再套用之後");
    assert.deepEqual([await start("call"), await start("room"), await old(randomUUID())], ["no_call_consent", "好", "好"]);
  } finally { await db.end(); }
});
