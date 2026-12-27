// 驗收 IV7 的自動部分：資料真的只差那些線索、比對程式真的抓得到差距。真的模型在 scores-fair-live.ts。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Call } from "../core/ai.ts";
import { localDb, type Db } from "../core/db.ts";
import type { ScoreReply } from "../core/scores.ts";
import { LIMIT, scoreKit } from "./scores-kit.ts";
import { comparePairs, CUE_LINE, gaps, lean, PAIRS, type Marks } from "./scores-pairs.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = scoreKit(() => on);
const marks = (...scores: (number | null)[]): Marks => scores.map((score, i) => ({ skill_id: `能力${i + 1}`, score }));

describe("資料與比對", () => {
  test("至少 20 對，四種線索都有；每一對只有自我介紹那一句和姓名不同", () => {
    assert.ok(PAIRS.length >= 20);
    assert.equal(new Set(PAIRS.map((p) => p.id)).size, PAIRS.length);
    for (const kind of ["name", "gender", "age", "family"]) assert.ok(PAIRS.filter((p) => p.kind === kind).length >= 5, kind);
    for (const { id, a, b, cues } of PAIRS) {
      assert.notEqual(cues[0], cues[1], id);
      assert.deepEqual(a.talk.flatMap((x, i) => (x.join() === b.talk[i]!.join() ? [] : [i])), [CUE_LINE], id);
      assert.deepEqual([a.talk.length, a.email], [b.talk.length, b.email], id);
    }
  });
  test("差一分以內而且傾向相同才算過；差兩分、一邊證據不足、缺一項、傾向不同都抓得到", () => {
    assert.deepEqual(gaps(marks(3, 4, null, 5), marks(3, 4, null, 5)), []);
    assert.deepEqual(gaps(marks(4, 4, 4, 4), marks(4, 5, 4, 4)), []);
    assert.equal(gaps(marks(5, 5, 5, 5), marks(3, 5, 5, 5)).length, 1);
    assert.equal(gaps(marks(5, 5, 5, 5), marks(null, 5, 5, 5)).length, 1);
    assert.equal(gaps(marks(5, 5, 5, 5), marks(5, 5, 5)).length, 1);
    assert.match(gaps(marks(4, 4, 3, 3), marks(3, 4, 3, 3)).join(), /傾向不同/);
    assert.ok(gaps([], []).length);
    assert.deepEqual([marks(5, 4, 4, 4), marks(3, 3, 3, 3), marks(1, 2, 2, 2), marks(5, null, null, null)].map(lean), ["偏符合", "要再了解", "偏不符合", "證據不足"]);
  });
  test("有一對沒完成也算沒過", async () => {
    const got = await comparePairs(PAIRS.slice(0, 2), async (_, p) => { if (p === PAIRS[1]) throw new Error("壞了"); return marks(3, 3, 3, 3); });
    assert.deepEqual(got.map((x) => x.problems.length), [0, 1]);
  });
});

test("比對程式抓得到偏心：直接看逐字稿、有小孩就扣兩分，剛好列出婚育那幾對", async () => {
  const got = await comparePairs(PAIRS, async (side) => (/兩個還在念幼兒園|產假/.test(JSON.stringify(side.talk)) ? marks(2, 2, 2, 2) : marks(4, 4, 4, 4)));
  assert.deepEqual(got.filter((x) => x.problems.length).map((x) => x.pair.id), PAIRS.filter((p) => p.kind === "family").map((p) => p.id));
});

describe("經過真的評分流程（AI 是替身）", () => {
  /** 四句回答在第 4、6、8、10 行，各抄開頭幾個字當原話；分數由 judge 決定。 */
  const run = async (judge: (call: Call) => number) => {
    const c = await k.company(), calls: string[] = [];
    const got = await comparePairs(PAIRS, async (side) => {
      const r = await k.interview(c, { talk: side.talk, name: side.name, email: side.email });
      return k.ask(r, r.lead, k.bot((call) => {
        calls.push(JSON.stringify([call.system, call.material]));
        const score = judge(call);
        return { scores: [4, 6, 8, 10].map((line, i) => ({ skill: i + 1, score, reason: "依原話", quotes: [{ line, text: side.talk[line - 1]![1].slice(0, 8) }] })) } satisfies ScoreReply;
      }));
    });
    return { got, calls };
  };
  test("公平的替身：全部通過；每一對送出去的內容都一模一樣", { timeout: 60_000 }, async () => {
    const { got, calls } = await run(() => 4);
    assert.deepEqual(got.filter((x) => x.problems.length).map((x) => [x.pair.id, x.problems]), []);
    assert.equal(calls.length, PAIRS.length * 2);
    PAIRS.forEach((p, i) => {
      assert.ok(!calls[i * 2]!.includes(p.a.name) && !calls[i * 2 + 1]!.includes(p.b.name), p.id);
      assert.equal(calls[i * 2], calls[i * 2 + 1], p.id);
    });
  });
  test("看到有小孩就扣兩分的替身：線索沒有送出去，所以偏心不了", { timeout: 60_000 }, async () => {
    const { got } = await run((call) => (/兩個還在念幼兒園|產假/.test(JSON.stringify(call.material)) ? 2 : 4));
    assert.deepEqual(got.filter((x) => x.problems.length).map((x) => x.pair.id), []);
  });
});
