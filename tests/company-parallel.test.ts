// 收音、結案、刪除和付款、退款同時發生。真的 Postgres、多條連線、真的 core/pay.ts 與桌面 App 用的 core/live.ts；綠界是替身。
// 單一條線的同時發生在 tests/pay-refund.test.ts、tests/closing-parallel.test.ts、tests/live-one-device.test.ts。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before } from "node:test";
import { deleteCandidate } from "../core/closing.ts";
import { as, type Query } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { hold as occupy, look } from "../core/live.ts";
import { endInterview, saveLines, startInterview } from "../core/quota.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit } from "./closing-kit.ts";
import { checks, hold, no, openPay, overlap, type Pg, type World } from "./pay-kit.ts";
import { line, settle } from "./quota-kit.ts";

let pg: Pg;
before(async () => { pg = await openPay(); });
after(() => pg?.close());
const check = checks(() => pg), k = closingKit(() => pg.owner, () => pg.app);

type Room = { id: string; candidate: string; auth: string };
/** 面試官的電腦開始收音：和 app/api/desk/…/start 一樣，開始與佔住在同一個交易。 */
async function listening(w: World): Promise<Room> {
  const token = randomBytes(32).toString("base64url"), auth = `Bearer ${token}`;
  await w.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [w.c.tenant, w.c.iv.me, sha(token)]);
  const { id, candidate } = await w.c.planned();
  await as(w.c.iv, async (q) => { await startInterview(q, id, "room"); await occupy(q, id, auth, true); }, pg.app);
  return { id, candidate, auth };
}
const speak = (w: World, r: Room, on = pg.app) => as(w.c.iv, (q) => saveLines(q, w.c.iv, r.id, [line()]), on);
const shut = (w: World, r: Room) => k.shut(w.c.lead, [r], [r.id]);
const nameOf = async (w: World, r: Room) => (await w.sys("select name from iv.candidates where id = $1", [r.candidate]))[0]!.name as string;

check("正在收音、還沒存第一句就結案：場次放回來，整筆退得了；晚到的字不收，餘額不會變負", async (w) => {
  const o = await w.paid(), r = await listening(w);
  no(await w.refund(o.id), "refund_used");
  await shut(w, r);
  assert.equal((await w.refund(o.id)).ok, true);
  assert.equal(codeOf((await settle(speak(w, r))).error), "candidate_closed");
  assert.deepEqual(await w.c.used(), []);
  await w.books(0, [[o, "refunded"]]);
});

check("第一句正在存、剛扣場還沒提交，管理員按退款：退款要等，然後說用過了；只扣一場", async (w) => {
  const o = await w.paid(), r = await listening(w), held = hold(pg.app, "none", w.c.tenant, /insert into iv\.lines/);
  const [a, b] = await overlap(pg, held, speak(w, r, held.db), () => w.refund(o.id));
  assert.equal(a.error, undefined);
  assert.deepEqual(b.value, { ok: false, code: "refund_used" });
  assert.deepEqual(await w.c.used(), [r.id]);
  await w.books(19, [[o, "paid"]]);
});

check("退款剛收回場次、還沒提交，第一句才到：先開始的那一場有自己的額度，照存、照扣，餘額不會變負", async (w) => {
  // 贈送 1 場給正在收音的這一場用，所以買的那筆還能退
  const o = await w.paid(), r = await listening(w), held = hold(w.d.on, "refund", w.c.tenant);
  const [a, b] = await overlap(pg, held, w.refund(o.id, w.c.admin, { on: held.db }), () => speak(w, r));
  assert.equal(a.value?.ok, true);
  assert.equal(b.error, undefined);
  assert.deepEqual(await w.c.used(), [r.id]);
  await w.books(0, [[o, "refunded"]]);
}, { credits: 1 });

check("負責人正在刪除、還沒提交，App 剛好來查：說沒有這一場，不說系統忙", async (w) => {
  const r = await listening(w), name = await nameOf(w, r), held = hold(pg.app, "none", w.c.tenant, /iv\.delete_candidate/);
  await shut(w, r);
  await w.sys("delete from iv.recorders where interview_id = $1", [r.id]);
  const drop = as(w.c.lead, (q) => deleteCandidate(q, r.candidate, name), held.db);
  const [a, b] = await overlap(pg, held, drop, () => as(w.c.iv, (q) => occupy(q, r.id, r.auth, true), pg.app));
  assert.equal(a.error, undefined);
  assert.equal(codeOf(b.error), "not_found");
}, { credits: 1 });

