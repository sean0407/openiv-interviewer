// 驗收 IV1：誰看得到什麼、交分前看不到別人與 AI 的分數、草稿與交分。約定在 tests/scores-kit.ts。寫功能的人不能改這個檔。
// 資料表本身的規則在 contract-db.test.ts；這裡測網站真的用到的那一層有沒有漏。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { codeOf, messageOf } from "../core/errors.ts";
import type { Item, Staff } from "../core/scores.ts";
import { done, explained, LIMIT, QUOTES, refused, reply, scoreKit, SKILLS, TALK } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = scoreKit(() => on);
const HIDDEN = ["forbidden", "not_found"];

describe("誰看得到", () => {
  test("清單：被指派的面試官與職缺負責人看得到；沒被指派、別的負責人、管理員、別家公司看不到", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.iv] }), other = await k.interview(c, { team: [c.peer] }), far = await k.ready();
    const seen = async (who: Staff) => (await k.list(who)).map((x) => x.id).sort();
    assert.deepEqual(await seen(r.iv), [r.id]);
    assert.deepEqual(await seen(r.peer), [other.id]);
    assert.deepEqual(await seen(r.lead), [r.id, other.id].sort());
    for (const who of [r.other, r.admin, { me: r.iv.me, tenant: far.tenant }, { me: far.iv.me, tenant: r.tenant }]) assert.deepEqual(await seen(who), []);
    assert.deepEqual(await seen(far.iv), [far.id]);
    const [mine] = await k.list(r.iv), [led] = (await k.list(r.lead)).filter((x) => x.id === r.id);
    assert.deepEqual([mine!.candidate_name, mine!.status, mine!.mine, led!.mine], ["林測試", "ended", "todo", "none"]);
  });

  test("評分頁：看不到的人一律 not_found，和不存在、亂打的分不出來", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.iv] }), far = await k.ready();
    await k.put(r, r.iv, [3, 3, 3, 3]);
    await k.putAi(r);
    for (const who of [r.peer, r.other, r.admin, far.iv, far.lead, { me: far.lead.me, tenant: r.tenant }, { me: r.iv.me, tenant: far.tenant }]) await refused(k.sheet(r, who), ["not_found"]);
    for (const id of [randomUUID(), "", "x' or 1=1", null, undefined]) await refused(k.sheet({ ...r, id: id as string }, r.iv), ["not_found"], String(id));
  });

  test("看得到的人：能力照順序、逐字稿照時間、內容完整", LIMIT, async () => {
    const r = await k.ready();
    const x = await k.sheet(r, r.iv);
    assert.equal(x.candidate_name, "林測試");
    assert.deepEqual(x.skills.map((y) => [y.id, y.name]), r.skills.map((id, i) => [id, SKILLS[i]]));
    assert.equal(x.skills[0]!.levels.length, 5);
    assert.deepEqual(x.lines.map((l) => [l.speaker, l.text]), TALK);
  });

  test("管理員被指派時只看得到那一場；自己沒交分前一樣看不到分數", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.admin, c.iv] }), other = await k.interview(c);
    await k.put(r, r.iv, [3, 3, 3, 3]);
    assert.deepEqual((await k.list(r.admin)).map((x) => x.id), [r.id]);
    assert.equal((await k.sheet(r, r.admin)).rest, null);
    await refused(k.sheet(other, r.admin), ["not_found"]);
  });

  test("取消指派後就看不到、不能存、不能交", LIMIT, async () => {
    const r = await k.ready();
    const { mark } = (await k.sheet(r, r.iv)).mine;
    await k.leave(r, r.iv);
    await refused(k.sheet(r, r.iv), ["not_found"]);
    await refused(k.save(r, r.iv, k.items(r), mark), HIDDEN);
    await refused(k.submit(r, r.iv, k.items(r), mark), HIDDEN);
    assert.deepEqual([await k.list(r.iv), await k.mine(r, r.iv)], [[], []]);
  });

  test("沒被指派的人（包括負責人與管理員）不能打分，什麼都沒寫", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.iv] }), far = await k.ready();
    const { mark } = (await k.sheet(r, r.iv)).mine;
    for (const who of [r.lead, r.peer, r.other, r.admin, far.iv, { me: far.iv.me, tenant: r.tenant }]) {
      await refused(k.save(r, who, k.items(r), mark), HIDDEN);
      await refused(k.submit(r, who, k.items(r), mark), HIDDEN);
      assert.deepEqual(await k.mine(r, who), []);
    }
  });
});

