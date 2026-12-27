// 追問有沒有講到引用的那件事。純函式，不連資料庫也不呼叫模型：candidates-live.ts 用它，candidates-about.test.ts 免費測它。

/** 虛構的英文履歷；改了內容，下面 FACTS 要跟著改（有測試看著）。 */
export const ENGLISH = `Test Lin
Backend Engineer, Nimbus Pay (fictional), 2020-2024
- Led migration of the reconciliation service from batch to streaming, cut delay from 6 hours to 5 minutes
- On-call lead for a team of five, reduced incidents by 40%
Junior Developer, Paper Boat Studio (fictional), 2018-2020
- Built the internal reporting tool used by 30 people`;

/**
 * 這份英文履歷的每一行各是一件事：quote 認出引用的是哪一件，ask 是追問講到它時會用的字（中文，或照抄的英文）。
 * 數字要連單位，不然「5 分鐘」和「5 人」會混在一起；「服務」「團隊」「工具」這種哪一件都能用的字不單獨算。
 */
export const FACTS: { quote: RegExp; ask: RegExp }[] = [
  { quote: /migration|reconciliation|batch|streaming|delay|6 hours|5 minutes/i,
    ask: /對帳|批次|串流|遷移|移轉|轉移|搬遷|延遲|(?<!\d)6\s*(?:個)?小時|六(?:個)?小時|(?<!\d)5\s*分鐘|(?<!十)五分鐘|migration|reconciliation|batch|streaming/i },
  { quote: /on-call|team of five|incidents|40%/i,
    ask: /值班|待命|輪值|事故|事件|異常|故障|(?<!\d)40\s*[%％]|四成|百分之四十|(?<!\d)5\s*(?:個)?[人位名]|(?<!十)五(?:個)?[人位名]|on-?call|incident/i },
  { quote: /reporting tool|internal|30 people/i,
    ask: /報表|報告(?:工具|系統)|內部.{0,4}(?:工具|系統)|(?<!\d)30\s*(?:多|幾)?(?:個)?[人位名]|三十(?:多|幾)?(?:個)?[人位名]|reporting/i },
  { quote: /backend engineer|nimbus|2020-2024/i, ask: /後端|nimbus|2024|backend/i },
  { quote: /junior developer|paper boat|2018-2020/i, ask: /初階|初級|資淺|paper boat|2018|junior/i }
];

/** 虛字：「留任率從」和「錯出率從」共用「率從」，不代表講的是同一件事。 */
const EMPTY = /[從到的是了在和與你]/gu;

/** 引用英文履歷時看是不是同一件事；其他的看有沒有共用一個數字、英文字或兩個連續的中文字（不含虛字）。 */
export function about(ask: string, quote: string) {
  const cited = FACTS.filter((x) => !/\p{Script=Han}/u.test(quote) && x.quote.test(quote.replace(/\s+/g, " ")));
  if (cited.length) return cited.some((x) => x.ask.test(ask));
  const parts = (s: string) => {
    const han = [...s.replace(EMPTY, " ").matchAll(/\p{Script=Han}+/gu)].flatMap(([w]) => [...w].slice(1).map((x, i) => [...w][i]! + x));
    return new Set([...han, ...(s.toLowerCase().match(/[a-z]{4,}|\d+(?:\.\d+)?/g) ?? [])]);
  };
  const has = parts(quote);
  return [...parts(ask)].some((p) => has.has(p));
}
