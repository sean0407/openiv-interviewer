// 驗收 IV10：同一職缺並排比較 10 位；分數對得回原話；標準版本不同看得出來；沒交、證據不足、引用已變動都不是 0 分。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { compare, type Comparison } from "../core/decisions.ts";
import { DECIDES, decisionKit, onlyKnown } from "./decisions-kit.ts";
import { done, LIMIT, QUOTES, refused, SKILLS } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = decisionKit(() => on);
const one = (x: Comparison, candidate: string) => { const c = x.candidates.find((y) => y.id === candidate); assert.ok(c, "少了這位應徵者"); return c; };
const points = (list: { score: number | null }[]) => list.map((x) => x.score);

describe("比較", () => {
  test("10 位並排：每個人的分數都對得上，照加入的先後；分數怎麼變順序都不變", { timeout: 60_000 }, async () => {
    const c = await k.company(), rooms = [];
    for (let i = 0; i < 10; i++) {
      const r = await k.interview(c, { name: `應徵者${9 - i}號`, talk: [] });
      await k.put(r, r.iv, [1 + (i % 5), 5 - (i % 5), null, 3], true, `理由${i}-`);
      rooms.push(r);
    }
    await k.joined(rooms.map((r) => r.candidate));
    const x = await k.compare(c.lead, c.job);
    onlyKnown(x);
    assert.deepEqual(x.job, { id: c.job, title: "門市主管" });
    assert.deepEqual(x.candidates.map((y) => [y.id, y.name]), rooms.map((r, i) => [r.candidate, `應徵者${9 - i}號`]));
    assert.deepEqual(x.all.map((y) => y.id), rooms.map((r) => r.candidate));
    assert.deepEqual(x.standards, [{ id: c.standard, version: 1, skills: c.skills.map((id, i) => ({ id, name: SKILLS[i] })) }]);
    for (const [i, r] of rooms.entries()) {
      const { interviews } = one(x, r.candidate), iv = interviews[0]!.people.find((p) => p.account_id === r.iv.me)!;
      assert.deepEqual([interviews.length, interviews[0]!.id, interviews[0]!.standard_id, interviews[0]!.waiting], [1, r.id, c.standard, false]);
      assert.deepEqual(iv.scores, k.items(r, [1 + (i % 5), 5 - (i % 5), null, 3], `理由${i}-`));
      assert.equal(iv.name, "面試官");
    }
    assert.doesNotMatch(JSON.stringify(x), DECIDES);
    await k.put(rooms[9]!, c.peer, [5, 5, 5, 5]);
    await k.decide(rooms[9]!, c.lead, { decision: "hire" });
    const y = await k.compare(c.lead, c.job);
    assert.deepEqual(y.candidates.map((z) => z.id), x.candidates.map((z) => z.id));
    assert.equal(one(y, rooms[9]!.candidate).latest!.decision, "hire");
  });

  test("沒交分、只有草稿、還沒寫：都標成還沒交，內容不在資料裡；證據不足是 null，不是 0", LIMIT, async () => {
    const c = await k.company(), third = await k.person(c, "還沒寫的人"), r = await k.interview(c, { team: [c.iv, c.peer, third] });
    await k.put(r, r.iv, [null, null, 2, 3]);
    await k.put(r, r.peer, [1, 1, 1, 1], false, "祕密草稿");
    const x = await k.compare(c.lead, c.job), [met] = one(x, r.candidate).interviews;
    const by = (me: string) => met!.people.find((p) => p.account_id === me)!;
    assert.deepEqual(points(by(r.iv.me).scores), [null, null, 2, 3]);
    assert.ok(by(r.iv.me).submitted_at instanceof Date);
    for (const me of [r.peer.me, third.me]) assert.deepEqual([by(me).submitted_at, by(me).scores], [null, []]);
    assert.deepEqual([met!.people.length, met!.ai], [3, []]);
    assert.ok(!JSON.stringify(x).includes("祕密草稿"));
  });

  test("AI 分數帶著引用，指得到這一場應徵者說的那一句；引用變了就沒有分數", LIMIT, async () => {
    const r = await k.ready();
    await k.quoted(r);
    const ai = async () => one(await k.compare(r.lead, r.job), r.candidate).interviews[0]!.ai;
    const list = await ai(), { lines } = await k.sheet(r, r.lead);
    assert.deepEqual(points(list), [5, 4, 3, null]);
    for (const [i, a] of list.slice(0, 3).entries()) {
      assert.deepEqual(a.quotes, [{ line_id: r.lines[i * 2 + 1], text: QUOTES[i] }]);
      const said = lines.find((l) => l.id === a.quotes[0]!.line_id)!;
      assert.ok(said.speaker === "candidate" && said.text.includes(a.quotes[0]!.text));
    }
    await k.speaker(r, 2, "interviewer");
    const [moved, kept] = await ai();
    assert.deepEqual([moved!.moved, moved!.score, moved!.reason, moved!.quotes], [true, null, "", []]);
    assert.deepEqual([kept!.moved, kept!.score], [false, 4]);
  });

  test("標準版本不同：每一場標明用哪一版，兩版的能力分開列", LIMIT, async () => {
    const c = await k.company(), v2 = await k.version(c, 2, [...SKILLS.slice(0, 3), "數字分析"]);
    const a = await k.interview(c, { name: "舊版" }), b = await k.interview(v2, { name: "新版" }), again = await k.another(a, v2);
    await k.put(a, a.iv, [1, 2, 3, 4]);
    await k.put(b, b.iv, [5, 5, 5, 5]);
    await k.put(again, a.iv, [2, 2, 2, 2]);
    const x = await k.compare(c.lead, c.job);
    onlyKnown(x);
    assert.deepEqual(x.standards.map((s) => [s.version, s.skills.map((y) => y.id)]), [[1, c.skills], [2, v2.skills]]);
    assert.deepEqual(one(x, a.candidate).interviews.map((m) => m.standard_id), [c.standard, v2.standard]);
    assert.deepEqual(one(x, b.candidate).interviews.map((m) => m.standard_id), [v2.standard]);
    for (const p of x.candidates) for (const m of p.interviews) for (const s of m.people.flatMap((y) => y.scores)) assert.ok((m.standard_id === c.standard ? c : v2).skills.includes(s.skill_id));
    assert.deepEqual((await k.compare(c.lead, c.job, [b.candidate])).standards.map((s) => s.version), [2], "只列選到的人用過的版本");
  });

  test("還沒開始與取消的面試不列；沒面試過的人也看得到", LIMIT, async () => {
    const c = await k.company(), planned = await k.interview(c, { status: "planned" }), cancelled = await k.interview(c, { status: "planned" }), bare = await k.f.candidate(c.tenant, c.job, "還沒面試");
    await k.sys("update iv.interviews set status = 'ended' where id = $1", [cancelled.id]);
    const x = await k.compare(c.lead, c.job);
    for (const id of [planned.candidate, cancelled.candidate, bare]) assert.deepEqual(one(x, id).interviews, []);
    assert.deepEqual(x.standards, []);
  });

  test("沒有個人資料：Email、履歷、同意、要求都不在資料裡", LIMIT, async () => {
    const r = await k.ready({ email: "private.mail@example.com" });
    await k.f.resume(r.tenant, r.candidate, "祕密履歷：四十二歲，已婚");
    await k.f.add("requests", { tenant_id: r.tenant, candidate_id: r.candidate, kind: "correct", body: "祕密要求" });
    const x = await k.compare(r.lead, r.job), raw = JSON.stringify(x);
    onlyKnown(x);
    for (const secret of ["private.mail", "祕密履歷", "已婚", "祕密要求", "transcript"]) assert.ok(!raw.includes(secret), secret);
  });
});

