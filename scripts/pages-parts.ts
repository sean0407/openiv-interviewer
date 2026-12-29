// 把 tests/pages/ 分成幾份同時跑（CONTRACT.md「頁面測試」）。每一份各開一個網站，所以檔案之間不能互相依賴。
/** 在雲端量到的秒數（2026-12-29），只用來分得平均；差一點沒關係，不影響跑哪些。 */
const TOOK: Record<string, number> = {
  "agree.ts": 60, "ask.ts": 16, "before-open.ts": 72, "call-consent.ts": 12, "candidates-private.ts": 10, "candidates-review.ts": 42, "candidates-visit.ts": 31, "candidates.ts": 33,
  "closing.ts": 36, "company-join.ts": 12, "compare.ts": 45, "csp.ts": 53, "devices.ts": 12, "early.ts": 63, "form.ts": 18, "jobs-review.ts": 14, "jobs-standard.ts": 25, "jobs-wait.ts": 25,
  "kit.ts": 5, "kit2.ts": 8, "leave-parts.ts": 11, "leave.ts": 17, "live-call.ts": 121, "live-device.ts": 13, "live-login.ts": 21, "live-stop.ts": 12, "live.ts": 39, "menu.ts": 3, "ops.ts": 20,
  "pay.ts": 8, "public.ts": 2, "scores.ts": 33, "signup.ts": 69, "signup2-login.ts": 2, "signup3-after.ts": 45, "tax.ts": 8, "unsaved-app.ts": 8
};
/** 沒量過的新檔案先當作這麼久。scripts/pages.ts 開頭的主流程也算進第一份。 */
const NEW = 30, FLOW = 38;
/** kit2.ts 檢查 kit.ts 留下的東西有沒有清掉，拆開就沒有意義。 */
const TOGETHER = [["kit.ts", "kit2.ts"]];

/** 每個檔剛好在其中一份。同樣的檔案，每次、每台機器都分得一樣。 */
export function split(files: string[], count: number): string[][] {
  const tied = TOGETHER.map((g) => g.filter((f) => files.includes(f))).filter((g) => g[0]), alone = files.filter((f) => !tied.flat().includes(f)).map((f) => [f]);
  const took = (g: string[]) => g.reduce((n, f) => n + (TOOK[f] ?? NEW), 0), name = (g: string[]) => g[0]!;
  const parts = Array.from({ length: count }, (_, i) => ({ files: [] as string[], sum: i ? 0 : FLOW }));
  // 久的先放，每次放進目前最短的那一份
  for (const g of [...tied, ...alone].sort((a, b) => took(b) - took(a) || (name(a) < name(b) ? -1 : 1))) {
    const to = parts.reduce((a, b) => (b.sum < a.sum ? b : a));
    to.files.push(...g);
    to.sum += took(g);
  }
  return parts.map((p) => p.files.sort());
}
/** 「2/3」是三份裡的第二份；沒給就是全部、一份。寫錯就丟錯，不能悄悄少跑。 */
export function which(asked: string | undefined): { part: number; count: number } {
  if (asked === undefined) return { part: 1, count: 1 };
  const [, part, count] = (/^([1-9]\d?)\/([1-9]\d?)$/.exec(asked) ?? []).map(Number);
  if (!part || !count || part > count) throw new Error(`看不懂第幾份：${asked}（要像 2/3）`);
  return { part, count };
}