describe("交分前看不到別人與 AI 的分數", () => {
  /** 沒交分的人拿得到的全部東西。 */
  const view = async (r: Awaited<ReturnType<typeof k.ready>>, who: Staff) => JSON.stringify([await k.sheet(r, who), await k.list(who)]);

  test("別人存草稿、交分、AI 評分之後，看到的一個字都沒變", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.iv, c.peer, c.other] });
    const first = await view(r, r.iv);
    assert.equal(JSON.parse(first)[0].rest, null);
    await k.put(r, r.other, [1, 1, 1, 1], false);
    assert.equal(await view(r, r.iv), first, "別人的草稿");
    await k.put(r, r.peer, [2, 2, 2, 2]);
    assert.equal(await view(r, r.iv), first, "別人交分");
    await k.putAi(r);
    assert.equal(await view(r, r.iv), first, "AI 分數");
  });

  test("寫了草稿、填滿但還沒交，還是看不到，也不會因此看出別人打了分", LIMIT, async () => {
    const r = await k.ready();
    await k.save(r, r.iv, k.items(r));
    const first = await view(r, r.iv);
    await k.put(r, r.peer, [2, 2, 2, 2]);
    await k.putAi(r);
    assert.equal(await view(r, r.iv), first);
    assert.equal(JSON.parse(first)[0].rest, null);
  });

  test("想用 AI 評分、或存檔出錯時，拿到的回答不因已有分數而不同；沒有送出、沒有費用", LIMIT, async () => {
    const c = await k.company();
    const tries = async (scored: boolean) => {
      const r = await k.interview(c), b = k.bot(), said: string[] = [];
      if (scored) { await k.put(r, r.peer, [2, 2, 2, 2]); await k.putAi(r); }
      const { mark } = (await k.sheet(r, r.iv)).mine;
      const all = [() => k.ask(r, r.iv, b), () => k.save(r, r.iv, k.items(r), "舊的"), () => k.save(r, r.iv, [{ skill_id: r.skills[0]!, score: 9, reason: "" }], mark), () => k.submit(r, r.iv, k.items(r).slice(1), mark)];
      for (const go of all) said.push(await go().then((x) => JSON.stringify(x).replaceAll(r.skills[0]!, "能力一"), (e) => {
        if (e.message === "todo") throw e;
        return `${e.why ?? codeOf(e)} ${messageOf(codeOf(e))} ${e.message}`;
      }));
      assert.equal(b.calls.length, 0);
      return said;
    };
    const plain = await tries(false);
    assert.match(plain[0]!, /^forbidden/);
    assert.deepEqual(await tries(true), plain);
    assert.equal(await k.spent({ ...c } as never), 0);
  });

  test("交分後看得到別人交出的與 AI 的分數、理由、原話；別人的草稿沒有內容", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.iv, c.peer, c.other] });
    await k.put(r, r.peer, [2, null, 3, 4]);
    await k.put(r, r.other, [1, 1, 1, 1], false, "別人的草稿");
    await k.ask(r, r.lead, k.bot(() => reply([5, 4, 3, null], "機器的理由")));
    done(await k.submit(r, r.iv));
    const x = await k.sheet(r, r.iv);
    assert.equal(x.mine.progress, "done");
    assert.deepEqual(x.rest!.others.map((o) => o.account_id), [r.peer.me]);
    assert.deepEqual(x.rest!.others[0]!.scores.map((y) => [y.score, y.reason]), [[2, "別人的理由1"], [null, "別人的理由2"], [3, "別人的理由3"], [4, "別人的理由4"]]);
    assert.ok(!JSON.stringify(x).includes("別人的草稿"));
    assert.deepEqual(x.rest!.ai.map((a) => [a.skill_id, a.score, a.reason, a.quotes.map((y) => y.text), a.moved]), [
      [r.skills[0], 5, "機器的理由1", [QUOTES[0]], false], [r.skills[1], 4, "機器的理由2", [QUOTES[1]], false],
      [r.skills[2], 3, "機器的理由3", [QUOTES[2]], false], [r.skills[3], null, "機器的理由4", [], false]
    ]);
  });

  test("一場交了分，不會連帶看到另一場的", LIMIT, async () => {
    const c = await k.company(), a = await k.interview(c), b = await k.interview(c);
    for (const r of [a, b]) { await k.put(r, r.peer, [2, 2, 2, 2]); await k.putAi(r); }
    done(await k.submit(a, a.iv));
    assert.ok((await k.sheet(a, a.iv)).rest);
    assert.equal((await k.sheet(b, b.iv)).rest, null);
    assert.deepEqual(Object.fromEntries((await k.list(a.iv)).map((x) => [x.id, x.mine])), { [a.id]: "done", [b.id]: "todo" });
  });

  test("負責人：沒被指派看得到誰交了、誰還沒交；自己也要面試時，交分前看不到，交完才看得到", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c), own = await k.interview(c, { team: [c.lead, c.peer] });
    await k.put(r, r.peer, [2, 2, 2, 2]);
    await k.put(r, r.iv, [1, 1, 1, 1], false);
    const all = (await k.sheet(r, r.lead)).rest!;
    assert.deepEqual(Object.fromEntries(all.others.map((o) => [o.account_id, o.submitted_at !== null])), { [r.peer.me]: true, [r.iv.me]: false });
    await k.put(own, own.peer, [2, 2, 2, 2], false);
    await k.putAi(own);
    assert.equal((await k.sheet(own, own.lead)).rest, null);
    done(await k.submit(own, own.lead));
    const after = (await k.sheet(own, own.lead)).rest!;
    assert.deepEqual([after.others.map((o) => [o.account_id, o.submitted_at]), after.ai.length], [[[own.peer.me, null]], 4]);
  });
});