describe("選哪幾位", () => {
  test("沒選是前 10 位；最多 10 位；順序照加入的先後；結案和停用的不能選", { timeout: 60_000 }, async () => {
    const c = await k.company(), ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await k.f.candidate(c.tenant, c.job, `第${i}位`));
    await k.joined(ids);
    const got = async (list?: unknown) => (await k.compare(c.lead, c.job, list)).candidates.map((x) => x.id);
    assert.deepEqual(await got(), ids.slice(0, 10));
    assert.deepEqual((await k.compare(c.lead, c.job)).all.map((x) => x.id), ids);
    assert.deepEqual(await got([ids[11], ids[2], ids[11]]), [ids[2], ids[11]]);
    assert.deepEqual(await got([...ids.slice(2), ids[2]]), ids.slice(2));
    await refused(got(ids.slice(0, 11)), ["too_many_compared"]);
    for (const [i, status] of ["disabled", "closed"].entries()) {
      await k.sys("update iv.candidates set status = $2 where id = $1", [ids[i], status]);
      await refused(got([ids[i], ids[5]]), ["not_found"], status);
    }
    assert.deepEqual(await got(), ids.slice(2));
    assert.deepEqual((await k.compare(c.lead, c.job)).all.map((x) => x.id), ids.slice(2));
  });

  test("超過 10 位，或只要名單（空陣列）：不去查分數", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c), ids = [r.candidate];
    await k.put(r, r.iv, [1, 2, 3, 4]);
    for (let i = 0; i < 10; i++) ids.push(await k.f.candidate(c.tenant, c.job, `第${i}位`));
    await k.joined(ids);
    const seen: string[] = [], look = (list?: unknown) => { seen.length = 0; return k.run(c.lead, (q) => compare((sql, params) => { seen.push(sql); return q(sql, params); }, c.job, list)); };
    const scores = () => seen.filter((sql) => /\biv\.(?:ai_)?scores\b/.test(sql)).length;
    await look([r.candidate]);
    assert.ok(scores() > 0, "這個檢查看不到查分數的地方");
    await refused(look(ids), ["too_many_compared"]);
    assert.equal(scores(), 0);
    const x = await look([]);
    assert.equal(scores(), 0);
    assert.deepEqual([x.candidates, x.standards, x.all.map((y) => y.id)], [[], [], ids]);
  });

  test("混進別的職缺、別家公司、亂打的 id：整批拒絕", LIMIT, async () => {
    const r = await k.ready(), far = await k.ready(), other = await k.f.candidate(r.tenant, r.job2, "別的職缺");
    // 兩個職缺都負責也不能混在一起比
    await k.run(r.other, (q) => q("insert into iv.job_members (tenant_id, job_id, account_id, lead) values ($1, $2, $3, true)", [r.tenant, r.job2, r.lead.me]));
    assert.deepEqual((await k.compare(r.lead, r.job2)).candidates.map((x) => x.id), [other]);
    for (const bad of [other, far.candidate, randomUUID(), "x' or 1=1", "", null, { id: r.candidate }]) await refused(k.compare(r.lead, r.job, [r.candidate, bad]), ["not_found"], String(bad));
  });
});

