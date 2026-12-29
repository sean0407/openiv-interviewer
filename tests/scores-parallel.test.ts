// 真的同時：兩人交分、兩個分頁交分、連點、同時請 AI。真的 Postgres、多條連線、網站身分（tests/quota-kit.ts）。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { AiOff } from "../core/ai.ts";
import { codeOf } from "../core/errors.ts";
import * as s from "../core/scores.ts";
import { openPostgres, type Outcome } from "./quota-kit.ts";
import { done, reply, scoreKit } from "./scores-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => { pg = await openPostgres(); }, { timeout: 30_000 });
after(() => pg?.close());
const k = scoreKit(() => pg.owner, () => pg.app);
const SLOW = { timeout: 40_000 }, ROUNDS = 6;
type Room = Awaited<ReturnType<typeof k.ready>>;
/** 每一輪各自的面試與畫面先一起準備好，再一輪一輪地搶：輪數不變，準備不必一個等一個。 */
const rounds = <T>(kinds: readonly boolean[], make: (drafted: boolean) => Promise<T>) => Promise.all(Array.from({ length: ROUNDS }, () => kinds).flat().map(make));
const hand = (r: Room, who: s.Staff, mark: string, list: s.Item[]): [s.Staff, (q: Parameters<typeof s.submit>[0]) => Promise<s.Submitted>] => [who, (q) => s.submit(q, who, r.id, mark, list)];
const won = (x: Outcome<s.Submitted>) => { if (x.error) throw x.error; return done(x.value!); };
const lost = (x: Outcome<unknown>, codes: string[]) => { assert.ok(x.error, "應該被拒絕"); if (x.error.message === "todo") throw x.error; assert.ok(codes.includes(codeOf(x.error)), `${codeOf(x.error)} ${x.error.message}`); };

test("兩位面試官同時交分：都成功，各自完整，之後都看得到對方的", SLOW, async () => {
  const c = await k.company();
  for (const { r, ma, mb } of await rounds([false], async () => { const r = await k.interview(c); return { r, ma: (await k.sheet(r, r.iv)).mine.mark, mb: (await k.sheet(r, r.peer)).mine.mark }; })) {
    const a = k.items(r, [1, 2, 3, 4], "甲"), b = k.items(r, [5, 4, null, 2], "乙");
    for (const x of await pg.together([hand(r, r.iv, ma, a), hand(r, r.peer, mb, b)])) won(x);
    assert.deepEqual([await k.plain(r, r.iv), await k.plain(r, r.peer)], [a, b]);
    assert.deepEqual((await k.sheet(r, r.iv)).rest!.others.map((o) => o.scores), [b]);
    assert.deepEqual((await k.sheet(r, r.peer)).rest!.others.map((o) => o.scores), [a]);
  }
});

test("同一個人兩個分頁同時交不同的分數：只有一份算數，不會混在一起", SLOW, async () => {
  const c = await k.company();
  for (const { r, mark } of await rounds([false, true], async (drafted) => { const r = await k.interview(c); if (drafted) await k.save(r, r.iv, k.items(r)); return { r, mark: (await k.sheet(r, r.iv)).mine.mark }; })) {
    const a = k.items(r, [1, 1, 1, 1], "甲"), b = k.items(r, [5, 5, 5, 5], "乙").reverse();
    const got = await pg.together([hand(r, r.iv, mark, a), hand(r, r.iv, mark, b)]);
    const win = got.findIndex((x) => !x.error);
    assert.ok(win >= 0, `兩個都失敗：${got.map((x) => x.error?.message)}`);
    won(got[win]!);
    lost(got[1 - win]!, ["already_submitted", "changed"]);
    assert.deepEqual(await k.plain(r, r.iv), win ? [...b].reverse() : a);
  }
});

test("連點交分：兩次都說成功，時間相同，只有一份", SLOW, async () => {
  const c = await k.company();
  for (const { r, mark } of await rounds([false], async () => { const r = await k.interview(c); return { r, mark: (await k.sheet(r, r.iv)).mine.mark }; })) {
    const list = k.items(r);
    const [a, b] = await pg.together([hand(r, r.iv, mark, list), hand(r, r.iv, mark, list)]);
    assert.deepEqual(won(a!), won(b!));
    assert.deepEqual(await k.plain(r, r.iv), list);
  }
});

test("交分的同時，另一個分頁在存草稿：交出去的那一份不會被改掉", SLOW, async () => {
  const c = await k.company();
  for (const { r, mark } of await rounds([false, true], async (drafted) => { const r = await k.interview(c); if (drafted) await k.save(r, r.iv, k.items(r, [2, 2, 2, 2])); return { r, mark: (await k.sheet(r, r.iv)).mine.mark }; })) {
    const list = k.items(r), other = k.items(r, [1, 1, 1, 1], "草稿");
    const [a, b] = await pg.together<unknown>([hand(r, r.iv, mark, list), [r.iv, (q) => s.saveDraft(q, r.iv, r.id, mark, other)]]);
    const rows = await k.mine(r, r.iv);
    if (!a!.error) {
      lost(b!, ["already_submitted", "changed"]);
      assert.deepEqual(await k.plain(r, r.iv), list);
      assert.ok(rows.every((x) => x.submitted_at));
    } else {
      lost(a!, ["changed"]);
      assert.deepEqual(await k.plain(r, r.iv), other);
      assert.ok(rows.every((x) => !x.submitted_at));
    }
  }
});

test("負責人與已交分的面試官同時請 AI：只存一份，兩邊拿到同一份", SLOW, async () => {
  const c = await k.company();
  for (const r of await rounds([false], async () => { const r = await k.interview(c); done(await k.submit(r, r.iv)); return r; })) {
    let arrived = 0, go = () => {};
    const both = new Promise<void>((ok) => { go = ok; });
    const bot = (score: number, tag: string) => k.bot(async () => { if (++arrived === 2) go(); await both; return reply([score, score, score, score], tag); });
    const got = await Promise.allSettled([k.ask(r, r.lead, bot(1, "甲")), k.ask(r, r.iv, bot(5, "乙"))]);
    for (const x of got) if (x.status === "rejected") throw x.reason instanceof AiOff ? new Error(`AiOff ${x.reason.why}`) : x.reason;
    const [a, b] = got.map((x) => (x as PromiseFulfilledResult<s.AiScore[]>).value);
    assert.deepEqual(a, b);
    assert.deepEqual((await k.machine(r)).map((x) => x.score), a!.map((x) => x.score));
    assert.equal(new Set(a!.map((x) => x.score)).size, 1, "不能一半甲一半乙");
  }
});
