// 同一場同時只能一台電腦收音（CONTRACT.md「桌面 App：面對面面試」的「伺服器」）。資料庫在 db/0010_recorder.sql。
// 第一項只看資料庫，其餘走真的 app/api/desk。收音中的查詢帶 ?listening=1，只有它可以續佔。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { as, localDb, type Db } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { sha } from "./candidates-kit.ts";
import { company, line, type Company } from "./quota-kit.ts";

process.env.AUTH_SECRET = "k".repeat(32);
const SQL = "db/0010_recorder.sql", BACK = "db/rollback/0010_recorder.sql";
/** 提案還沒放進 db/ 時用 tests/ 裡的；編號由放的人決定 */
const added = readdirSync("db").find((f) => f.endsWith("_renew.sql"));
const RENEW = added ? `db/${added}` : "tests/proposed-renew.sql", UNDO = added ? `db/rollback/${added}` : "tests/proposed-renew-rollback.sql";
/** 函式內容裡的分號不算 */
const split = (sql: string) => sql.replace(/^--.*$/gm, "").split(/;\s*$/m).reduce<string[]>((all, s) => { const last = all.at(-1); if (last !== undefined && (last.split("$$").length - 1) % 2) all[all.length - 1] = `${last};\n${s}`; else all.push(s); return all; }, []).filter((s) => s.trim());
const run = (sql: string) => on.tx(async (q) => { for (const s of split(sql)) await q(s); });
let on: Db, c: Company;
before(async () => {
  on = await localDb();
  (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(on);
  c = await company(on, 50);
  if (!added && existsSync(RENEW)) await run(readFileSync(RENEW, "utf8"));
});
after(() => on?.end());
async function device(who: { me: string; tenant: string }) {
  const token = randomBytes(32).toString("base64url");
  await c.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
  return token;
}
const load = (path: string) => import(path) as Promise<any>;
/** 這一場的 /api/desk：path 可以帶 ?listening=1 */
const calls = (id: string) => async (method: string, path: string, token: string, body?: unknown) => {
  const [at, query = ""] = path.split("?");
  const r: Response = await (await load(`../app/api/desk/interviews/[id]${at}/route.ts`))[method](new Request(`https://opensaid.example.com/api/desk/interviews/${id}${at}${query && `?${query}`}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id }) });
  const json = await r.json();
  return `${r.status} ${json.error?.code ?? ""}`.trim();
};
const later = (id: string, seconds: number) => c.sys("update iv.recorders set seen_at = seen_at - make_interval(secs => $2) where interview_id = $1", [id, seconds]);
const revoke = (token: string) => c.sys("update iv.devices set revoked_at = now() where token_hash = $1", [sha(token)]);

test("資料庫：先開始的佔住，2 分鐘沒消息或登出就換得了別台；網站直接碰不到那張表；回復得乾淨", async () => {
  const hold = (id: string, token: string, start: boolean, who = c.iv) => as(who, (q) => q("select iv.hold_interview($1, $2, $3)", [id, token, start]), on).then(() => "好", codeOf);
  const { id } = await c.planned([c.iv]), a = await device(c.iv), b = await device(c.iv);
  assert.equal(await hold(id, b, false), "好", "沒有人在收：看一下不會佔住");
  assert.deepEqual([await hold(id, a, true), await hold(id, a, true), await hold(id, a, false)], ["好", "好", "好"]);
  assert.deepEqual([await hold(id, b, true), await hold(id, b, false)].map((x) => x === "好"), [false, false]);
  // 一直有消息就一直佔著
  for (let i = 0; i < 3; i++) { await later(id, 100); assert.equal(await hold(id, a, false), "好"); }
  assert.notEqual(await hold(id, b, true), "好");
  await later(id, 121);
  assert.equal(await hold(id, a, false), "好");
  assert.equal(await hold(id, b, true), "好", "過了 2 分鐘，回來看一下不能又佔住");
  assert.notEqual(await hold(id, a, false), "好");
  await revoke(b);
  assert.equal(await hold(id, a, true), "好", "那一台登出了，馬上換得了");
  // 操作紀錄：開始、換一台各一筆，寫得出是哪一場；延長的不記
  assert.deepEqual((await c.sys("select action from iv.audit where action like 'recorders.%' and target = $1 order by at, id", [id])).map((r) => r.action), ["recorders.insert", "recorders.update", "recorders.update"]);
  // 別人的憑證、沒被指派的人
  assert.equal(await hold(id, await device(c.lead), true), "signed_out");
  assert.equal(await hold(id, a, true, c.onJob), "not_found");
  for (const sql of ["select * from iv.recorders", "delete from iv.recorders", "update iv.recorders set seen_at = now()"]) await assert.rejects(as(c.iv, (q) => q(sql), on), /permission denied/, sql);
  // 回復真的能用，之後還能再裝一次
  await run(readFileSync(BACK, "utf8"));
  assert.deepEqual((await c.sys("select to_regclass('iv.recorders') as t, to_regprocedure('iv.hold_interview(uuid, text, boolean)') as f"))[0], { t: null, f: null });
  await run(readFileSync(SQL, "utf8"));
});

test("第二台電腦：開始與查詢都是 409 other_device；已經說的句子照樣收", async () => {
  const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv), b = await device(c.iv), other = await device(c.lead), room = { mode: "room" };
  assert.equal(await call("GET", "", b), "200", "還沒有人收音，誰都能看");
  assert.equal(await call("POST", "/start", a, room), "200");
  for (const t of [b, other]) assert.deepEqual([await call("POST", "/start", t, room), await call("GET", "", t)], ["409 other_device", "409 other_device"]);
  assert.deepEqual([await call("POST", "/start", a, room), await call("GET", "", a)], ["200", "200"], "重送不能擋到自己");
  // 每 5 秒的查詢會延長
  await later(id, 100);
  await call("GET", "", a);
  await later(id, 100);
  assert.equal(await call("POST", "/start", b, room), "409 other_device");
  await later(id, 121);
  assert.equal(await call("POST", "/start", b, room), "200");
  // 第一台回來：不能再收，但說過的一定存得進去，也能結束
  assert.equal(await call("GET", "", a), "409 other_device");
  assert.equal(await call("POST", "/lines", a, { lines: [line("被換掉之前說的")] }), "200");
  assert.equal(await call("POST", "/end", a), "200");
});

const ON = "?listening=1", room = { mode: "room" }, TAKEN = "409 other_device", OVER = "409 taken_over";
const holder = async (id: string) => (await c.sys("select d.token_hash, r.seen_at > clock_timestamp() - interval '5 seconds' as fresh from iv.recorders r join iv.devices d on d.id = r.device_id where r.interview_id = $1", [id]))[0];

test("斷線超過 2 分鐘又連回來、還在收音：沒有別台佔就由這台續佔，別台不能直接開始", async () => {
  const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv), b = await device(c.lead);
  assert.equal(await call("POST", "/start", a, room), "200");
  for (const away of [121, 3600]) {
    await later(id, away);
    assert.equal(await call("GET", ON, a), "200");
    assert.deepEqual(await holder(id), { token_hash: sha(a), fresh: true });
    assert.deepEqual([await call("POST", "/start", b, room), await call("GET", ON, b)], [TAKEN, TAKEN], `離開 ${away} 秒後，兩台同時在收`);
  }
});

test("斷線時被別台佔走：這台是 other_device，搶不回來；說過的照樣存。那台停了也不會自己接著收，人再按開始才可以", async () => {
  const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv), b = await device(c.lead);
  await call("POST", "/start", a, room);
  await later(id, 121);
  assert.equal(await call("POST", "/start", b, room), "200");
  for (let i = 0; i < 2; i++) assert.equal(await call("GET", ON, a), TAKEN);
  assert.equal((await holder(id))!.token_hash, sha(b));
  assert.equal(await call("POST", "/lines", a, { lines: [line("斷線時說的")] }), "200");
  // 接手的那台過期、登出：都不給，也沒有偷偷改掉
  await later(id, 121);
  for (let i = 0; i < 2; i++) assert.equal(await call("GET", ON, a), OVER, "默默又佔住，兩邊的字會混在一起");
  await revoke(b);
  assert.equal(await call("GET", ON, a), OVER);
  assert.deepEqual(await holder(id), { token_hash: sha(b), fresh: false });
  assert.equal(await call("POST", "/lines", a, { lines: [line("還沒補送的")] }), "200");
  // 開始前先看一下不能擋；按了就是這台
  assert.deepEqual([await call("GET", "", a), await call("POST", "/start", a, room), await call("GET", ON, a)], ["200", "200", "200"]);
  assert.deepEqual(await holder(id), { token_hash: sha(a), fresh: true });
});

test("收音中憑證到期、同一個人重新登入：是同一台，接著收；作廢的、別人的不算", async () => {
  const expire = (t: string) => c.sys("update iv.devices set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where token_hash = $1", [sha(t)]);
  for (const [name, who, end, want] of [["到期", c.iv, expire, "200"], ["作廢", c.iv, revoke, OVER], ["別人的到期", c.lead, expire, OVER]] as const) {
    const { id } = await c.planned([c.iv, c.lead]), call = calls(id), old = await device(who), now = await device(c.iv);
    await call("POST", "/start", old, room);
    await end(old);
    assert.equal(await call("GET", "", now), "200");
    assert.equal((await holder(id))!.token_hash, sha(old), "沒說在收音的查詢也換了");
    assert.equal(await call("GET", ON, now), want, name);
    assert.equal((await holder(id))!.token_hash, sha(want === "200" ? now : old), name);
  }
});

test("進行中但沒有人佔過：說在收音也只是看，不會佔", async () => {
  const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv);
  await call("POST", "/start", a, room);
  await c.sys("delete from iv.recorders where interview_id = $1", [id]);
  assert.equal(await call("GET", ON, a), "200");
  assert.equal(await holder(id), undefined);
});

test("提案的資料庫函式：只給網站用，要有指派與有效的憑證；回復得乾淨", async () => {
  const renew = (id: string, token: string, who = c.iv) => as(who, (q) => q("select iv.renew_interview($1, $2)", [id, token]), on).then(() => "好", codeOf);
  const { id } = await c.planned([c.iv]), a = await device(c.iv);
  assert.equal(await renew(id, a), "好");
  assert.equal(await renew(id, await device(c.lead)), "signed_out");
  assert.equal(await renew(id, a, c.onJob), "not_found");
  assert.deepEqual((await c.sys("select has_function_privilege('iv_app', 'iv.renew_interview(uuid, text)', 'execute') as app, exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where p.oid = 'iv.renew_interview(uuid, text)'::regprocedure and x.grantee = 0) as everyone"))[0], { app: true, everyone: false });
  await run(readFileSync(UNDO, "utf8"));
  assert.equal((await c.sys("select to_regprocedure('iv.renew_interview(uuid, text)') as f"))[0]!.f, null);
  await run(readFileSync(RENEW, "utf8"));
});

test("沒說在收音的查詢不會佔、過期了也不會續；還沒開始、結束、撤回的也不佔", async () => {
  const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv), b = await device(c.lead);
  assert.equal(await call("GET", ON, a), "200");
  assert.equal(await holder(id), undefined, "還沒開始就佔住了");
  await call("POST", "/start", a, room);
  await later(id, 121);
  for (const q of ["", "?listening=0", "?listening=", "?listening=true", "?other=1"]) {
    assert.equal(await call("GET", q, a), "200");
    assert.equal((await holder(id))!.fresh, false, `「${q}」續佔了`);
    assert.equal(await call("GET", q, b), "200");
    assert.equal((await holder(id))!.token_hash, sha(a), `「${q}」佔走了`);
  }
  assert.equal(await call("POST", "/start", b, room), "200", "沒在收的那台擋到別台");
  await call("POST", "/end", b);
  await later(id, 121);
  assert.equal(await call("GET", ON, a), "200", "結束了，App 要看得到狀態才會停");
  assert.equal((await holder(id))!.token_hash, sha(b), "結束的一場還佔得到");
  // 撤回了：App 要看得到才會停，但不能再佔
  const s = await c.planned([c.iv, c.lead]), again = calls(s.id);
  await again("POST", "/start", b, room);
  await as(c.lead, (q) => q("select iv.withdraw_for($1, 'transcript')", [s.candidate]), on);
  await later(s.id, 121);
  assert.equal(await again("GET", ON, a), "200");
  assert.equal((await holder(s.id))!.token_hash, sha(b), "撤回了還佔得到");
});

test("同時來：斷線的那台連回來，另一台剛好按開始，只有一台收得到", async () => {
  for (let i = 0; i < 6; i++) {
    const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv), b = await device(c.lead);
    await call("POST", "/start", a, room);
    await later(id, 121);
    const back = () => call("GET", ON, a), start = () => call("POST", "/start", b, room);
    const got = i % 2 ? await Promise.all([back(), start()]) : (await Promise.all([start(), back()])).reverse();
    assert.deepEqual([...got].sort(), ["200", TAKEN], "兩台都以為是自己在收");
    assert.deepEqual(await holder(id), { token_hash: sha(got[0] === "200" ? a : b), fresh: true });
  }
});

test("兩台都說在收、又都過期了：最後佔的那台續，另一台不給", async () => {
  for (let i = 0; i < 4; i++) {
    const { id } = await c.planned([c.iv, c.lead]), call = calls(id), a = await device(c.iv), b = await device(c.lead);
    await call("POST", "/start", a, room);
    await later(id, 121);
    const mine = () => call("GET", ON, a), theirs = () => call("GET", ON, b);
    const [x, y] = i % 2 ? await Promise.all([mine(), theirs()]) : (await Promise.all([theirs(), mine()])).reverse();
    assert.equal(x, "200");
    assert.ok(y === TAKEN || y === OVER, y);
    assert.deepEqual(await holder(id), { token_hash: sha(a), fresh: true });
  }
});
