// 每天刪除的排程怎麼叫資料庫：每一批的時間上限、總時間、紀錄。一家一家怎麼刪在 tests/leave.test.ts，真的逾時在 tests/leave-parallel.test.ts。約定見 CONTRACT.md「公司停止使用」。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { jobDb, localDb, type Db, type Query } from "../core/db.ts";
import { sweep } from "../core/leave.ts";

const root = join(import.meta.dirname, "..");
type Batch = { deleted?: number; waiting?: number; failed?: number; more?: boolean; codes?: string[]; takes?: number };
/** 照順序回這幾批，最後一批一直重複。每一批把時鐘往前撥 takes 秒。 */
function acted(...batches: Batch[]) {
  let at = 0, n = 0;
  const on: Db = {
    tx: (run) => run((async (sql: string) => {
      if (!/iv\.leave_run/.test(sql)) return [];
      const { takes = 0, ...b } = batches[Math.min(n++, batches.length - 1)]!;
      at += takes * 1000;
      return [{ deleted: 0, waiting: 0, failed: 0, more: false, codes: [], ...b }];
    }) as Query),
    end: async () => {}
  };
  return { on, clock: () => at, runs: () => n, seconds: () => at / 1000 };
}
function listen(t: TestContext) {
  const said: string[] = [];
  for (const kind of ["error", "warn", "info", "log"] as const) t.mock.method(console, kind, (...a: unknown[]) => { said.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); });
  return said;
}

let real: Db;
const kept = globalThis as unknown as { ivDb?: Promise<Db>; ivJob?: Promise<Db> };
before(async () => { real = await localDb(); kept.ivDb = Promise.resolve(real); kept.ivJob = undefined; });
after(() => real?.end());

test("每一批在自己的交易裡最多 25 秒：叫 iv.leave_run 之前就設好，不會留到下一個交易", async (t) => {
  listen(t);
  const job = await jobDb(), seen: string[] = [];
  const limit = async (q: Query) => (await q("select current_setting('statement_timeout') as v"))[0]!.v as string;
  const on: Db = { end: job.end, tx: (run) => job.tx((q) => run(async (sql, params) => { if (/iv\.leave_run/.test(sql)) seen.push(await limit(q)); return q(sql, params); })) };
  await sweep(on, null);
  assert.deepEqual(seen, ["25s"]);
  assert.equal(await real.tx(limit), "0");
});

test("做不完就在 150 秒左右停，留給下一次；最後一批用滿上限、再加寄通知的 15 秒，也還在路由的 maxDuration 以內", async (t) => {
  listen(t);
  const x = acted({ deleted: 1, more: true, takes: 25 });
  assert.deepEqual(await sweep(x.on, null, x.clock), { deleted: 6, waiting: 0, failed: 0, done: false });
  assert.equal(x.seconds(), 150);
  const y = acted({ more: true, takes: 24.9 });
  assert.equal((await sweep(y.on, null, y.clock)).done, false);
  const most = Number(/export const maxDuration = (\d+)/.exec(readFileSync(join(root, "app/leave/sweep/route.ts"), "utf8"))?.[1]);
  assert.ok(y.seconds() >= 150 && y.seconds() + 15 < most, `${y.seconds()} 秒，上限 ${most}`);
  const z = acted({ more: true, takes: 20 }, { deleted: 1, takes: 20 });
  assert.deepEqual(await sweep(z.on, null, z.clock), { deleted: 1, waiting: 0, failed: 0, done: true }, "時間夠就做完");
});

test("每一批都很快、批數很多：只看時間，不會做到第 50 批就停", async (t) => {
  listen(t);
  const x = acted(...Array.from({ length: 200 }, () => ({ more: true, takes: 0.5 })), { deleted: 1 });
  assert.deepEqual(await sweep(x.on, null, x.clock), { deleted: 1, waiting: 0, failed: 0, done: true });
  assert.equal(x.runs(), 201);
});

test("一家太慢：那一批停下來之後，別家照做", async (t) => {
  listen(t);
  const x = acted({ failed: 1, codes: ["57014"], more: true, takes: 25 }, { failed: 1, codes: ["57014"], deleted: 1, more: true, takes: 1 }, { failed: 1, codes: ["57014"] });
  assert.deepEqual(await sweep(x.on, null, x.clock), { deleted: 1, waiting: 0, failed: 1, done: true });
  assert.equal(x.runs(), 3);
});

test("紀錄看得出刪不動幾家、等幾家、什麼代碼；一次一行，只有數字與代碼", async (t) => {
  const said = listen(t), x = acted({ deleted: 1, waiting: 2, failed: 3, codes: ["55P03", "57014"] });
  await sweep(x.on, null, x.clock);
  assert.equal(said.length, 1);
  for (const has of [/"deleted":1/, /"waiting":2/, /"failed":3/, /"done":true/, /55P03/, /57014/]) assert.match(said[0]!, has);
  assert.doesNotMatch(said[0]!, /[^\x20-\x7e]|@/);
});

// core/alert.ts 在營運工具那條分支。併進來之後這一項自動生效，路由要叫 tell("other") 與 await flush()
const alerts = join(root, "core/alert.ts");
test("有公司刪不動：也寄錯誤通知，只有代碼與次數；都做完的不寄", { skip: !existsSync(alerts) && "還沒有 core/alert.ts（營運工具）" }, async (t) => {
  listen(t);
  const m = await import(pathToFileURL(alerts).href), { GET } = await import("../app/leave/sweep/route.ts"), key = "s".repeat(40), was = process.env.LEAVE_CRON_SECRET;
  const sender = m.fakeSender();
  const run = async (b: Batch) => {
    kept.ivJob = Promise.resolve(acted(b).on);
    return (await GET(new Request("https://opensaid.example.com/leave/sweep", { headers: { authorization: `Bearer ${key}` } }))).status;
  };
  process.env.LEAVE_CRON_SECRET = key;
  m.use({ to: "ops@example.com", sender, on: real, now: Date.now });
  try {
    assert.equal(await run({ deleted: 1, waiting: 1 }), 200);
    assert.deepEqual(sender.mails, []);
    assert.equal(await run({ failed: 2, codes: ["57014"] }), 500);
    assert.equal(sender.mails.length, 1, "回應之前就要寄出去");
    assert.match(sender.mails[0].subject, /other 1 次/);
  } finally { m.use(null); kept.ivJob = undefined; if (was === undefined) delete process.env.LEAVE_CRON_SECRET; else process.env.LEAVE_CRON_SECRET = was; }
});
