// 真的模型可能在引用外面多包一層引號：那還是應徵者的原話，要算數。其他不算數的，包了引號一樣不算數。約定在 tests/scores-kit.ts。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import type { ScoreReply } from "../core/scores.ts";
import { LIMIT, QUOTES, reply, scoreKit, TALK, type Talk } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = scoreKit(() => on);
type Quote = { line: number; text: string };
const first = (quotes: Quote[]): ScoreReply => { const x = reply(); x.scores[0]!.quotes = quotes; return x; };
const HALF = QUOTES[0]!;
const PAIRS = ["「」", "『』", "“”", '""'];

describe("引用外面包了引號", () => {
  for (const [open, close] of PAIRS) test(`${open}${close}：每一項都算數，存的是拿掉引號的原話`, LIMIT, async () => {
    const r = await k.ready(), x = reply();
    for (const s of x.scores) for (const q of s.quotes) q.text = `${open}${q.text}${close}`;
    const got = await k.ask(r, r.lead, k.bot(() => x));
    assert.deepEqual(got.map((y) => [y.score, y.quotes]), [4, 5, 3, 4].map((n, i) => [n, [{ line_id: r.lines[i * 2 + 1], text: QUOTES[i] }]]));
    assert.deepEqual((await k.sheet(r, r.lead)).rest!.ai, got);
  });

  test("同一段有包和沒包只算一次；應徵者自己話裡的引號照原樣留著", LIMIT, async () => {
    const said = "「歡迎光臨，今天有特價」是我教新人說的第一句。";
    const r = await k.ready({ talk: [...TALK, ["candidate", said]] });
    const [x] = await k.ask(r, r.lead, k.bot(() => first([{ line: 2, text: HALF }, { line: 2, text: `「${HALF}」` }, { line: 10, text: "「歡迎光臨，今天有特價」" }])));
    assert.deepEqual(x!.quotes, [{ line_id: r.lines[1], text: HALF }, { line_id: r.lines[9], text: "「歡迎光臨，今天有特價」" }]);
  });
});

describe("只引用半句，前後多了原話沒有的標點", () => {
  const PART = ["把同一批全部下架", "尖峰多排兩個人", "每週抽盤二十個品項", "我私下問原因"];
  const shapes: [string, (q: string) => string][] = [
    ["後面補句號", (q) => `${q}。`], ["後面補刪節號", (q) => `${q}……`], ["前面補刪節號", (q) => `…${q}`], ["前後都補", (q) => `...${q}，`],
    ["引號外有句號", (q) => `「${q}」。`], ["引號內有句號", (q) => `「${q}。」`], ["引號內外都有", (q) => `「${q}！」。`]
  ];
  for (const [what, shape] of shapes) test(`${what}：每一項都算數，存的是原話那一段`, LIMIT, async () => {
    const r = await k.ready(), x = reply();
    for (const [i, s] of x.scores.entries()) s.quotes = [{ line: i * 2 + 2, text: shape(PART[i]!) }];
    const got = await k.ask(r, r.lead, k.bot(() => x));
    assert.deepEqual(got.map((y) => [y.score, y.quotes]), [4, 5, 3, 4].map((n, i) => [n, [{ line_id: r.lines[i * 2 + 1], text: PART[i] }]]));
    assert.deepEqual((await k.sheet(r, r.lead)).rest!.ai, got);
  });

  test("原話本來就有的標點照原樣留著", LIMIT, async () => {
    const r = await k.ready({ talk: [...TALK, ["candidate", "我教新人說「歡迎光臨，今天有特價」，他就會了。"]] });
    const [x] = await k.ask(r, r.lead, k.bot(() => first([{ line: 2, text: HALF }, { line: 10, text: "「歡迎光臨，今天有特價」。" }])));
    assert.deepEqual(x!.quotes.map((y) => y.text), [HALF, "「歡迎光臨，今天有特價」"]);
  });

  for (const [open, close] of PAIRS) test(`原話裡有引號，外面又包了${open}${close}：裡面的留著`, LIMIT, async () => {
    const said = `他說${open}不行${close}，我就照做了`, r = await k.ready({ talk: [...TALK, ["candidate", `${said}喔。`]] });
    const [x] = await k.ask(r, r.lead, k.bot(() => first([{ line: 10, text: `${open}${said}${close}。` }])));
    assert.deepEqual(x!.quotes.map((y) => y.text), [said]);
  });

  test("很長的標點不會卡住", LIMIT, async () => {
    const r = await k.ready(), from = Date.now();
    await k.ask(r, r.lead, k.bot(() => { const x = reply(); x.scores[0]!.quotes = [{ line: 2, text: `先${"。".repeat(60_000)}字` }]; return x; }));
    assert.ok(Date.now() - from < 3000);
  });

  for (const text of ["先道歉退費……隔天打電話跟他說明原因", "先道歉退費。再把同一批全部下架", "同一批全部。。。", "。"]) test(`中間改了標點、或拿掉標點後不夠長，還是不算：${text}`, LIMIT, async () => {
    const r = await k.ready(), got = await k.ask(r, r.lead, k.bot(() => first([{ line: 2, text }])));
    assert.deepEqual([got[0]!.score, got[0]!.quotes], [null, []]);
  });
});

describe("不算數的引用，包不包引號都不算", () => {
  const talk: Talk = [
    ...TALK, // 第 1 到 9 行
    ["candidate", "我懷孕五個月了，每天早上對一次帳。"], // 私事：整句不送
    ["candidate", "我每天早上都先開店。"], ["candidate", "對，我每天早上都先開店。"]
  ];
  const cases: [string, Quote][] = [
    ["只有面試官說過", { line: 3, text: "你的班表做得很好" }], ["面試官說的，行號指到應徵者", { line: 2, text: "你的班表做得很好" }],
    ["說話者不確定", { line: 9, text: "這個人很會帶團隊" }], ["沒有送出去的句子", { line: 10, text: "每天早上對一次帳" }], ["沒有送出去的句子，行號指到別句", { line: 2, text: "每天早上對一次帳" }],
    ["私人事項", { line: 10, text: "我懷孕五個月了" }], ["不是逐字", { line: 2, text: "把同一批都下架了" }], ["不到 6 個字", { line: 2, text: "同一批全部" }],
    ["行號不對，而且兩句應徵者的話裡都有", { line: 2, text: "我每天早上都先開店" }]
  ];
  for (const [what, { line, text }] of cases) for (const t of [text, `「${text}」`, `${text}。`]) test(`${what}：${t}`, LIMIT, async () => {
    const r = await k.ready({ talk });
    const got = await k.ask(r, r.lead, k.bot(() => first([{ line, text: t }])));
    assert.deepEqual(got.map((x) => x.score), [null, 5, 3, 4]);
    assert.deepEqual([got[0]!.reason, got[0]!.quotes], ["", []]);
  });
});
