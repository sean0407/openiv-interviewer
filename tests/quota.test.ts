// PY4：一場只扣一次。重複按、當機重開、多位面試官同時加入都不多扣；沒有任何一句不扣；用完後手動記錄照常可用。
// 真的 Postgres、多條連線、網站身分。帳與句子直接看資料表，不靠被測的程式。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { withdrawFor } from "../core/candidates.ts";
import { MAX_LINES, type Line } from "../core/contract.ts";
import { as, localDb, type Db, type Who } from "../core/db.ts";
import { MESSAGES, UserError } from "../core/errors.ts";
import { endInterview, notStarted, quota, saveLines, startInterview, type Staff } from "../core/quota.ts";
import { erase } from "./close.ts";
import { company as open, idsOf, line, openPostgres, refused, settle, type Company, type Step } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => { pg = await openPostgres(); }, { timeout: 25000 });
after(() => pg?.close());

const T = { timeout: 15000 };
const company = (credits: number) => open(pg.owner, credits);
const run = <R>(who: Who, step: Step<R>, on: Db = pg.app) => as(who, step, on);
const start = (id: unknown, mode: unknown = "room"): Step<Date> => (q) => startInterview(q, id, mode);
const say = (who: Staff, id: unknown, lines: Line[] = [line()]): Step<string[]> => (q) => saveLines(q, who, id, lines);
const end = (id: unknown): Step<Date> => (q) => endInterview(q, id);
const show = (c: Company) => run(c.admin, quota);
/** 畫面上的數字，和實際扣了哪幾場 */
async function books(c: Company, left: number, pending: number, used: string[]) {
  assert.deepEqual(await show(c), { left, pending, free: Math.max(0, left - pending) });
  assert.deepEqual((await c.used()).sort(), [...used].sort(), "扣的場次不對");
  assert.equal(await c.sum(), left, "帳本加總和畫面不同");
}
const values = <R>(got: { value?: R; error?: Error }[]) => got.map((r) => { assert.equal(r.error, undefined, r.error?.message); return r.value as R; });
/** 開場失敗，而且畫面拿到的說明正確 */
async function cannotStart(p: Promise<unknown>, code: string, manual: boolean) {
  const error = await refused(p, code);
  assert.deepEqual(notStarted(error), { code, message: MESSAGES[code], manual });
}

describe("重複按", () => {
  test("同一場按 20 次開始、同一批句子送 20 次：扣 1 場，句子不重複", T, async () => {
    const c = await company(5), { id } = await c.planned();
    const times = values(await pg.together(Array.from({ length: 20 }, () => [c.iv, start(id)] as [Who, Step<Date>])));
    const { status, mode, started_at } = await c.row(id);
    assert.deepEqual([status, mode], ["live", "room"]);
    for (const at of times) assert.deepEqual(at, started_at);
    await books(c, 5, 1, []); // 開場本身不扣，只先佔一場
    const batch = [line("第一句"), line("第二句", { start_ms: 1, end_ms: 2 }), line("第三句", { start_ms: 2, end_ms: 3 })];
    for (const saved of values(await pg.together(Array.from({ length: 20 }, () => [c.iv, say(c.iv, id, batch)] as [Who, Step<string[]>])))) assert.deepEqual(saved, idsOf(batch));
    assert.deepEqual((await c.lines(id)).map((l) => l.text), ["第一句", "第二句", "第三句"]);
    await books(c, 4, 0, [id]);
    for (let i = 0; i < 3; i++) await run(c.iv, say(c.iv, id));
    await books(c, 4, 0, [id]);
  });

  test("兩個連線同時按：第二個等第一個做完，結果相同，扣 1 場", T, async () => {
    const c = await company(3), { id } = await c.planned(), batch = [line("甲"), line("乙")];
    const a = await pg.inTurn([c.iv, start(id, "call")], [c.iv, start(id, "call")]);
    assert.deepEqual(values([a.first, a.second]), [(await c.row(id)).started_at, (await c.row(id)).started_at]);
    await books(c, 3, 1, []);
    const b = await pg.inTurn([c.iv, say(c.iv, id, batch)], [c.iv, say(c.iv, id, batch)]);
    assert.deepEqual(values([b.first, b.second]), [idsOf(batch), idsOf(batch)]);
    assert.equal((await c.lines(id)).length, 2);
    await books(c, 2, 0, [id]);
  });

  test("結束也能重複按；結束後舊句子重送照樣成功，新句子與再開場被拒，都不多扣", T, async () => {
    const c = await company(3), { id } = await c.planned(), kept = line("原本的字");
    await run(c.iv, start(id));
    await cannotStart(run(c.iv, start(id, "manual")), "already_started", false); // 不能先開再改成不扣場
    // 面對面和線上會議可以互換：同一場、開始時間不變，還沒說話就還是只佔 1 場；換了也不能再改成手動
    const { started_at } = await c.row(id);
    assert.deepEqual(await run(c.iv, start(id, "call")), started_at);
    await books(c, 3, 1, []);
    await cannotStart(run(c.iv, start(id, "manual")), "already_started", false);
    await run(c.iv, say(c.iv, id, [kept]));
    const times = values(await pg.together(Array.from({ length: 5 }, () => [c.iv, end(id)] as [Who, Step<Date>])));
    const { status, ended_at } = await c.row(id);
    assert.equal(status, "ended");
    for (const at of [...times, await run(c.iv, end(id))]) assert.deepEqual(at, ended_at);
    assert.deepEqual(await run(c.iv, say(c.iv, id, [{ ...kept, text: "改過的字" }])), [kept.client_id]);
    await refused(run(c.iv, say(c.iv, id)), "not_live");
    await refused(run(c.iv, say(c.iv, id, [kept, line()])), "not_live");
    for (const mode of ["room", "manual"]) await cannotStart(run(c.iv, start(id, mode)), "interview_ended", false);
    assert.deepEqual(await c.lines(id), [{ client_id: kept.client_id, text: "原本的字" }]);
    await books(c, 2, 0, [id]);
  });
});

