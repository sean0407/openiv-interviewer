// 獨立審查找到的問題，每一個都留一條回歸檢查。約定在 tests/scores-kit.ts 與 CONTRACT.md「評分」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { messageOf } from "../core/errors.ts";
import type { ScoreReply } from "../core/scores.ts";
import { done, LIMIT, outcome, QUOTES, refused, reply, scoreKit, TALK, type Talk, withheld } from "./scores-kit.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = scoreKit(() => on);
type Quote = { line: number; text: string };
/** 每一項都給同樣的引用。 */
const all = (quotes: Quote[], score: number | null = 2, reason = "講得籠統。"): ScoreReply => ({ scores: [1, 2, 3, 4].map((skill) => ({ skill, score, reason, quotes })) });
const first = (quotes: Quote[]): ScoreReply => { const x = reply(); x.scores[0]!.quotes = quotes; return x; };
const said = (list: string[]): Talk => list.map((text) => ["candidate", text]);

/** 應徵者說到自己的私事：整句不送。前三句是審查重現過的。 */
const PRIVATE = [
  "我懷孕五個月了，每週抽盤二十個品項。", "我今年五十八歲，有兩個小孩，私下問原因，幫他換了班。", "我有憂鬱症，所以尖峰多排兩個人。", "我懷孕五個月了，家裡還有兩個小孩。",
  "我今年二十六歲。", "我今年 54 歲，做門市二十年。", "我是男生，當兵退伍後就開始做這一行。", "我是女生，學校畢業後就開始做這一行。",
  "我單身，沒有小孩。", "我結婚了，有兩個還在念幼兒園的小孩。", "我太太在家帶小孩。", "我剛休完產假，小孩六個月大。", "我去年離婚，現在一個人住。", "我是單親媽媽，晚上要接小孩。", "我正在備孕。",
  "我有糖尿病，要定期回診。", "我領有身心障礙手冊。", "我是基督徒，星期天要去教會。", "我吃素是因為我信佛教。", "我是民進黨黨員。", "我上次投給國民黨。",
  "我是客家人，老家在苗栗。", "我是原住民。", "我是屏東人。", "我是同志，跟男朋友住在一起。",
  "我三十五了，還是想做門市。", "小朋友剛上小一，早上我要送他。", "我媽媽身體不好要我照顧。", "我自己帶兩個，晚上比較不方便。"
];
/** 字很像，說的是工作：要照常送。 */
const WORK = [
  "我在健康食品門市做了三年，負責進貨和陳列。", "我負責帶小孩客群的產品，把玩具移到入口。", "我們的客人多半是帶小孩的媽媽，我把推車區加大。", "有位懷孕的客人站不住，我搬椅子給她坐。",
  "我把會員按年齡層分三組，各寄不同的優惠。", "我負責婚禮用品的檔期，提前兩個月備貨。", "我負責血壓計和保健食品的庫存。", "我處理過選舉期間的布條訂單，三天內交貨。",
  "有個同事請產假，我把她的班分給三個人。", "我用性別和年齡分析來客，調整了陳列。", "有個新人的爸爸生病，我幫他調了班。", "我教新人怎麼介紹嬰兒奶粉的成分。",
  "我遇過食物過敏的客人，會先確認成分。", "我以前是台中人氣門市的店員。", "我們太太客人很多，我會先放花色。"
];

