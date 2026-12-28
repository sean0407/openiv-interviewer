// 刪除太慢時：每一批的成本和這條連線之前做過什麼無關；整批時間到了，同一次排程就改用小批接著刪，不會一直繞。真的 Postgres、真的時間上限。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import type { Db } from "../core/db.ts";
import * as l from "../core/leave.ts";
import { leaveKit } from "./leave-kit.ts";
import { openPostgres } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => {
  pg = await openPostgres();
  // 只為了測試：網站的登入帳號也能切成 iv_job
  await pg.owner.tx((q) => q("grant iv_job to iv_login"));
  await pg.owner.tx((q) => q("grant iv_job to iv_boss with inherit false, set true"));
}, { timeout: 120_000 });
after(() => pg?.close());
// 上一個測試沒過、留下沒刪完的公司，不能讓下一個也跟著失敗
afterEach(async () => {
  await k.sys("update iv.leavings set failed_at = failed_at - interval '1 day' where failed_at is not null");
  for (let i = 0; i < 50 && (await k.once()).more; i++);
});
const k = leaveKit(() => pg.owner, () => pg.app);
const SLOW = { timeout: 180_000 };
/** 正常的一批在這裡只要幾十毫秒；太慢的那一批一定會睡到時間上限。 */
const LIMIT = 1500, SMALL = 20;
type Co = Awaited<ReturnType<typeof k.small>>;
type Batch = { deleted: number; waiting: number; failed: number; more: boolean; codes: string[] };

/** 到期的公司，每家另外多 people 位應徵者（本來就有 1 位）。照編號排好：沒失敗過的，資料庫也照這個順序做。 */
async function due(n: number, people = 0): Promise<Co[]> {
  const all: Co[] = [];
  for (let i = 0; i < n; i++) {
    const x = await k.small();
    await k.sys("insert into iv.candidates (tenant_id, job_id, name, email) select tenant_id, job_id, '虛構的人', 'p' || i || '@example.com' from iv.candidates, generate_series(1, $2::int) i where id = $1", [x.meet.candidate, people]);
    await k.asks(x); await k.due(x);
    all.push(x);
  }
  return all.sort((a, b) => (a.tenant < b.tenant ? -1 : 1));
}
const people = async (x: Co) => (await k.counts(x.tenant)).candidates!;

/** over：一批刪超過這麼多位就卡住（0 是每一批都卡）。stop：刪到這一位就卡住。code：不是卡住，是馬上出這個錯。 */
type Rule = { over?: number; stop?: string; code?: string };
/** 卡住就是睡到時間上限，不看機器快慢。試過幾次記在 sequence：整批退回時，它不會跟著退回。 */
async function broken(rules: [Co, Rule][], run: (tries: (x: Co) => Promise<number>) => Promise<void>) {
  const seq = (x: { tenant: string }) => `iv.test_try_${x.tenant.replaceAll("-", "")}`;
  const map = JSON.stringify(Object.fromEntries(rules.map(([x, r]) => [x.tenant, { over: 1e6, ...r, seq: seq(x) }])));
  for (const [x] of rules) await k.sys(`create sequence ${seq(x)}`);
  await k.sys(`create function iv.test_slow() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
    declare r jsonb := '${map}'::jsonb -> old.tenant_id::text; n integer := coalesce(nullif(current_setting('test.gone', true), ''), '0')::integer + 1;
    begin
      if r is null then return old; end if;
      perform set_config('test.gone', n::text, true);
      if n = 1 then perform nextval((r ->> 'seq')::regclass); end if;
      if n > (r ->> 'over')::integer or old.id::text = r ->> 'stop' then
        if r ? 'code' then raise exception 'test' using errcode = r ->> 'code'; end if;
        perform pg_sleep(600);
      end if;
      return old;
    end $$`);
  await k.sys("create trigger test_slow before delete on iv.candidates for each row execute function iv.test_slow()");
  try {
    await run(async (x) => (await k.sys(`select case when is_called then last_value else 0 end::int as n from ${seq(x)}`))[0]!.n);
  } finally {
    await k.sys("drop trigger test_slow on iv.candidates"); await k.sys("drop function iv.test_slow()");
    for (const [x] of rules) await k.sys(`drop sequence ${seq(x)}`);
  }
}

/** 真的跑一次排程（sweep），只把一批的時間上限換短。each 在每一批提交之後叫。超過 20 批就當作停不下來。 */
async function sweep(each: (b: Batch) => Promise<void> = async () => {}) {
  const seen: Batch[] = [];
  const on: Db = {
    end: async () => {},
    tx: async (run) => {
      assert.ok(seen.length < 20, "停不下來");
      let got: Batch | undefined;
      const out = await k.job().tx((q) => run(async (text, params) => {
        if (!text.includes("iv.leave_run")) return q(text, params);
        await q(`set local statement_timeout = ${LIMIT}`);
        const rows = await q(text, params); got = rows[0] as Batch;
        return rows;
      }));
      assert.ok(got, "這個交易沒有叫 iv.leave_run");
      seen.push(got); await each(got);
      return out;
    }
  };
  return { sum: await l.sweep(on, null), seen };
}
/** 直接叫一批。 */
const once = async (limit: number) => (await k.job().tx(async (q) => { await q(`set local statement_timeout = ${LIMIT}`); return q("select * from iv.leave_run($1)", [limit]); }))[0]! as Batch;
const brief = (b: Batch) => [b.deleted, b.failed, b.more, b.codes];
const NONE = { deleted: 0, waiting: 0, failed: 0, done: true };