describe("當機重開", () => {
  test("存好之後才斷線（沒收到回覆）：重開後再開場、重送同一批，扣 1 場", T, async () => {
    const c = await company(2), { id } = await c.planned(), batch = [line("甲"), line("乙")], more = line("丙", { start_ms: 5, end_ms: 6 });
    const one = await pg.program(), at = await run(c.iv, start(id), one.db);
    await one.kill();
    const two = await pg.program();
    assert.deepEqual(await run(c.iv, start(id), two.db), at);
    await run(c.iv, say(c.iv, id, batch), two.db);
    await two.kill();
    const three = await pg.program();
    assert.deepEqual(await run(c.iv, start(id), three.db), at);
    assert.deepEqual(await run(c.iv, say(c.iv, id, [...batch, more]), three.db), idsOf([...batch, more]));
    assert.deepEqual((await c.lines(id)).map((l) => l.text).sort(), ["丙", "乙", "甲"]);
    await books(c, 1, 0, [id]);
  });

  test("還沒存好就斷線：開場與句子都不算；重開後從頭來，扣 1 場", T, async () => {
    const c = await company(1), { id } = await c.planned(), batch = [line("甲"), line("乙")];
    /** 做完但還沒提交時當機：程式停在原地，連線由伺服器切斷。之後不能再碰這條連線 */
    const crash = async <R>(step: Step<R>) => {
      const p = await pg.program();
      let did!: () => void;
      const reached = new Promise<void>((r) => { did = r; });
      const work = settle(run(c.iv, async (q) => { await step(q); did(); await new Promise(() => {}); }, p.db));
      const early = await Promise.race([reached, work]);
      assert.equal(early, undefined, early?.error?.message);
      await p.kill();
    };
    await crash(start(id));
    assert.equal((await c.row(id)).status, "planned");
    await books(c, 1, 0, []);
    await run(c.iv, start(id));
    await crash(say(c.iv, id, batch));
    assert.deepEqual(await c.lines(id), []);
    await books(c, 1, 1, []);
    assert.deepEqual(await run(c.iv, say(c.iv, id, batch)), idsOf(batch));
    await books(c, 0, 0, [id]);
  });
});