describe("不再進行的應徵者", () => {
  test("結案或停用、有決定紀錄的另外列；沒有紀錄的不列；都不進比較", LIMIT, async () => {
    const c = await k.company(), rooms = [];
    for (const name of ["結案有紀錄", "停用有紀錄", "結案沒紀錄", "停用沒紀錄", "進行中"]) {
      const r = await k.interview(c, { name, talk: [] });
      await k.put(r, r.iv, [1, 2, 3, 4]);
      if (!name.endsWith("沒紀錄")) await k.decide(r, c.lead, { reason: "不能出現的決定理由" });
      if (name !== "進行中") await k.sys("update iv.candidates set status = $2 where id = $1", [r.candidate, name.startsWith("結案") ? "closed" : "disabled"]);
      rooms.push(r);
    }
    const ids = rooms.map((r) => r.candidate);
    await k.joined(ids);
    const want = [{ id: ids[0], name: "結案有紀錄", status: "closed", locked: false }, { id: ids[1], name: "停用有紀錄", status: "disabled", locked: false }];
    for (const list of [undefined, [ids[4]], []]) {
      const x = await k.compare(c.lead, c.job, list);
      onlyKnown(x);
      assert.deepEqual(x.stopped, want);
      assert.deepEqual([x.all.map((y) => y.id), x.candidates.map((y) => y.id)], [[ids[4]], list?.length === 0 ? [] : [ids[4]]]);
    }
    await k.sys("update iv.candidates set status = 'closed' where id = $1", [ids[4]]);
    const x = await k.compare(c.lead, c.job);
    assert.deepEqual([x.all, x.candidates, x.standards, x.stopped.map((y) => y.id)], [[], [], [], [ids[0], ids[1], ids[4]]]);
    assert.ok(!JSON.stringify(x).includes("不能出現"));
  });

  test("自己還欠分的一律列成 locked：有沒有決定、別人何時決定，都看不出差別；交完分就照有沒有紀錄", LIMIT, async () => {
    const c = await k.company(), second = await k.person(c, "第二位負責人", true);
    const some = await k.interview(c, { name: "有紀錄", team: [c.lead], talk: [] }), none = await k.interview(c, { name: "沒紀錄", team: [c.lead], talk: [] });
    await k.joined([some.candidate, none.candidate]);
    const set = (status: string) => k.sys("update iv.candidates set status = $2 where id = any($1)", [[some.candidate, none.candidate], status]);
    for (const status of ["closed", "disabled"]) {
      await set(status);
      const before = await k.compare(c.lead, c.job);
      assert.deepEqual(before.stopped, [some, none].map((r, i) => ({ id: r.candidate, name: ["有紀錄", "沒紀錄"][i], status, locked: true })));
      await set("active");
      await k.decide(some, second, { decision: "no" });
      await set(status);
      assert.deepEqual(await k.compare(c.lead, c.job), before);
    }
    assert.deepEqual((await k.compare(second, c.job)).stopped.map((x) => [x.id, x.locked]), [[some.candidate, false]], "沒有被指派的負責人不欠分");
    await set("active");
    for (const r of [some, none]) done(await k.submit(r, c.lead));
    await set("closed");
    assert.deepEqual((await k.compare(c.lead, c.job)).stopped.map((x) => [x.id, x.locked]), [[some.candidate, false]]);
  });
});

