// 結案頁共用的字。只放純文字的東西，瀏覽器也能用。
import type { Listed } from "../../core/closing.ts";

/** 2027-01-05 寫成 2027 年 1 月 5 日。 */
export const day = (d: string) => { const [y, m, n] = d.split("-").map(Number); return `${y} 年 ${m} 月 ${n} 日`; };
/** 同一個人只出現在一區：有刪除要求的一律在「要求刪除」。 */
export const GROUPS = ["要求刪除", "已停用", "等待處理", "還沒結案", "本人同意留用"] as const;
export const group = (p: Pick<Listed, "asked" | "status" | "kept">): (typeof GROUPS)[number] =>
  p.asked ? "要求刪除" : p.status === "disabled" ? "已停用" : p.status === "active" ? "還沒結案" : p.kept ? "本人同意留用" : "等待處理";