describe("三位面試官", () => {
  test("同時加入、同時寫第一句：三句都在，扣 1 場", T, async () => {
    const c = await company(4);
    for (let round = 1; round <= 4; round++) {
      const team = [c.iv, c.onJob, c.other], { id } = await c.planned(team), before = await c.used();
      const times = values(await pg.together(team.map((p) => [p, start(id)] as [Who, Step<Date>])));
      for (const at of times) assert.deepEqual(at, times[0]);
      values(await pg.together(team.map((p, i) => [p, say(p, id, [line(`第 ${i} 位`)])] as [Who, Step<string[]>])));
      assert.deepEqual((await c.lines(id)).map((l) => l.text).sort(), ["第 0 位", "第 1 位", "第 2 位"]);
      await books(c, 4 - round, 0, [...before, id]);
    }
  });

  test("一位的第一句還沒存好，另一位也寫：要等；前面那位成功扣 1 場，前面那位失敗也是扣 1 場", T, async () => {
    const c = await company(2), team = [c.iv, c.onJob, c.other];
    for (const fail of [false, true]) {
      const { id } = await c.planned(team), before = await c.used();
      await run(c.iv, start(id));
      const got = await pg.inTurn([c.iv, say(c.iv, id, [line("甲")])], [c.onJob, say(c.onJob, id, [line("乙")])], fail);
      assert.equal(!!got.first.error, fail);
      values([got.second]);
      await run(c.other, say(c.other, id, [line("丙")]));
      assert.deepEqual((await c.lines(id)).map((l) => l.text).sort(), fail ? ["丙", "乙"] : ["丙", "乙", "甲"]);
      await books(c, fail ? 0 : 1, 0, [...before, id]);
    }
  });
});

describe("剩 1 場", () => {
  test("兩場同時開：後面的要等，然後得到 no_interviews_left，而且知道能改用手動；不會自動換", T, async () => {
    const c = await company(1), x = await c.planned(), y = await c.planned();
    const got = await pg.inTurn([c.iv, start(x.id)], [c.iv, start(y.id, "call")]);
    values([got.first]);
    await cannotStart(Promise.reject(got.second.error ?? new Error("第二場也開了")), "no_interviews_left", true);
    const row = await c.row(y.id);
    assert.deepEqual([row.status, row.mode, row.started_at], ["planned", "room", null]);
    await books(c, 1, 1, []);
  });

  test("前面那場開到一半失敗：後面等著的那場開得起來", T, async () => {
    const c = await company(1), x = await c.planned(), y = await c.planned();
    const got = await pg.inTurn([c.iv, start(x.id)], [c.iv, start(y.id)], true);
    values([got.second]);
    assert.deepEqual([(await c.row(x.id)).status, (await c.row(y.id)).status], ["planned", "live"]);
    await books(c, 1, 1, []);
  });

  test("一起按：每次都剛好一場成功；沒說話就結束，那一場可以再用", T, async () => {
    const c = await company(1);
    for (let round = 0; round < 5; round++) {
      const both = [await c.planned(), await c.planned()];
      const got = await pg.together(both.map((x) => [c.iv, start(x.id)] as [Who, Step<Date>]));
      const won = got.findIndex((r) => !r.error);
      assert.equal(got.filter((r) => !r.error).length, 1, got.map((r) => r.error?.message).join());
      await cannotStart(Promise.reject(got[1 - won]!.error), "no_interviews_left", true);
      await books(c, 1, 1, []);
      await run(c.iv, end(both[won]!.id));
      await books(c, 1, 0, []);
    }
  });

  test("一場正在寫第一句，另一場同時開：不會多算也不會少算", T, async () => {
    const c = await company(2), x = await c.planned(), y = await c.planned(), z = await c.planned();
    await run(c.iv, start(x.id));
    const got = await pg.inTurn([c.iv, say(c.iv, x.id)], [c.iv, start(y.id)]);
    values([got.second]);
    await books(c, 1, 1, [x.id]);
    await cannotStart(run(c.iv, start(z.id)), "no_interviews_left", true);
  });
});