describe("誰看得到比較", () => {
  test("只有這個職缺的負責人；其他人和不存在的職缺一樣是 not_found", LIMIT, async () => {
    const r = await k.ready(), far = await k.ready(), second = await k.person(r, "第二位負責人", true);
    done(await k.submit(r, r.iv));
    assert.equal((await k.compare(second, r.job)).candidates.length, 1);
    for (const who of [r.iv, r.peer, r.other, r.admin, far.lead, { me: far.lead.me, tenant: r.tenant }, { me: r.lead.me, tenant: far.tenant }, { me: null, tenant: null }]) {
      await refused(k.compare(who, r.job), ["not_found"]);
      await refused(k.compare(who, r.job, [r.candidate]), ["not_found"]);
    }
    for (const job of [randomUUID(), far.job, "", "x' or 1=1", null, undefined, [r.job]]) await refused(k.compare(r.lead, job), ["not_found"], String(job));
    await k.sys("update iv.memberships set can_hire = false where account_id = $1", [second.me]);
    await refused(k.compare(second, r.job), ["not_found"]);
  });

  test("同一位應徵者兩場，自己只交了一場：兩場的分數和決定都看不到，也看不出別人做了什麼；都交完才看得到", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.lead, c.iv] }), next = await k.another(r), second = await k.person(c, "第二位負責人", true);
    done(await k.submit(r, c.lead, k.items(r, [2, 3, 4, 5])));
    const before = await k.compare(c.lead, c.job), mine = one(before, r.candidate), log = await k.history(c.lead, r);
    assert.deepEqual([mine.locked, mine.latest, log.locked, log.decisions], [true, null, true, []]);
    assert.deepEqual(mine.interviews.map((m) => m.id).sort(), [r.id, next.id].sort());
    for (const m of mine.interviews) assert.deepEqual([m.waiting, m.people, m.ai], [true, [], []]);
    await k.put(r, r.iv, [1, 1, 1, 1], true, "祕密理由");
    await k.put(next, r.iv, [1, 1, 1, 1], true, "祕密理由");
    await k.quoted(r);
    await k.decide(r, second, { decision: "no", reason: "祕密的決定理由" });
    assert.deepEqual(await k.compare(c.lead, c.job), before);
    assert.deepEqual(await k.history(c.lead, r), log);
    await refused(k.decide(r, c.lead), ["own_scores_first"]);
    done(await k.submit(next, c.lead, k.items(next, [5, 5, 5, 5])));
    const after = one(await k.compare(c.lead, c.job), r.candidate);
    assert.deepEqual([after.locked, after.latest!.decision, after.interviews.map((m) => [m.waiting, m.people.length])], [false, "no", [[false, 2], [false, 2]]]);
    assert.equal(after.interviews.find((m) => m.id === r.id)!.ai.length, 4);
  });

  test("負責人自己還沒交分：那一場只說要先交，別人或 AI 打了分、有人做了決定都看不出來；交完全部看得到", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { team: [c.lead, c.iv] }), other = await k.interview(c), second = await k.person(c, "第二位負責人", true);
    await k.put(other, other.iv, [4, 4, 4, 4]);
    const before = await k.compare(c.lead, c.job), mine = one(before, r.candidate);
    assert.deepEqual([mine.locked, mine.latest, mine.interviews[0]!.waiting, mine.interviews[0]!.people, mine.interviews[0]!.ai], [true, null, true, [], []]);
    assert.deepEqual(points(one(before, other.candidate).interviews[0]!.people.find((p) => p.account_id === c.iv.me)!.scores), [4, 4, 4, 4], "別的應徵者不受影響");
    await k.put(r, r.iv, [1, 1, 1, 1], true, "祕密理由");
    await k.quoted(r);
    await k.decide(r, second, { decision: "no", reason: "祕密的決定理由" });
    assert.deepEqual(await k.compare(c.lead, c.job), before);
    done(await k.submit(r, c.lead, k.items(r, [2, 3, 4, 5])));
    const after = one(await k.compare(c.lead, c.job), r.candidate), [met] = after.interviews;
    assert.deepEqual([after.locked, after.latest!.decision, met!.waiting], [false, "no", false]);
    assert.deepEqual(met!.people.map((p) => [p.account_id, points(p.scores)]).sort(), [[c.lead.me, [2, 3, 4, 5]], [c.iv.me, [1, 1, 1, 1]]].sort());
    assert.deepEqual(points(met!.ai), [5, 4, 3, null]);
  });
});