describe("草稿", () => {
  test("可以只寫幾項、之後再改；沒寫的看得出還沒寫，證據不足是另一回事", LIMIT, async () => {
    const r = await k.ready(), all = k.items(r, [3, null, 4, 5], "第一行\n第二行「引號」");
    await k.save(r, r.iv, all.slice(0, 2));
    let x = await k.sheet(r, r.iv);
    assert.deepEqual([x.mine.progress, x.mine.scores, x.mine.submitted_at], ["draft", all.slice(0, 2), null]);
    assert.equal((await k.list(r.iv))[0]!.mine, "draft");
    await k.save(r, r.iv, [{ ...all[0]!, score: 5, reason: "" }, all[3]!]);
    x = await k.sheet(r, r.iv);
    assert.deepEqual(x.mine.scores, [{ ...all[0]!, score: 5, reason: "" }, all[1], all[3]]);
    assert.deepEqual(await k.mine(r, r.peer), []);
  });

  test("沒選分數不能變成「證據不足」；不合規定的整批都不存，說得出原因", LIMIT, async () => {
    const r = await k.ready(), good = k.items(r)[0]!, one = { ...k.items(r)[1]! };
    const strange = await k.company();
    const bad: [string, unknown][] = [
      ["沒選", { skill_id: one.skill_id, reason: "只寫了理由" }], ...[0, 6, -1, 2.5, NaN, "", "很好", true].map((score): [string, unknown] => [`分數 ${score}`, { ...one, score }]),
      ["理由太長", { ...one, reason: "字".repeat(4001) }], ["別的職缺的能力", { ...one, skill_id: strange.skills[0] }], ["亂打的能力", { ...one, skill_id: "x" }], ["同一項兩次", { ...good, score: 1 }], ["不是物件", null]
    ];
    for (const [what, x] of bad) await explained(k.save(r, r.iv, [good, x as Item]), what);
    for (const x of ["文字", null, {}]) await explained(k.save(r, r.iv, x as never), JSON.stringify(x));
    assert.deepEqual(await k.mine(r, r.iv), []);
    await k.save(r, r.iv, [{ ...one, reason: "字".repeat(4000) }]);
  });

  test("另一個分頁改過：舊的存不進去也交不出去；重送同一份不算錯；存好回傳的記號可以接著用", LIMIT, async () => {
    const r = await k.ready(), old = (await k.sheet(r, r.iv)).mine.mark, first = k.items(r, [1, 1, 1, 1]);
    const mark = await k.save(r, r.iv, first, old);
    assert.equal(mark, (await k.sheet(r, r.iv)).mine.mark);
    assert.equal(await k.save(r, r.iv, first, old), mark, "回覆沒收到又重送");
    for (const stale of [old, "", undefined, null, "x"]) {
      // undefined 直接傳，不讓工具代補
      await refused(k.run(r.iv, async (q) => (await import("../core/scores.ts")).saveDraft(q, r.iv, r.id, stale, k.items(r))), ["changed"], String(stale));
      await refused(k.run(r.iv, async (q) => (await import("../core/scores.ts")).submit(q, r.iv, r.id, stale, k.items(r))), ["changed"], String(stale));
    }
    assert.deepEqual(await k.plain(r, r.iv), first);
    await k.save(r, r.iv, k.items(r), mark);
    assert.deepEqual(await k.plain(r, r.iv), k.items(r));
  });

  test("還沒開始不能評分；結案後不能存也不能交；手動面試與不同意 AI 都照樣能打分", LIMIT, async () => {
    const c = await k.company(), early = await k.interview(c, { status: "planned" });
    await refused(k.save(early, c.iv, k.items(c)), ["not_started"]);
    await refused(k.submit(early, c.iv), ["not_started"]);
    const shut = await k.interview(c);
    await k.save(shut, c.iv, k.items(c));
    await k.close(shut);
    await refused(k.save(shut, c.iv, k.items(c, [1, 1, 1, 1])), ["candidate_closed"]);
    await refused(k.submit(shut, c.iv), ["candidate_closed"]);
    assert.deepEqual([await k.plain(shut, c.iv), (await k.mine(shut, c.iv)).filter((x) => x.submitted_at).length], [k.items(c), 0]);
    const manual = await k.interview(c, { mode: "manual", consent: [] });
    assert.deepEqual((await k.sheet(manual, c.iv)).lines, []);
    done(await k.submit(manual, c.iv));
    done(await k.submit(await k.interview(c, { consent: ["transcript"], status: "live" }), c.iv));
  });
});

