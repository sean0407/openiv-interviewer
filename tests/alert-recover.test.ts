// 錯誤通知：資料庫壞掉又恢復、兩台同時寫、不確定有沒有提交。次數與訂單編號不能少、不能重複加，也不能多寄信。
// 約定見 CONTRACT.md「錯誤通知」。真的 Postgres，兩台各用自己的一條連線；寄送是替身，不寄信、不連外。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as alert from "../core/alert.ts";
import { as, type Db, type Query } from "../core/db.ts";
import { failing, firm, HOUR, openOps, paid, type World } from "./ops-kit.ts";

const MIN = 60_000, T0 = Date.parse("2027-03-03T04:05:00Z"), limit = { timeout: 60_000 };
let w: World, mine: Db, other: Db;
const said: string[] = [], real = console.error;
before(async () => {
  w = await openOps(); w.need();
  [mine, other] = [(await w.program()).db, (await w.program()).db];
  console.error = (...a: unknown[]) => { said.push(a.join(" ")); };
}, limit);
after(async () => { console.error = real; await w?.close(); });
afterEach(async () => { await alert.idle(); alert.use(null); });

const rows = () => w.sys("select code, count, orders, first_at, last_at, sent_at from iv.alerts order by code");
const counts = async () => Object.fromEntries((await rows()).map((r) => [r.code, r.count]));
/** 這一台。on 可以中途換；時鐘可以往後撥。 */
async function start(more: Partial<alert.Alerts> = {}) {
  await w.sys("delete from iv.alerts");
  const sender = alert.fakeSender(), s = { on: mine, at: T0, sender, mails: sender.mails };
  alert.use({ to: "ops@example.com", sender, on: { end: async () => {}, tx: (run) => s.on.tx(run) }, now: () => s.at, wait: 5000, ...more });
  return s;
}
const down = failing({ end: async () => {}, tx: (run) => mine.tx(run) }, /./);
const locked = async () => { for (let i = 0; !(await w.sys("select 1 from pg_locks where not granted")).length; i++) { assert.ok(i < 500, "沒有人卡在鎖上"); await sleep(5); } };
const lock = (q: Query, code: string) => q("select 1 from iv.alerts where code = $1 for update", [code]);
/** 資料庫裡先有這幾種，照這個順序放。 */
const seed = async (...codes: string[]) => { for (const c of codes) await w.sys("insert into iv.alerts (code, count, first_at, last_at) values ($1, 0, $2, $2)", [c, new Date(T0)]); };
/** 另一台占著 first，等這一台卡住之後再要 then。 */
async function rival(first: string, then: string) {
  let ready!: () => void;
  const has = new Promise<void>((r) => { ready = r; });
  const done = w.owner.tx(async (q) => {
    await lock(q, first); ready(); await locked(); await lock(q, then);
  }).then(() => null, (e: { code?: string }) => e.code ?? "error");
  await Promise.race([has, done]);
  return done;
}

