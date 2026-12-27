// candidates-live.ts 判斷「追問有沒有講到引用的事」的方法，不花錢先測好。
import assert from "node:assert/strict";
import { test } from "node:test";
import { about, ENGLISH, FACTS } from "./candidates-about.ts";

const LINES = ENGLISH.split("\n").slice(1).map((x) => x.replace(/^- /, "")); // 第一行是姓名
const [NIMBUS, MOVE, ONCALL, BOAT, REPORT] = LINES as [string, string, string, string, string];

/** 前兩條是真的模型寫的，曾被誤判成沒有講到。 */
const ENGLISH_ASKS: [ask: string, quote: string][] = [
  ["對帳服務從批次改成串流時，你本人負責哪些設計或實作？哪些部分是其他人做的？", MOVE],
  ["當時為什麼決定把對帳服務改成串流，而不是縮短批次間隔或優化原本的批次流程？", MOVE],
  ["從 6 小時降到 5 分鐘是怎麼量的？", MOVE],
  ["你帶 5 人輪流值班時，事故減少 40% 是跟哪段期間比？", ONCALL],
  ["這五位同事的工作你怎麼分配？", ONCALL],
  ["內部報表工具給 30 人使用，需求是誰提的？", REPORT],
  ["在 Nimbus Pay 擔任後端工程師時，你負責哪一塊？", NIMBUS],
  ["在 Paper Boat Studio 當初階工程師時，誰帶你？", BOAT]
];
/** 真的模型對中文履歷寫的。 */
const CHINESE_ASKS: [ask: string, quote: string][] = [
  ["新人三個月留任率從 60% 提高到 85%，這兩個數字是用哪些人、哪段期間算出來的？", "三個月留任率從 60% 提高到 85%"],
  ["協助導入電子交班時，你本人負責哪些工作？", "協助導入電子交班"],
  ["每班照顧 10 位住院病人時，遇到多位病人同時需要處理，你怎麼排定先後順序？", "每班照顧 10 位住院病人"],
  ["錯出率從 1.2% 降到 0.3%，你做了哪些改善？其中哪一項影響最大？", "錯出率從 1.2% 降到 0.3%"],
  ["撿貨時間縮短 25% 是怎麼量測的？比較的基準和期間是什麼？", "撿貨時間縮短 25%"]
];
/** 也是真的，但彼此共用「新人」「規劃」「人力」這種詞，字面比對分不出引用錯段，所以只查該過的會過。 */
const SHARED_WORDS: [ask: string, quote: string][] = [
  ["在你主導的新人訓練裡，哪個部分是你親自設計或調整的？", "主導新人訓練"],
  ["擔任夜班小組長帶領 6 位同事時，遇過最棘手的人力或協作狀況是什麼？", "帶領 6 位同事"],
  ["管理 15 人與兩個倉時，你怎麼分配自己和人力來兼顧兩邊的作業？", "管理 15 人與兩個倉"],
  ["規劃旺季 40 位臨時人力的排班時，你遇到最大的困難是什麼？怎麼處理？", "規劃旺季臨時人力 40 人的排班"],
  ["重新規劃儲位時，你是依據什麼來決定哪些品項放在哪裡？", "重新規劃儲位"]
];
const VAGUE = ["請多說一點", "你最大的優點是什麼？", "可以多介紹一下你自己嗎？", "這段經歷中你學到什麼？", "你在團隊裡負責什麼？", "這個服務或工具的成果如何？"];

test("英文履歷配中文追問：講到引用的那件事就過，引用成別行就不過", () => {
  for (const [ask, quote] of ENGLISH_ASKS)
    for (const line of LINES) assert.equal(about(ask, line), line === quote, `${ask}\n「${line}」`);
});

test("只引用一行裡的一段，也認得是哪一件事", () => {
  const ask = ENGLISH_ASKS[0]![0];
  assert.ok(about(ask, "Led migration of the reconciliation service from batch to streaming"));
  assert.ok(about(ask, "reconciliation service\n  from batch to streaming"));
  assert.ok(about("延遲是怎麼縮短的？", "cut delay from 6 hours to 5 minutes"));
  assert.ok(!about(ask, "reduced incidents by 40%"));
  assert.ok(!about(ask, "used by 30 people"));
});

test("數字一樣、講的不是同一件事，不算講到", () => {
  assert.ok(!about("你怎麼帶這 5 人的團隊？", MOVE));
  assert.ok(!about("延遲降到 5 分鐘是怎麼做到的？", ONCALL));
  assert.ok(!about("你怎麼管理 15 人？", ONCALL));
});

test("中文履歷：講到引用的那件事就過，引用成別段就不過", () => {
  for (const [ask, quote] of CHINESE_ASKS)
    for (const [, other] of CHINESE_ASKS) assert.equal(about(ask, other), other === quote, `${ask}\n「${other}」`);
  for (const [ask, quote] of SHARED_WORDS) assert.ok(about(ask, quote), `${ask}\n「${quote}」`);
});

test("空泛的追問，引用哪一段都不過", () => {
  for (const ask of VAGUE)
    for (const quote of [...LINES, ...[...CHINESE_ASKS, ...SHARED_WORDS].map(([, q]) => q), ""]) assert.ok(!about(ask, quote), `${ask}\n「${quote}」`);
});

test("英文履歷的每一行都剛好對到一件事", () => {
  assert.equal(LINES.length, FACTS.length);
  for (const line of LINES) assert.equal(FACTS.filter((x) => x.quote.test(line)).length, 1, line);
});
