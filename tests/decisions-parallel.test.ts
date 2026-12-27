// 真的同時：兩位負責人同時決定、連點、決定時剛好結案、刪除或不再是負責人。真的 Postgres、多條連線、網站身分。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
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

test("連點：兩次都說成功，是同一筆", SLOW, async () => {
  const c = await k.company();
  for (let i = 0; i < ROUNDS; i++) {
    const r = await k.interview(c, { talk: [] }), [a, b] = await pg.together([send(r, r.lead), send(r, r.lead)]);
    for (const x of [a!, b!]) if (x.error) throw x.error;
    assert.deepEqual(a!.value, b!.value);
    assert.equal((await k.rows(r.candidate)).length, 1);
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