test("同一條連線先刪過好幾家小公司，再刪很大的公司：每一批讀的稽核和刪掉的差不多，不會每批都把整張表翻一遍", SLOW, async () => {
  // 數讀了幾列，不看時間。自動統計會讓連線重排做法，測不出來，所以關掉
  await k.sys("alter table iv.audit set (autovacuum_enabled = false)");
  const { db } = await pg.program();
  const go = () => db.tx(async (q) => {
    await q("set local statement_timeout = '60s'"); await q("set local role iv_job");
    const stat = async () => (await q("select (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as reads, n_tup_del::int as gone from pg_stat_xact_user_tables where schemaname = 'iv' and relname = 'audit'"))[0] as { reads: number; gone: number };
    const was = await stat(), got = (await q("select * from iv.leave_run()"))[0] as Batch, now = await stat();
    return { ...got, reads: now.reads - was.reads, gone: now.gone - was.gone };
  });
  for (let i = 0; i < 10; i++) { await due(1); assert.equal((await go()).deleted, 1); }
  const [big] = await due(1, 450) as [Co];
  await k.sys("insert into iv.audit (tenant_id, action, target) select $1::uuid, 'jobs.update', i::text from generate_series(1, 45000) i", [big.tenant]);
  let gone = 0;
  for (let i = 0, more = true; more; i++) {
    assert.ok(i < 20, "停不下來");
    const b = await go(); more = b.more; gone += b.gone;
    assert.deepEqual([b.failed, b.codes], [0, []]);
    assert.ok(b.reads <= 2 * b.gone + 2000, `第 ${i + 1} 批刪 ${b.gone} 筆稽核，卻讀了 ${b.reads} 筆`);
  }
  assert.ok(gone > 45_000, `只數到 ${gone} 筆`);
  assert.equal(await k.status(big), "deleted");
});

test("只剩一家，整批太慢：同一次排程就改用小批，一直刪到完，不用等隔天", SLOW, async () => {
  const [x] = await due(1, 45) as [Co], left = [await people(x)];
  await broken([[x, { over: SMALL }]], async () => {
    const { sum, seen } = await sweep(async () => { left.push(await people(x)); });
    assert.deepEqual(brief(seen[0]!), [0, 1, true, ["57014"]], "整批時間到，還要再叫");
    assert.deepEqual(sum, { ...NONE, deleted: 1 });
    assert.deepEqual(left.slice(0, 5), [46, 46, 26, 6, 0], "第一批整個退回，之後一批 20 位");
    assert.ok(seen.slice(0, 4).every((b) => b.more)); assert.deepEqual(brief(seen.at(-1)!), [0, 0, false, []]);
  });
  assert.equal(await k.status(x), "deleted");
  assert.deepEqual((await k.log(x.tenant)).map((r) => r.action), ["tenants.purge"]);
});

test("小批也太慢：整批、小批各試一次就停；隔天只試小批；好了就刪完", SLOW, async () => {
  const [x] = await due(1, 45) as [Co];
  await broken([[x, { over: 0 }]], async (tries) => {
    const { sum, seen } = await sweep();
    assert.deepEqual(seen.map(brief), [[0, 1, true, ["57014"]], [0, 1, false, ["57014"]]]);
    assert.deepEqual([sum, await tries(x)], [{ ...NONE, failed: 1 }, 2]);
    assert.deepEqual([await people(x), await k.status(x)], [46, "active"], "整批退回");
    await k.sys("update iv.leavings set failed_at = failed_at - interval '1 day' where tenant_id = $1", [x.tenant]);
    const next = await sweep();
    assert.deepEqual([next.seen.map(brief), await tries(x)], [[[0, 1, false, ["57014"]]], 3]);
  });
  await k.sys("update iv.leavings set failed_at = failed_at - interval '1 day' where tenant_id = $1", [x.tenant]);
  await broken([[x, { over: SMALL }]], async () => assert.deepEqual((await sweep()).sum, { ...NONE, deleted: 1 }, "隔天從小批開始"));
  assert.equal(await k.status(x), "deleted");
});

