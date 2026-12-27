// 應徵者相關頁面共用的字與格式（負責人、管理員、應徵者頁都用）。只放純文字的東西，瀏覽器也能用。
export const STATUS = { active: "進行中", closed: "已結案", disabled: "已停用" } as const;
/** 顏色沿用職缺狀態的樣式。 */
export const TONE = { active: "open", closed: "closed", disabled: "closed" } as const;
export const ITEM = { transcript: "逐字稿", ai_score: "AI 輔助", keep: "結束後留用資料" } as const;

/** 台灣時間。自己組字，不同瀏覽器才會一樣。 */
export function when(at: Date, time = true) {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(at).map((p) => [p.type, p.value]));
  return `${part.year} 年 ${part.month} 月 ${part.day} 日${time ? ` ${part.hour}:${part.minute}` : ""}`;
}
/** @ 前後各自編碼：Email 裡的 ? 與 & 不能變成主旨或副本。 */
export function mailto(email: string) {
  const at = email.lastIndexOf("@");
  return `mailto:${encodeURIComponent(email.slice(0, at))}@${encodeURIComponent(email.slice(at + 1))}`;
}
/** 升級前的告知頁沒有聯絡 Email，先填了這種佔位的地址。 */
export const noContact = (email: string) => /\.invalid$/i.test(email);