describe("不扣，而且佔用的那一場放回來", () => {
  test("還沒開始就取消；開始後一句都沒有就結束", T, async () => {
    const c = await company(1), x = await c.planned(), y = await c.planned(), z = await c.planned();
    assert.deepEqual(await run(c.iv, end(x.id)), (await c.row(x.id)).ended_at);
    assert.deepEqual([(await c.row(x.id)).status, (await c.row(x.id)).started_at], ["ended", null]);
    await cannotStart(run(c.iv, start(x.id)), "interview_ended", false);
    await books(c, 1, 0, []);
    await run(c.iv, start(y.id));
    await cannotStart(run(c.iv, start(z.id)), "no_interviews_left", true);
    assert.ok((await run(c.lead, end(y.id))) >= (await c.row(y.id)).started_at!); // 沒被指派的負責人也能結束
    await books(c, 1, 0, []);
    await run(c.iv, start(z.id));
    await books(c, 1, 1, []);
  });

  test("句子被拒絕：撤回同意後不能寫，已存過的重送仍略過", T, async () => {
    const c = await company(3), x = await c.planned(), y = await c.planned(), kept = line();
    for (const i of [x, y]) await run(c.iv, start(i.id));
    await run(c.iv, say(c.iv, y.id, [kept]));
    for (const i of [x, y]) {
      await run(c.lead, (q) => withdrawFor(q, i.candidate, "transcript"));
      await refused(run(c.iv, say(c.iv, i.id)), "no_consent");
    }
    assert.deepEqual(await run(c.iv, say(c.iv, y.id, [kept])), [kept.client_id]);
    await books(c, 2, 1, [y.id]);
    await run(c.iv, end(x.id));
    await books(c, 2, 0, [y.id]);
  });

  test("內容不合規定：整批都不存、不扣；正確的那一批再送就好", T, async () => {
    const c = await company(1), { id } = await c.planned(), good = line("好的");
    await run(c.iv, start(id));
    const bad: unknown[] = [
      line("字".repeat(10_001)), line("一", { start_ms: 5, end_ms: 4 }), line("一", { start_ms: -1 }), line("一", { end_ms: 1.5 }), line("一", { end_ms: 2 ** 31 }), line("一", { end_ms: NaN }),
      line("一", { client_id: "不是編號" }), { ...line(), speaker: "robot" }, { ...line(), text: null }, null
    ];
    for (const [i, b] of bad.entries()) {
      const { error } = await settle(refused(run(c.iv, say(c.iv, id, [good, b as Line])), "refused"));
      assert.equal(error, undefined, `第 ${i} 種：${error?.message}`);
    }
    await refused(run(c.iv, say(c.iv, id, Array.from({ length: MAX_LINES + 1 }, () => line()))), "refused");
    await refused(run(c.iv, say(c.iv, id, "不是陣列" as unknown as Line[])), "refused");
    assert.deepEqual(await c.lines(id), []);
    await books(c, 1, 1, []);
    const full = [good, line("𠮷".repeat(10_000)), line("有\0空字元"), ...Array.from({ length: MAX_LINES - 3 }, () => line())];
    assert.deepEqual(await run(c.iv, say(c.iv, id, full)), idsOf(full));
    const stored = new Map((await c.lines(id)).map((l) => [l.client_id, l.text]));
    assert.deepEqual([stored.size, stored.get(full[2]!.client_id)], [MAX_LINES, "有空字元"]);
    await books(c, 0, 0, [id]);
  });

  test("沒有內容的句子不存、不扣；同一批裡重複的只存一句", T, async () => {
    const c = await company(1), { id } = await c.planned(), blank = [line(""), line(" \n\t"), line("\u3000\u00a0"), line("\0")];
    await run(c.iv, start(id));
    assert.deepEqual(await run(c.iv, say(c.iv, id, [])), []);
    assert.deepEqual(await run(c.iv, say(c.iv, id, blank)), idsOf(blank));
    assert.deepEqual(await c.lines(id), []);
    await books(c, 1, 1, []);
    const real = line("有內容");
    assert.deepEqual(await run(c.iv, say(c.iv, id, [blank[0]!, real, { ...real, text: "同一個編號" }])), [blank[0]!.client_id, real.client_id]);
    assert.deepEqual(await c.lines(id), [{ client_id: real.client_id, text: "有內容" }]);
    await books(c, 0, 0, [id]);
  });

  test("整句只有看不見的字元：視同空白，不存、不扣；只有標點的照存照扣", T, async () => {
    const c = await company(1), { id } = await c.planned();
    const unseen = ["\u200b", "\u2060", "\u200e", "\u0085", "\u0001", "\ufeff", "\u00ad", "\u200b \u2060\u3000\u200e\n\u0085\0\u0001"].map((t) => line(t));
    await run(c.iv, start(id));
    for (const l of unseen) assert.deepEqual(await run(c.iv, say(c.iv, id, [l])), [l.client_id]);
    assert.deepEqual(await run(c.iv, say(c.iv, id, unseen)), idsOf(unseen));
    assert.deepEqual(await c.lines(id), []);
    await books(c, 1, 1, []);
    const mark = line("……？"), family = line("\u200b👨\u200d👩\u200d👧"); // 看得見的句子裡，看不見的字元不能拿掉
    assert.deepEqual(await run(c.iv, say(c.iv, id, [unseen[0]!, mark])), [unseen[0]!.client_id, mark.client_id]);
    await books(c, 0, 0, [id]);
    await run(c.iv, say(c.iv, id, [family]));
    assert.deepEqual(await c.lines(id), [mark, family].map(({ client_id, text }) => ({ client_id, text })));
  });

  test("同一個編號大小寫不同：只存一句，回傳先送來的寫法", T, async () => {
    const c = await company(2);
    for (const upperFirst of [false, true]) {
      const { id } = await c.planned(), low = `abcdef${randomUUID().slice(6)}`, up = low.toUpperCase();
      const [first, second] = upperFirst ? [up, low] : [low, up];
      await run(c.iv, start(id));
      assert.deepEqual(await run(c.iv, say(c.iv, id, [line("先", { client_id: first }), line("後", { client_id: second })])), [first]);
      assert.deepEqual(await run(c.iv, say(c.iv, id, [line("再送", { client_id: second })])), [second]);
      assert.deepEqual(await c.lines(id), [{ client_id: low, text: "先" }]);
    }
    assert.equal(await c.sum(), 0);
  });

  test("不成對的 surrogate 存成 \ufffd，不會讓整批失敗", T, async () => {
    const c = await company(1), { id } = await c.planned();
    await run(c.iv, start(id));
    const alone = line("\ud800");
    assert.deepEqual(await run(c.iv, say(c.iv, id, [alone])), [alone.client_id]);
    await books(c, 0, 0, [id]); // 換成 \ufffd 之後看得見，不算空白
    const batch = [line("好的"), line("前\ud800後"), line("\udc00尾"), line("𠮷")];
    assert.deepEqual(await run(c.iv, say(c.iv, id, batch)), idsOf(batch));
    const stored = new Map((await c.lines(id)).map((l) => [l.client_id, l.text]));
    assert.deepEqual([alone, ...batch].map((l) => stored.get(l.client_id)), ["\ufffd", "好的", "前\ufffd後", "\ufffd尾", "𠮷"]);
  });

  test("交易中途失敗：做到一半的開場、句子、結束都不算", T, async () => {
    const c = await company(1), { id } = await c.planned();
    const fails = async (...steps: Step[]) => {
      let did = 0;
      const { error } = await settle(run(c.iv, async (q) => { for (const s of steps) { await s(q); did++; } throw new Error("程式中途失敗"); }));
      assert.equal(did, steps.length, error?.message);
    };
    await fails(start(id), say(c.iv, id));
    assert.equal((await c.row(id)).status, "planned");
    await books(c, 1, 0, []);
    await run(c.iv, start(id));
    await fails(say(c.iv, id), end(id));
    assert.deepEqual([(await c.row(id)).status, (await c.lines(id)).length], ["live", 0]);
    await books(c, 1, 1, []);
    await run(c.iv, end(id));
    await books(c, 1, 0, []);
  });
});