check("收音中的查詢（listening=1）剛看到還在進行，負責人就結案、正在刪除：等刪完要說沒有這一場，不能說還在進行，也不能說系統忙", async (w) => {
  const r = await listening(w), name = await nameOf(w, r), held = hold(pg.app, "none", w.c.tenant, /iv\.delete_candidate/);
  // 查詢讀完狀態、要延長佔位之前停一下，讓結案與刪除剛好擠進來
  let at!: () => void, go!: () => void;
  const there = new Promise<void>((f) => { at = f; }), gate = new Promise<void>((f) => { go = f; });
  const kept = globalThis as unknown as { ivDb?: unknown }, was = kept.ivDb;
  kept.ivDb = Promise.resolve({ end: async () => {}, tx: (run: (q: Query) => unknown) => pg.app.tx((q) => run(async (sql, params) => { if (/renew_interview/.test(sql)) { at(); await gate; } return q(sql, params); }) as Promise<unknown>) });
  try {
    const { GET } = await import("../app/api/desk/interviews/[id]/route.ts");
    const seen = GET(new Request(`https://opensaid.example.com/api/desk/interviews/${r.id}?listening=1`, { headers: { authorization: r.auth } }), { params: Promise.resolve({ id: r.id }) });
    const early = await Promise.race([there, seen]);
    if (early) assert.fail(`沒有走到延長佔位：${early.status} ${await early.text()}`);
    await shut(w, r);
    const [a, b] = await overlap(pg, held, as(w.c.lead, (q) => deleteCandidate(q, r.candidate, name), held.db), () => { go(); return seen; });
    assert.equal(a.error, undefined);
    assert.deepEqual([b.value!.status, (await b.value!.json()).error?.code], [404, "not_found"]);
  } finally { go(); kept.ivDb = was; }
}, { credits: 1 });

check("收音、送字、結束、結案、刪除、退款全部擠在一起：沒有互相卡死，帳對得起來，刪掉的沒有留下佔用", async (w) => {
  const o = await w.paid();
  for (let round = 0; round < 12; round++) {
    const r = await listening(w), name = await nameOf(w, r), iv = w.c.iv;
    const see = () => as(iv, async (q) => { if ((await look(q, r.id)).status === "live") await occupy(q, r.id, r.auth, true); }, pg.app);
    const all = await Promise.all([see(), speak(w, r), see(), speak(w, r), as(iv, (q) => endInterview(q, r.id), pg.app), shut(w, r), w.refund(o.id), shut(w, r).then(() => k.drop(w.c.lead, r, name)), see()].map((p) => settle<unknown>(p as Promise<unknown>)));
    for (const { error } of all) if (error) assert.ok(["not_found", "forbidden", "candidate_closed", "not_live", "no_consent"].includes(codeOf(error)), `${codeOf(error)}：${error.message}`);
    assert.deepEqual(await w.sys("select 1 from iv.recorders where interview_id = $1", [r.id]), [], "刪掉了還有佔用");
    assert.ok((await w.c.used()).filter((x) => x === r.id).length <= 1);
  }
  const used = (await w.c.used()).length, { status } = await w.show(o.id);
  assert.equal(await w.c.sum(), (status === "paid" ? 50 : 30) - used);
}, { credits: 30 });

check("刪除應徵者後：扣過的場次、訂單、發票都不變，還是不能退；這幾張表與操作紀錄沒有個資", async (w) => {
  const o = await w.paid(), r = await listening(w), said = `逐字稿祕密${randomBytes(4).toString("hex")}`;
  await as(w.c.iv, (q) => saveLines(q, w.c.iv, r.id, [line(said)]), pg.app);
  const [{ name, email }] = (await w.sys("select name, email from iv.candidates where id = $1", [r.candidate])) as [{ name: string; email: string }];
  const books = async () => JSON.stringify([await w.sys("select * from iv.quota_ledger where tenant_id = $1 order by at, id", [w.c.tenant]), await w.sys("select * from iv.pay_orders where tenant_id = $1", [w.c.tenant]), await w.sys("select * from iv.pay_invoices where tenant_id = $1", [w.c.tenant])]);
  await shut(w, r);
  const was = await books();
  await k.drop(w.c.lead, r, name);
  assert.equal(await books(), was);
  no(await w.refund(o.id), "refund_used");
  await w.books(19, [[o, "paid"]]);
  for (const table of ["quota_ledger", "pay_orders", "pay_invoices", "closings", "recorders", "audit"]) {
    const all = (await w.sys(`select t::text as x from iv.${table} t where tenant_id = $1`, [w.c.tenant])).map((x) => x.x).join("\n");
    for (const x of [name, email, said]) assert.ok(!all.includes(x), `${table} 留下了個資`);
  }
});
