// 真的同時：兩位負責人同時決定、連點、決定時剛好結案、刪除、不再是負責人，或自己那場剛開始。真的 Postgres、多條連線、網站身分。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Query } from "../core/db.ts";
import * as d from "../core/decisions.ts";
import { codeOf } from "../core/errors.ts";
import type { Staff } from "../core/scores.ts";
import { decisionKit, WHY } from "./decisions-kit.ts";
import { openPostgres, type Outcome } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => { pg = await openPostgres(); }, { timeout: 60_000 });
after(() => pg?.close());
const k = decisionKit(() => pg.owner, () => pg.app);
const SLOW = { timeout: 60_000 }, ROUNDS = 6;
type Room = Awaited<ReturnType<typeof k.ready>>;
const send = (r: Room, who: Staff, x: Partial<d.Input> = {}): [Staff, (q: Query) => Promise<d.Decision>] => [who, (q) => d.decide(q, who, { candidate: r.candidate, decision: "again", reason: WHY, seen: null, ...x })];
const real = (x: Outcome<unknown>) => { if (x.error?.message === "todo") throw x.error; return x; };
const lost = (x: Outcome<unknown>, codes: string[]) => { assert.ok(real(x).error, "應該被拒絕"); assert.ok(codes.includes(codeOf(x.error)), `${codeOf(x.error)} ${x.error!.message}`); };

test("兩位負責人同時做不同的決定：只有一個成功，另一個要先看過再改；紀錄不分岔", SLOW, async () => {
  const c = await k.company(), second = await k.person(c, "第二位負責人", true);
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(c, { talk: [] });
    let seen: string | null = null;
    for (const n of [1, 2]) { // 第一次決定與改決定
      const got: Outcome<d.Decision>[] = await pg.together([send(r, r.lead, { decision: "hire", reason: `${WHY}第 ${n} 次`, seen }), send(r, second, { decision: "no", reason: `${WHY}第 ${n} 次`, seen })]);
      const win = got.findIndex((x) => !real(x).error);
      assert.ok(win >= 0, got.map((x) => x.error?.message).join());
      lost(got[1 - win]!, ["changed"]);
      seen = got[win]!.value!.id;
      assert.equal((await k.rows(r.candidate)).length, n);
    }
  }
});

test("連點：兩次都說成功，是同一筆；看過之後再送同樣內容又連點，只多一筆", SLOW, async () => {
  const c = await k.company();
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(c, { talk: [] });
    let seen: string | null = null;
    for (const n of [1, 2]) {
      const [a, b]: Outcome<d.Decision>[] = await pg.together([send(r, r.lead, { seen }), send(r, r.lead, { seen })]);
      for (const x of [a!, b!]) if (x.error) throw x.error;
      assert.deepEqual(a!.value, b!.value);
      assert.equal(a!.value!.previous_id, seen);
      assert.equal((await k.rows(r.candidate)).length, n);
      seen = a!.value!.id;
    }
  }
});

test("排隊時應徵者被結案、被刪除，或自己不再是負責人：拿到鎖之後再查一次，不寫", SLOW, async () => {
  const c = await k.company(), second = await k.person(c, "第二位負責人", true);
  const hold = (r: Room, q: Query) => q("update iv.candidates set name = name where id = $1", [r.candidate]);
  const cases: [string, (r: Room, q: Query) => Promise<unknown>, string[]][] = [
    ["結案", (r, q) => q("update iv.candidates set status = 'closed' where id = $1", [r.candidate]), ["candidate_closed"]],
    ["刪除", (r, q) => q("delete from iv.candidates where id = $1", [r.candidate]), ["not_found", "forbidden"]],
    ["不再是負責人", async (r, q) => { await hold(r, q); await q("delete from iv.job_members where job_id = $1 and account_id = $2", [r.job, second.me]); }, ["not_found", "forbidden"]]
  ];
  for (const [what, first, codes] of cases) {
    const r = await k.interview(c, { talk: [] }), got = await pg.inTurn([r.lead, (q) => first(r, q)], send(r, second));
    if (got.first.error) throw got.first.error;
    lost(got.second, codes);
    assert.equal((await k.rows(r.candidate)).length, 0, what);
  }
});

describe("自己被指派的那場剛好開始", () => {
  /** 負責人自己要面試、還沒開始：現在還可以決定，一開始就不行。 */
  const waiting = async (c: Awaited<ReturnType<typeof k.company>>) => k.interview(c, { team: [c.lead], status: "planned" });
  const start = (r: Room, mode = "manual"): [Staff, (q: Query) => Promise<unknown>] => [r.lead, (q) => q("select iv.start_interview($1, $2)", [r.id, mode])];
  /** 寫進去的決定都要早於開始。在資料庫裡比，時間才夠細。 */
  const late = (r: Room) => k.sys("select 1 from iv.decisions d join iv.interviews i on i.candidate_id = d.candidate_id where i.id = $1 and d.at >= i.started_at", [r.id]);
  const raw = (r: Room): [Staff, (q: Query) => Promise<unknown>] => [r.lead, (q) => k.insert(q, r, r.lead)];

  test("先後兩種都對：開始在前就不能決定，決定在前就留著；直接寫資料表也一樣", SLOW, async () => {
    const c = await k.company();
    for (const [what, write] of [["網站的決定", send], ["直接寫", raw]] as const) {
      const a = await waiting(c), after = await pg.inTurn(start(a), write(a, a.lead) as [Staff, (q: Query) => Promise<unknown>]);
      if (after.first.error) throw after.first.error;
      lost(after.second, ["own_scores_first"]);
      assert.equal((await k.rows(a.candidate)).length, 0, what);
      const b = await waiting(c), before = await pg.inTurn(write(b, b.lead) as [Staff, (q: Query) => Promise<unknown>], start(b));
      for (const x of [before.first, before.second]) if (x.error) throw x.error;
      assert.equal((await k.rows(b.candidate)).length, 1, what);
      assert.deepEqual(await late(b), [], what);
    }
  });

  test("真的同時：面試一定開始得了，決定不是在開始前寫好，就是被擋下；不會卡死", SLOW, async () => {
    const c = await k.company();
    await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: ROUNDS });
    for (let i = 0; i < ROUNDS * 2; i++) {
      const r = await waiting(c), [began, made] = await pg.together<unknown>([start(r, i % 2 ? "room" : "manual"), send(r, r.lead)]);
      if (began!.error) throw began!.error;
      if (made!.error) lost(made!, ["own_scores_first"]);
      assert.equal((await k.rows(r.candidate)).length, made!.error ? 0 : 1);
      assert.deepEqual(await late(r), []);
    }
  });
});