describe("私人事項不送給 AI", () => {
  test("應徵者說到自己私事的那一句整句不送，工作內容照送；看得出擋了幾句", LIMIT, async () => {
    const r = await k.ready({ talk: [...said(PRIVATE), ...said(WORK), ["interviewer", "我懷孕的時候也是這樣排班。"]] });
    const b = k.bot(() => all([{ line: PRIVATE.length + 1, text: "負責進貨和陳列" }]));
    await k.ask(r, r.lead, b);
    const sent = b.calls[0]!.material.map((m) => m.text);
    assert.deepEqual(PRIVATE.filter((x) => sent.includes(x)), [], "這些不該送出");
    assert.ok(!/懷孕五個月|憂鬱症|五十八歲|糖尿病|佛教/.test(JSON.stringify(b.calls[0]!.material)), "也不能改放到別的地方");
    assert.deepEqual(WORK.filter((x) => !sent.includes(x)), [], "這些是工作內容，不該擋");
    assert.equal(withheld(await k.sheet(r, r.lead)), PRIVATE.length);
  });

  test("擋了幾句：還沒請 AI 就看得到，只算應徵者和不確定的，改說話者後跟著變；沒有就是 0；還沒交分的人看不到", LIMIT, async () => {
    const c = await k.company(), r = await k.interview(c, { talk: [...TALK, ["candidate", PRIVATE[0]!], ["unknown", PRIVATE[2]!]] });
    const count = async () => withheld(await k.sheet(r, r.lead));
    assert.equal(await count(), 2);
    await k.speaker(r, 11, "candidate");
    assert.equal(await count(), 2);
    await k.speaker(r, 10, "interviewer");
    assert.equal(await count(), 1);
    assert.equal(withheld(await k.sheet(await k.interview(c), c.lead)), 0);
    const own = await k.sheet(r, r.iv);
    assert.ok(own.rest === null && !JSON.stringify(own).includes("withheld"));
  });

  const ASKS = ["你懷孕了嗎？", "你結婚了嗎？", "你有小孩嗎？", "你今年幾歲？", "你信什麼教？", "你是哪裡人？", "你的身體狀況怎麼樣，有沒有慢性病？", "你支持哪個政黨？"];
  const FINE = ["你們門市怎麼服務帶小孩的客人？", "你怎麼處理懷孕客人的需求？", "你怎麼跟不同年齡層的客人介紹產品？", "你在健康食品門市負責什麼？", "有同事請產假的時候，你怎麼排班？", "客人抱怨小孩哭鬧，你怎麼處理？"];
  test("面試官問到私人事項：那個問題和回答都不送，到下一個面試官句子才恢復；問工作的照送", LIMIT, async () => {
    const answers = (ask: string, i: number, tag: string): Talk => [["interviewer", ask], ["candidate", `對，${tag}第${i}個回答。`], ["unknown", `${tag}旁邊的人補充第${i}次。`], ["candidate", `${tag}第${i}次再補一句。`]];
    const r = await k.ready({ talk: [...ASKS.flatMap((x, i) => answers(x, i, "私事")), ...FINE.flatMap((x, i) => answers(x, i, "工作"))] });
    const b = k.bot(() => all([{ line: ASKS.length * 4 + 2, text: "工作第0個回答" }]));
    await k.ask(r, r.lead, b);
    const sent = b.calls[0]!.material.map((m) => m.text);
    assert.deepEqual(ASKS.filter((x) => sent.includes(x)), [], "這些問題不該送出");
    assert.deepEqual(sent.filter((x) => x.includes("私事")), [], "這些回答不該送出");
    assert.deepEqual(FINE.filter((x) => !sent.includes(x)), [], "這些是工作問題");
    assert.equal(sent.filter((x) => /^(?:對，)?工作/.test(x)).length, FINE.length * 3, "工作問題的回答都要送");
    assert.equal(withheld(await k.sheet(r, r.lead)), ASKS.length * 3, "只數回答，不數問題");
  });
  test("面試官的短應和不解除封鎖；短問句和下一個問題才解除", LIMIT, async () => {
    const talk: Talk = [["interviewer", "你結婚了嗎？"], ["interviewer", "嗯。"], ["candidate", "對，去年十月。"], ["interviewer", "好。"], ["candidate", "十月辦的，請了八天。"], ["interviewer", "了解"], ["candidate", "十月很忙。"],
      ["interviewer", "為什麼？"], ["candidate", "因為週年慶要多排兩個人。"], ["interviewer", "嗯。"], ["candidate", "我把班表提前兩週公布。"]];
    const r = await k.ready({ talk }), b = k.bot(() => all([{ line: 9, text: "週年慶要多排兩個人" }]));
    await k.ask(r, r.lead, b);
    const sent = b.calls[0]!.material.map((m) => m.text);
    assert.deepEqual(sent.filter((x) => /結婚|十月/.test(x)), []);
    for (const i of [7, 8, 10]) assert.ok(sent.includes(talk[i]![1]), talk[i]![1]);
    assert.equal(withheld(await k.sheet(r, r.lead)), 3);
  });
  test("被問到私事的回答不能當引用；只有這種回答時不送；不確定的句子提到私事也不送", LIMIT, async () => {
    const c = await k.company(), ask: Talk = [["interviewer", "你懷孕了嗎？"], ["candidate", "對，五個月了，下個月開始請假。"]];
    const r = await k.interview(c, { talk: [...ask, ...TALK.slice(2), ["unknown", PRIVATE[2]!]] }), b = k.bot(() => first([{ line: 2, text: "下個月開始請假" }]));
    const got = await k.ask(r, r.lead, b);
    assert.deepEqual([got[0]!.score, got[0]!.quotes, got[1]!.score], [null, [], 5]);
    assert.ok(!/懷孕|五個月|憂鬱症/.test(JSON.stringify(b.calls[0]!.material)));
    assert.equal(withheld(await k.sheet(r, r.lead)), 2);
    const only = await k.interview(c, { talk: ask }), none = k.bot();
    await refused(k.ask(only, c.lead, none), ["no_candidate_words"]);
    assert.equal(none.calls.length, 0);
  });

  test("擋掉的句子不能當引用，猜中內容和行號也一樣；其他句子的行號不會跟著移動", LIMIT, async () => {
    const r = await k.ready({ talk: [["interviewer", "請自我介紹。"], ["candidate", PRIVATE[0]!], ...TALK.slice(2)] });
    const b = k.bot(() => first([{ line: 2, text: "每週抽盤二十個品項" }, { line: 2, text: "我懷孕五個月了" }])), got = await k.ask(r, r.lead, b);
    for (const line of [4, 6, 8]) assert.deepEqual(b.calls[0]!.material.find((m) => m.text === TALK[line - 1]![1])!.label.match(/\d+/g), [String(line)], "AI 看到的行號要和引用用的一樣");
    assert.deepEqual([got[0]!.score, got[0]!.reason, got[0]!.quotes], [null, "", []]);
    assert.deepEqual(got.slice(1).map((x) => x.quotes), [4, 6, 8].map((line, i) => [{ line_id: r.lines[line - 1], text: QUOTES[i + 1] }]));
  });
});