test("小批刪到一半才卡住：刪掉的留著，停下來，不會再繞；好了就接著刪完", SLOW, async () => {
  const [x] = await due(1, 45) as [Co], [last] = await k.sys("select id from iv.candidates where tenant_id = $1 order by id desc limit 1", [x.tenant]);
  await broken([[x, { stop: last!.id }]], async (tries) => {
    const { sum, seen } = await sweep();
    assert.deepEqual(seen.map((b) => [b.deleted, b.more]), [[0, true], [0, true], [0, true], [0, false]]);
    assert.deepEqual([sum, await tries(x), await people(x), await k.status(x)], [{ ...NONE, failed: 1 }, 4, 6, "deleting"]);
  });
  assert.deepEqual((await sweep()).sum, { ...NONE, deleted: 1 });
});

test("好幾家都太慢：好的先做完；每一家都有整批、小批各一次，不會因為別家的小批失敗就少一次，也不會輪流一直試", SLOW, async () => {
  const [a, b, c, fine] = await due(4, 25) as [Co, Co, Co, Co];
  await broken([[a, { over: 0 }], [b, { over: SMALL }], [c, { over: 0 }], [fine, {}]], async (tries) => {
    const when: number[][] = [];
    const { sum, seen } = await sweep(async () => { if (!when.length && await k.status(fine) === "deleted") when.push([await tries(a), await tries(b), await tries(c)]); });
    assert.ok(when[0]?.every((n) => n <= 1), `好的還沒做，就先重試太慢的：${when[0]}`);
    assert.deepEqual([sum, await tries(a), await tries(c)], [{ ...NONE, deleted: 2, failed: 2 }, 2, 2]);
    assert.deepEqual([await k.status(b), await people(a), await people(c)], ["deleted", 26, 26]);
    assert.deepEqual(brief(seen.at(-1)!), [0, 2, false, ["57014"]]);
  });
  assert.equal(await k.status(fine), "deleted");
  await k.sys("update iv.leavings set failed_at = failed_at - interval '1 day' where failed_at is not null");
  assert.deepEqual((await sweep()).sum, { ...NONE, deleted: 2 });
});

test("一家的小批先失敗，另一家用小批刪完：別家整家刪完才會再輪到它一次，不會一直繞", SLOW, async () => {
  const [a, b] = await due(2, 25) as [Co, Co];
  await broken([[a, { over: 0 }], [b, { over: SMALL }]], async (tries) => {
    let then = -1;
    const { sum } = await sweep(async () => { if (then < 0 && await k.status(b) === "deleted") then = await tries(a); }), n = await tries(a);
    assert.equal(then, 2, "別家還沒刪完之前，只有整批、小批各一次");
    assert.deepEqual([sum, await k.status(b)], [{ ...NONE, deleted: 1, failed: 1 }, "deleted"]);
    assert.ok(n === 2 || n === 3, `整批、小批各一次，別家刪完後最多再一次，卻試了 ${n} 次`);
  });
  await k.sys("update iv.leavings set failed_at = failed_at - interval '1 day' where failed_at is not null");
  assert.deepEqual((await sweep()).sum, { ...NONE, deleted: 1 });
});

test("小批太慢，連失敗都記不下來（那一列被別人鎖著）：剛試過小批的不會叫自己再來；放開後就刪完", SLOW, async () => {
  const [x] = await due(1, 25) as [Co];
  await broken([[x, { over: 0 }]], async () => assert.deepEqual(brief(await once(200)), [0, 1, true, ["57014"]], "整批"));
  let release!: () => void, locked!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { locked = r; });
  const row = async () => (await k.sys("select failed_at::text, failed_code from iv.leavings where tenant_id = $1", [x.tenant]))[0], was = await row();
  const holder = pg.owner.tx(async (q) => { await q("set local statement_timeout = 0"); await q("select 1 from iv.leavings where tenant_id = $1 for update", [x.tenant]); locked(); await gate; });
  try {
    await Promise.race([ready, holder]);
    const small = await once(200);
    assert.deepEqual(await row(), was, "這次的失敗要真的沒記到，不然測不到");
    assert.deepEqual(brief(small), [0, 1, false, ["57014"]], "小批剛試過，不能再叫自己");
  } finally { release(); await holder; }
  assert.deepEqual([(await sweep()).sum, await k.status(x)], [{ ...NONE, deleted: 1 }, "deleted"]);
});

test("本來就叫小批（20 位以內）的，太慢不會再試；21 位的會；不是時間到的錯誤也不會", SLOW, async () => {
  for (const [limit, rule, want] of [[20, { over: 0 }, [0, 1, false, ["57014"]]], [21, { over: 0 }, [0, 1, true, ["57014"]]], [200, { over: 0, code: "P0001" }, [0, 1, false, ["P0001"]]]] as const) {
    const [x] = await due(1, 25) as [Co];
    await broken([[x, rule]], async (tries) => assert.deepEqual([brief(await once(limit)), await tries(x)], [want, 1], `一批 ${limit} 位`));
    assert.deepEqual((await sweep()).sum, { ...NONE, deleted: 1 });
  }
});