describe("用完之後", () => {
  test("room、call 不能用；同一場改用 manual 照常開場、寫筆記、結束，不扣、不變負", T, async () => {
    const c = await company(1), x = await c.planned(), y = await c.planned(), none = await c.planned([c.iv], false);
    await run(c.iv, start(x.id));
    await run(c.iv, say(c.iv, x.id));
    await books(c, 0, 0, [x.id]);
    for (const mode of ["room", "call"]) await cannotStart(run(c.iv, start(y.id, mode)), "no_interviews_left", true);
    assert.deepEqual([(await c.row(y.id)).status, (await c.row(y.id)).mode], ["planned", "room"], "不能自動換成手動");
    for (const { id } of [y, none]) {
      const at = await run(c.iv, start(id, "manual"));
      assert.deepEqual(await run(c.iv, start(id, "manual")), at);
      assert.deepEqual([(await c.row(id)).status, (await c.row(id)).mode, (await c.row(id)).started_at], ["live", "manual", at]);
      await books(c, 0, 0, [x.id]);
      await cannotStart(run(c.iv, start(id, "room")), "already_started", false);
      for (const skill of c.skills)
        await run(c.iv, (q) => q("insert into iv.scores (tenant_id, interview_id, account_id, skill_id, score, reason, submitted_at) values ($1, $2, $3, $4, 4, '手寫的筆記', now())", [c.tenant, id, c.iv.me, skill]));
      await refused(run(c.iv, say(c.iv, id)), "not_live");
      assert.deepEqual(await run(c.iv, end(id)), (await c.row(id)).ended_at);
      assert.equal((await c.sys("select count(*)::int as n from iv.scores where interview_id = $1 and reason = '手寫的筆記'", [id]))[0]!.n, c.skills.length);
    }
    await run(c.iv, say(c.iv, x.id)); // 已經扣過的那一場照常寫到完
    await books(c, 0, 0, [x.id]);
    const z = await c.planned();
    await cannotStart(run(c.iv, start(z.id)), "no_interviews_left", true);
    await c.pay("purchase", 1);
    await run(c.iv, start(z.id));
    await books(c, 1, 1, [x.id]);
  });
});