describe("沒有應徵者的話就不送", () => {
  const cases: [string, Talk][] = [["沒有一句標成應徵者", [["unknown", "我負責每週抽盤二十個品項。"], ["interviewer", "很好。"]]], ["應徵者的話全是私人事項", said(PRIVATE.slice(0, 3))], ["一句都沒有", []]];
  for (const [what, talk] of cases) test(`${what}：不送出、沒有費用、沒有存，說得出原因`, LIMIT, async () => {
    const r = await k.ready({ talk }), b = k.bot(() => all([], null));
    const code = await outcome(k.ask(r, r.lead, b));
    assert.deepEqual([b.calls.length, await k.spent(r), await k.machine(r)], [0, 0, []]);
    assert.equal(code, "no_candidate_words");
    assert.match(messageOf(code)!, /應徵者/);
    await refused(k.ask(r, r.iv, b), ["forbidden"], "還沒交分的人只知道沒有權限");
  });
  test("把說話者改正之後可以再請", LIMIT, async () => {
    const r = await k.ready({ talk: [["unknown", TALK[1]![1]]] }), b = k.bot(() => all([{ line: 1, text: QUOTES[0]! }]));
    await refused(k.ask(r, r.lead, b), ["no_candidate_words"]);
    await k.speaker(r, 1, "candidate");
    assert.deepEqual((await k.ask(r, r.lead, b)).map((x) => x.score), [2, 2, 2, 2]);
    assert.equal(b.calls.length, 1);
  });
});

describe("引用要夠長", () => {
  const talk: Talk = [["interviewer", "請說。"], ["candidate", TALK[1]![1]], ["candidate", "都是我排的。"], ["candidate", "店長都叫我林測試，我把班表重排。"]];
  const cases: [string, Quote, boolean][] = [
    ["5 個字", { line: 2, text: "同一批全部" }, false], ["6 個字", { line: 2, text: "同一批全部下" }, true], ["標點不算字數", { line: 2, text: "部下架，隔天" }, false], ["空白不算字數", { line: 2, text: "同 一 批 全 部" }, false],
    ["遮蔽標記不算字數", { line: 4, text: "我[姓名]，我把" }, false], ["原句很短，整句相同", { line: 3, text: "都是我排的。" }, true], ["原句很短，只引一部分", { line: 3, text: "我排的" }, false]
  ];
  for (const [what, quote, ok] of cases) test(`${what}：${ok ? "算數" : "不算"}`, LIMIT, async () => {
    const r = await k.ready({ talk });
    const x = reply(), good = { line: 2, text: "隔天打電話跟他說明原因" };
    for (const s of x.scores) s.quotes = [good];
    x.scores[0]!.quotes = [quote];
    const [got, other] = await k.ask(r, r.lead, k.bot(() => x));
    assert.deepEqual([got!.score, got!.quotes], ok ? [4, [{ line_id: r.lines[quote.line - 1], text: quote.text }]] : [null, []]);
    assert.equal(other!.score, 5);
  });
});