test("故障時寄過一封，恢復後不到一小時：之後累計的次數與訂單編號全部寫進資料庫，而且不會馬上再寄一封", limit, async () => {
  const f = await firm(w), one = await paid(w, f), two = await paid(w, f), s = await start();
  s.on = down;
  for (const no of [one.no, two.no, two.no, two.no, two.no]) await alert.tell("pay_error", no);
  await alert.tell("ai_failed");
  assert.equal(s.mails.length, 2, "故障時兩種錯誤各寄一封");
  s.on = mine;
  s.at += 10 * MIN;
  await alert.flush();
  assert.equal(s.mails.length, 2, "剛寄過又寄");
  assert.deepEqual(await counts(), { ai_failed: 0, db_down: 5, pay_error: 4 });
  assert.deepEqual((await rows()).find((r) => r.code === "pay_error")!.orders, [two.no]);
  // 故障時寄過的時間，別台也看得到
  assert.deepEqual((await rows()).map((r) => (r.sent_at as Date | null)?.getTime()), [T0, T0, T0]);
  await alert.tell("ai_failed");
  assert.equal(s.mails.length, 2, "故障時寄過的，恢復後又發生也要滿一小時");
  s.at = T0 + HOUR;
  await alert.flush();
  assert.equal(s.mails.length, 3);
  assert.match(s.mails[2]!.text, /pay_error）\n次數：4\n/);
  assert.ok(s.mails[2]!.text.includes(two.no));
});
test("兩台寫的順序相反：這一台照代碼的順序，不會互相卡死", limit, async () => {
  const s = await start({ sender: null });
  await seed("mail_failed", "ai_failed", "db_down");
  s.on = down;
  await alert.tell("db_error"); // 故障時的第一筆自己一批，後面的才會合成一批
  await alert.tell("mail_failed"); // 先發生的是排在後面的代碼
  await alert.tell("ai_failed");
  s.on = mine;
  const lost = rival("ai_failed", "mail_failed");
  await sleep(50);
  await alert.flush();
  assert.equal(await lost, null, "互相卡死，另一台被取消了");
  assert.deepEqual(await counts(), { ai_failed: 1, db_down: 3, db_error: 1, mail_failed: 1 });
});
test("標記已寄也照代碼的順序", limit, async () => {
  let lost: Promise<string | null> | undefined;
  await start({ sender: { send: async () => { lost = rival("ai_failed", "mail_failed"); await sleep(50); } } });
  await seed("mail_failed", "ai_failed");
  await w.sys("update iv.alerts set count = 1");
  await alert.flush();
  assert.equal(await lost, null, "互相卡死，另一台被取消了");
  assert.deepEqual(await counts(), { ai_failed: 0, mail_failed: 0 });
});
test("真的被資料庫取消（死鎖）：再試就好，不說成連不上資料庫，次數不少", limit, async () => {
  const s = await start({ sender: null });
  await seed("ai_failed", "mail_failed", "db_down");
  s.on = down;
  await alert.tell("db_error");
  await alert.tell("ai_failed");
  await alert.tell("mail_failed");
  const codes: unknown[] = [];
  s.on = { end: async () => {}, tx: (run) => mine.tx(run).catch((e) => { codes.push(e.code); throw e; }) };
  // 這一台先開始等，所以先發現、被取消的是這一台
  const lost = rival("mail_failed", "ai_failed");
  await sleep(50);
  await alert.flush();
  assert.equal(await lost, null);
  assert.deepEqual(codes, ["40P01"], "沒有測到死鎖");
  assert.deepEqual(await counts(), { ai_failed: 1, db_down: 3, db_error: 1, mail_failed: 1 });
});
test("一直死鎖或序列化失敗：留著下次再寫，不算 db_down，也不從記憶體寄", limit, async () => {
  for (const code of ["40P01", "40001"]) {
    const s = await start();
    s.on = { end: async () => {}, tx: async () => { throw Object.assign(new Error("x"), { code }); } };
    await alert.tell("ai_failed");
    assert.equal(s.mails.length, 0);
    s.on = mine;
    await alert.flush();
    assert.deepEqual([s.mails.length, await counts()], [1, { ai_failed: 0 }]);
  }
});
test("次數很多：一次加上去，不會逾時", limit, async () => {
  const s = await start({ sender: null, wait: 2000 }), at = new Date(T0), memory = (globalThis as unknown as { ivAlertMemory: Map<string, object> }).ivAlertMemory;
  memory.set("db_error", { code: "db_error", count: 1_000_000, first_at: at, last_at: at, orders: [], sent: -Infinity, tried: -Infinity, told: -Infinity });
  const from = Date.now();
  await alert.flush();
  assert.ok(Date.now() - from < 1000, "太久");
  assert.deepEqual(await counts(), { db_error: 1_000_000 });
  assert.equal(s.mails.length, 0);
});
test("其實提交了、但收不到結果：重試幾次都只加一次；這段時間新發生的也一個不少", limit, async () => {
  const f = await firm(w), o = await paid(w, f), s = await start({ sender: null });
  s.on = failing({ end: async () => {}, tx: (run) => mine.tx(run) }, /./, true); // 提交之後才斷線
  await alert.tell("pay_error", o.no);
  for (let i = 0; i < 3; i++) await alert.flush();
  await alert.tell("ai_failed");
  assert.deepEqual(await counts(), { pay_error: 1 }, "重試時又加了一次");
  s.on = mine;
  await alert.flush();
  await alert.flush();
  assert.deepEqual(await counts(), { ai_failed: 1, db_down: 2, pay_error: 1 });
});
test("補寫比較舊的：最後一次取較晚的，第一次取較早的；上一輪寄完的不影響這一輪", limit, async () => {
  const s = await start({ sender: null }), time = async () => (await rows()).filter((r) => r.code === "ai_failed").map((r) => [r.first_at.getTime() - T0, r.last_at.getTime() - T0])[0];
  s.on = down;
  await alert.tell("ai_failed");
  // 另一台比較晚發生、比較早寫進去
  const at = new Date(T0 + 30 * MIN).toISOString();
  await as({ me: null, tenant: null }, (q) => q("select iv.alert_add($1, $2, $3)", [randomUUID(), JSON.stringify([{ code: "ai_failed", count: 1, first_at: at, last_at: at, orders: [] }]), at]), other);
  s.on = mine;
  s.at += 40 * MIN;
  await alert.flush();
  assert.deepEqual(await time(), [0, 30 * MIN]);
  await w.sys("update iv.alerts set count = 0");
  await alert.tell("ai_failed");
  assert.deepEqual(await time(), [40 * MIN, 40 * MIN]);
});