describe("拒絕，而且不扣", () => {
  test("沒同意：room、call 不能開，說明可以改用手動；方式不對也不能開", T, async () => {
    const c = await company(2), never = await c.planned([c.iv], false), off = await c.planned();
    await run(c.lead, (q) => withdrawFor(q, off.candidate, "transcript"));
    for (const { id } of [never, off]) for (const mode of ["room", "call"]) await cannotStart(run(c.iv, start(id, mode)), "no_consent", true);
    for (const mode of ["video", "", null, 5]) await cannotStart(run(c.iv, start(off.id, mode)), "bad_mode", false);
    await c.sys("update iv.candidates set status = 'closed' where id = $1", [off.candidate]);
    for (const mode of ["room", "manual"]) await cannotStart(run(c.iv, start(off.id, mode)), "candidate_closed", false);
    await books(c, 2, 0, []);
  });

  test("未被指派、別家公司、離職、沒登入：和根本不存在的面試回答一樣，看不出別人的資料", T, async () => {
    const c = await company(3), away = await company(3), planned = await c.planned(), live = await c.planned(), kept = line("機密的一句");
    await run(c.iv, start(live.id));
    await run(c.iv, say(c.iv, live.id, [kept]));
    const left = await c.person();
    await c.sys("insert into iv.assignments (tenant_id, candidate_id, account_id) select tenant_id, id, $2 from iv.candidates where id = any($1::uuid[])", [[planned.candidate, live.candidate], left.me]);
    await c.sys("update iv.memberships set active = false where account_id = $1", [left.me]);
    // 拿著自己公司的身分，或假裝在對方公司
    const strangers: Staff[] = [away.iv, away.lead, away.admin, { me: away.lead.me, tenant: c.tenant }, c.onJob, c.other, c.admin, left, { me: null, tenant: null } as unknown as Staff];
    const answer = async (p: Promise<unknown>, code: string) => {
      const e = await refused(p, code) as Error & { detail?: string; hint?: string };
      return [e.message, e.detail, e.hint];
    };
    for (const [i, who] of strangers.entries()) for (const { id } of [planned, live]) {
      const nothing = randomUUID();
      for (const mode of ["room", "manual"]) assert.deepEqual(await answer(run(who, start(id, mode)), "not_found"), await answer(run(who, start(nothing, mode)), "not_found"), `第 ${i} 種人`);
      assert.deepEqual(await answer(run(who, end(id)), "not_found"), await answer(run(who, end(nothing)), "not_found"), `第 ${i} 種人`);
      // 句子的編號已經存過也不能說「略過」；身分裡的公司亂填也一樣
      for (const as of [who, { ...who, tenant: c.tenant }]) for (const l of [kept, line()])
        assert.deepEqual(await answer(run(who, say(as, id, [l])), "forbidden"), await answer(run(who, say(as, nothing, [l])), "forbidden"), `第 ${i} 種人`);
    }
    await refused(run(c.lead, say(c.lead, live.id)), "forbidden"); // 沒被指派的負責人能開場與結束，但不能寫句子
    for (const id of ["不是編號", "", null, undefined]) {
      await cannotStart(run(c.iv, start(id)), "not_found", false);
      await refused(run(c.iv, say(c.iv, id)), "not_found");
      await refused(run(c.iv, end(id)), "not_found");
    }
    assert.deepEqual([(await c.row(planned.id)).status, (await c.row(live.id)).status, (await c.lines(live.id)).length], ["planned", "live", 1]);
    await books(c, 2, 0, [live.id]);
    await books(away, 3, 0, []);
  });

  test("沒有要存的句子（[] 或整批空白）也要有權限：不能只回成功", T, async () => {
    const c = await company(1), away = await company(1), { id } = await c.planned(), batches = [[], [line("")], [line(" \n"), line("\u3000")]];
    await run(c.iv, start(id));
    for (const batch of batches) {
      assert.deepEqual(await run(c.iv, say(c.iv, id, batch)), idsOf(batch));
      await refused(run(c.iv, say(c.iv, randomUUID(), batch)), "forbidden");
      for (const who of [c.lead, c.admin, c.onJob, away.iv, away.lead, away.admin]) for (const as of [who, { ...who, tenant: c.tenant }])
        await refused(run(who, say(as, id, batch)), "forbidden");
    }
    await c.suspend();
    for (const batch of batches) await refused(run(c.iv, say(c.iv, id, batch)), "forbidden");
    assert.deepEqual([await c.lines(id), await c.used()], [[], []]);
  });

  test("面試中被取消指派：不能再寫、不能結束", T, async () => {
    const c = await company(1), { id, candidate } = await c.planned();
    await run(c.iv, start(id));
    await c.sys("delete from iv.assignments where candidate_id = $1", [candidate]);
    await refused(run(c.iv, say(c.iv, id)), "forbidden");
    await refused(run(c.iv, end(id)), "not_found");
    await books(c, 1, 1, []);
    await run(c.lead, end(id));
    await books(c, 1, 0, []);
  });

  test("公司停權：不能開場、不能寫、看不到場數，手動也一樣；都不扣", T, async () => {
    const c = await company(3), planned = await c.planned(), live = await c.planned();
    await run(c.iv, start(live.id));
    await c.suspend();
    for (const who of [c.iv, c.lead]) for (const mode of ["room", "manual"]) await cannotStart(run(who, start(planned.id, mode)), "not_found", false);
    await refused(run(c.iv, say(c.iv, live.id)), "forbidden");
    await refused(run(c.iv, end(live.id)), "not_found");
    for (const who of [c.admin, c.lead]) await refused(run(who, quota), "forbidden");
    assert.deepEqual([(await c.row(planned.id)).status, await c.lines(live.id), await c.used(), await c.sum()], ["planned", [], [], 3]);
  });
});