describe("沒有一項有原話，就是 AI 沒完成", () => {
  const cases: [string, ScoreReply][] = [["全部說證據不足", all([], null)], ["引用全是編的", all([{ line: 2, text: "我得過全國服務冠軍" }])], ["引用全是面試官的話", all([{ line: 3, text: "你的班表做得很好" }])], ["理由全是替人決定", all([{ line: 2, text: QUOTES[0]! }], 5, "建議錄用。")]];
  for (const [what, bad] of cases) test(`${what}：不存，可以再試`, LIMIT, async () => {
    const r = await k.ready();
    await refused(k.ask(r, r.lead, k.bot(() => bad)), ["ai_failed"]);
    assert.deepEqual(await k.machine(r), []);
    assert.deepEqual((await k.ask(r, r.lead)).map((x) => x.score), [4, 5, 3, 4]);
  });
});

describe("AI 不替人決定", () => {
  /** 一場四項，每一項放一句，回傳各項的理由。 */
  const reasons = async (list: string[]) => {
    const c = await k.company(), out: string[] = [];
    for (let i = 0; i < list.length; i += 4) {
      const r = await k.interview(c), x = reply();
      list.slice(i, i + 4).forEach((s, n) => { x.scores[n]!.reason = s; });
      out.push(...(await k.ask(r, r.lead, k.bot(() => x))).map((y) => y.reason).slice(0, list.length - i));
    }
    return out;
  };
  const DECIDES = ["建議公司錄用。", "值得錄取。", "不適合錄用。", "不予錄用。", "適合聘用。", "建議淘汰。", "推薦此應徵者。", // 審查列出漏掉的七種
    "建議進入下一關並錄用此人。", "可以考慮聘僱。", "推薦該應徵者。", "推薦此人。", "很推薦他。", "推薦她擔任店長。", "是值得推薦的人選。", "整體有條理，建議錄取。",
    "建議僱用。", "建議雇用此人。", "可以任用。", "建議進複試。", "建議進入下一關。", "值得推薦。"];
  test("替人決定要不要錄用、進下一關的句子整句刪掉，前後照留", LIMIT, async () => {
    assert.deepEqual(await reasons(DECIDES.map((s) => `說得出具體做法。${s}數字也對得上。`)), DECIDES.map(() => "說得出具體做法。數字也對得上。"));
  });
  test("推薦的是產品、淘汰的是商品、談的是流程，不刪", LIMIT, async () => {
    const fine = ["應徵者推薦產品給客人，並說明差異。", "他會主動推薦客人合適的尺寸。", "先問需求再推薦商品，成交率提高。", "說得出推薦搭配的理由。", "他每週淘汰滯銷品。", "說得出淘汰過期品的步驟。", "把錄取流程縮短三天。"];
    assert.deepEqual(await reasons(fine), fine);
  });
  test("刪完沒有理由、或本來就沒有理由的那一項，不給分", LIMIT, async () => {
    const r = await k.ready(), x = reply();
    x.scores[0]!.reason = "建議公司錄用。值得錄取。";
    x.scores[1]!.reason = " \n";
    const got = await k.ask(r, r.lead, k.bot(() => x));
    assert.deepEqual(got.map((y) => [y.score, y.reason, y.quotes.length]), [[null, "", 0], [null, "", 0], [3, "理由3", 1], [4, "理由4", 1]]);
  });
});

test("別人還沒交的分數：負責人與管理員都只看得到還沒交分，拿到的資料裡沒有內容；交了就看得到", LIMIT, async () => {
  const c = await k.company(), r = await k.interview(c, { team: [c.iv, c.peer, c.admin] }), own = await k.interview(c, { team: [c.lead, c.peer] });
  await k.put(r, r.iv, [1, 1, null, 1], false, "還在想的理由");
  await k.put(r, r.peer, [2, 3, 4, 5], true, "交出的理由");
  await k.put(own, own.peer, [1, 1, 1, 1], false, "還在想的理由");
  done(await k.submit(r, r.admin));
  done(await k.submit(own, own.lead));
  for (const [x, who] of [[r, r.lead], [r, r.admin], [own, own.lead]] as const) assert.ok(!JSON.stringify(await k.sheet(x, who)).includes("還在想的理由"));
  const { others } = (await k.sheet(r, r.lead)).rest!, waiting = others.find((o) => o.account_id === r.iv.me)!;
  assert.deepEqual([waiting.submitted_at, waiting.scores], [null, []]);
  assert.deepEqual(others.find((o) => o.account_id === r.peer.me)!.scores.map((y) => y.score), [2, 3, 4, 5]);
  done(await k.submit(r, r.iv));
  assert.equal((await k.sheet(r, r.lead)).rest!.others.find((o) => o.account_id === r.iv.me)!.scores.length, 4);
});
