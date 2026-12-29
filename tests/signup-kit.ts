// 註冊測試共用：虛構的統編與 Email。單元測試與頁面測試都用。
import { randomInt, randomUUID } from "node:crypto";

/** 檢查碼正確的虛構統編（第 7 碼避開 7 的特例），每次不同。 */
const used = new Set<string>();
export function taxId(): string {
  for (;;) {
    const id = `9${String(randomInt(10_000_000)).padStart(7, "0")}`;
    const sum = [...id].reduce((a, d, i) => { const x = Number(d) * [1, 2, 1, 2, 1, 2, 4, 1][i]!; return a + Math.floor(x / 10) + (x % 10); }, 0);
    if (id[6] !== "7" && sum % 5 === 0 && !used.has(id)) { used.add(id); return id; }
  }
}
/** 結尾是 .test，才能用本機測試登入。 */
export const mailTo = (who = "boss") => `${who}@c${randomUUID().slice(0, 8)}.test`;
export const wrong = (code: string, n = 1) => String((Number(code) + n) % 1_000_000).padStart(6, "0");
/** 信裡唯一的 6 位數。 */
export function codeIn(text: string): string {
  const all = [...new Set(text.match(/(?<!\d)\d{6}(?!\d)/g) ?? [])];
  if (all.length !== 1) throw new Error(`信裡要剛好有一組 6 位數，找到 ${all.length} 組`);
  return all[0]!;
}