describe("畫面上的場數", () => {
  test("剩餘永遠等於帳本加總：試用、購買、退回、使用、刪除應徵者", T, async () => {
    const c = await company(0);
    await books(c, 0, 0, []);
    await c.pay("trial", 3);
    await c.pay("purchase", 5);
    await c.pay("refund", -2);
    await books(c, 6, 0, []);
    const all = [];
    for (let i = 0; i < 4; i++) all.push(await c.planned());
    const [a, b, d, e] = all as [typeof all[0], typeof all[0], typeof all[0], typeof all[0]];
    values(await pg.together(all.map((x) => [c.iv, start(x.id)] as [Who, Step<Date>])));
    await books(c, 6, 4, []);
    values(await pg.together([a, b].map((x) => [c.iv, say(c.iv, x.id)] as [Who, Step<string[]>])));
    await books(c, 4, 2, [a.id, b.id]);
    await run(c.iv, end(a.id));
    await run(c.iv, end(d.id));
    await books(c, 4, 1, [a.id, b.id]);
    // 刪除應徵者：扣過的不退，還沒扣的放回來
    for (const x of [a, e]) await run(c.lead, erase(x.candidate));
    await books(c, 4, 0, [a.id, b.id]);
  });

  test("管理員與至少負責一個職缺的人看得到，而且只看到自己公司的；其他人不行", T, async () => {
    const c = await company(4), away = await company(9), { id } = await c.planned();
    await run(c.iv, start(id));
    for (const who of [c.admin, c.lead, c.other]) assert.deepEqual(await run(who, quota), { left: 4, pending: 1, free: 3 });
    assert.deepEqual(await run(away.lead, quota), { left: 9, pending: 0, free: 9 });
    const others: Who[] = [
      c.iv, c.onJob, await c.person({ can_hire: true }), await c.person({ is_admin: true, active: false }),
      { me: away.admin.me, tenant: c.tenant }, { me: c.admin.me, tenant: away.tenant }, { me: null, tenant: null }, { me: null, tenant: c.tenant }
    ];
    for (const who of others) await refused(run(who, quota), "forbidden");
  });

  test("本機資料庫（開發用）也一樣", T, async () => {
    const local = await localDb();
    try {
      const c = await open(local, 1), { id } = await c.planned(), y = await c.planned(), batch = [line("甲"), line("乙")];
      const at = await run(c.iv, start(id), local);
      assert.deepEqual(await run(c.iv, start(id), local), at);
      assert.deepEqual(await run(c.admin, quota, local), { left: 1, pending: 1, free: 0 });
      for (let i = 0; i < 2; i++) assert.deepEqual(await run(c.iv, say(c.iv, id, batch), local), idsOf(batch));
      assert.deepEqual(await run(c.iv, end(id), local), (await c.row(id)).ended_at);
      await refused(run(c.iv, say(c.iv, id), local), "not_live"); // 失敗要丟出來：這裡吞掉的錯不會自己浮現
      await cannotStart(run(c.iv, start(y.id), local), "no_interviews_left", true);
      assert.deepEqual([await run(c.admin, quota, local), await c.used()], [{ left: 0, pending: 0, free: 0 }, [id]]);
    } finally {
      await local.end();
    }
  });
});