describe("交分", () => {
  test("少一項就交不出去：指得出是哪一項，草稿不動，仍然看不到別人的", LIMIT, async () => {
    const r = await k.ready();
    await k.put(r, r.peer, [2, 2, 2, 2]);
    const kept = k.items(r, [1, 1, 1, 1]).slice(0, 1);
    await k.save(r, r.iv, kept);
    for (const list of [k.items(r).slice(0, 3), []]) {
      const got = await k.submit(r, r.iv, list);
      assert.ok(!got.ok && /[一-鿿]/.test(got.message));
      assert.deepEqual(got.problems.map((p) => p.skill_id), r.skills.slice(list.length));
      assert.ok(got.problems.every((p) => /[一-鿿]/.test(p.message)));
    }
    await explained(k.submit(r, r.iv, [...k.items(r).slice(0, 3), { skill_id: r.skills[3]!, reason: "沒選分數" } as Item]).then((x) => { if (!x.ok) throw Object.assign(new Error("refused"), { code: "P0001" }); }));
    assert.deepEqual(await k.plain(r, r.iv), kept);
    assert.equal((await k.sheet(r, r.iv)).rest, null);
  });

  test("一起交出，證據不足也算；同一份重送回同樣的時間，不會多一份", LIMIT, async () => {
    const r = await k.ready(), list = k.items(r, [3, null, 1, 5]), { mark } = (await k.sheet(r, r.iv)).mine;
    const at = done(await k.submit(r, r.iv, list, mark));
    assert.deepEqual(done(await k.submit(r, r.iv, list, mark)), at);
    assert.deepEqual(done(await k.submit(r, r.iv, list)), at);
    const rows = await k.mine(r, r.iv);
    assert.deepEqual(rows.map(({ skill_id, score, reason }) => ({ skill_id, score, reason })), list);
    assert.ok(rows.every((x) => x.submitted_at!.getTime() === at.getTime()));
    assert.deepEqual((await k.sheet(r, r.iv)).mine.submitted_at, at);
  });

  test("交出後不能再改：存草稿、換內容再交都被拒絕，看過別人的分數也一樣", LIMIT, async () => {
    const r = await k.ready(), list = k.items(r);
    await k.put(r, r.peer, [2, 2, 2, 2]);
    done(await k.submit(r, r.iv, list));
    const { mark } = (await k.sheet(r, r.iv)).mine;
    for (const change of [{ ...list[0]!, score: 2 }, { ...list[0]!, score: null }, { ...list[0]!, reason: "事後改的" }]) {
      await refused(k.save(r, r.iv, [change], mark), ["already_submitted"]);
      await refused(k.submit(r, r.iv, [change, ...list.slice(1)], mark), ["already_submitted"]);
    }
    assert.deepEqual(await k.plain(r, r.iv), list);
  });

  test("只交自己的：別人的草稿不會跟著交出去", LIMIT, async () => {
    const r = await k.ready();
    await k.put(r, r.peer, [2, 2, 2, 2], false);
    done(await k.submit(r, r.iv));
    assert.ok((await k.mine(r, r.peer)).every((x) => x.submitted_at === null));
    assert.equal((await k.sheet(r, r.peer)).mine.progress, "draft");
  });
});