test("開場失敗的說明：只有場次用完與沒同意能改用手動；不認得的錯誤不外露內容", () => {
  const db = (message: string, code = "P0001") => Object.assign(new Error(message), { code });
  for (const code of ["no_interviews_left", "no_consent"]) assert.deepEqual(notStarted(db(code)), { code, message: MESSAGES[code], manual: true });
  for (const code of ["forbidden", "not_found", "candidate_closed", "interview_ended", "already_started", "bad_mode"])
    for (const e of [db(code), new UserError(code)]) assert.deepEqual(notStarted(e), { code, message: MESSAGES[code], manual: false });
  assert.deepEqual(notStarted(db("deadlock detected", "40P01")), { code: "40P01", message: MESSAGES["40P01"], manual: false });
  for (const e of [db("connection to 某公司 lost", "08006"), new Error("no_interviews_left?"), undefined, "字"])
    assert.deepEqual(notStarted(e), { code: "unavailable", message: MESSAGES.unavailable, manual: false });
});

test("超大的字串：不送到資料庫就拒絕，也不會越長越慢", async () => {
  const who = { me: randomUUID(), tenant: randomUUID() };
  let asked = 0;
  // 量這個程式用掉的 CPU 時間，機器忙不影響；上限是正常的十倍以上，只抓得到平方級的寫法。先試短的，壞掉時不會卡很久
  for (const size of [50_000, 500_000, 5_000_000]) for (const word of ["字", "𠮷", "\ud800"]) {
    const l = line(word.repeat(size)), from = process.cpuUsage();
    await refused(saveLines(async () => { asked++; return []; }, who, randomUUID(), [l]), "refused");
    const { user, system } = process.cpuUsage(from);
    assert.ok(user + system < 3_000_000, `${size} 字用了 ${(user + system) / 1e6} 秒`);
  }
  assert.equal(asked, 0);
});
