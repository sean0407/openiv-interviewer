// 人在畫面上看不到、AI 卻讀得到的字元，送出前要拿掉：有人能把話藏在裡面，負責人勾選時看不出來。
// 送 AI 的一律在 core/ai.ts 過這一關；給人看過才送的（履歷）要先過，看到的才會是送出的。存著的原文不改。
// 拿掉之後，本來隔行的仍然隔行、本來有寬度的留一個空格，前後的字不會黏在一起。

/** 看不見的：格式字元、標籤字元、變體選擇符、填充字元、控制字元。 */
const UNSEEN = "\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Cc}\\p{Noncharacter_Code_Point}";
const PICTURE = "\\p{Extended_Pictographic}\\p{Emoji_Modifier}?[\\uFE0E\\uFE0F]?";
// 這些文字靠連接符決定字形，夾在兩個字母中間的一個要留
const JOINED = `(?![${UNSEEN}])[${["Arabic", "Syriac", "Mongolian", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala", "Khmer", "Myanmar"].map((s) => `\\p{Script_Extensions=${s}}`).join("")}]`;
// 英格蘭、蘇格蘭、威爾斯的旗子是黑旗加標籤字元，只認這三面
const FLAG = `\\u{1F3F4}(?:${["gbeng", "gbsct", "gbwls"].map((s) => [...s].map((c) => `\\u{${(0xe0000 + c.charCodeAt(0)).toString(16)}}`).join("")).join("|")})\\u{E007F}`;
/** 表情符號整組留著，裡面的連接符與變體選擇符是它的一部分。 */
const RULE = new RegExp(`(\\n|\\t|${FLAG}|[\\d#*]\\uFE0F\\u20E3|${PICTURE}(?:\\u200D${PICTURE}){0,8}|(?<=${JOINED})[\\u200C\\u200D](?=${JOINED}))|[${UNSEEN}]`, "gu");

export const visible = (text: string): string => text
  .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n")
  .replace(/[\u2800\u3164\uFFA0]/g, " ") // 有寬度的空白字，不算文字
  .replace(RULE, (_, keep?: string) => keep ?? "");

const BLANK = new RegExp(`[\\s\\u2800${UNSEEN}]`, "gu");
/** 只剩看得見的字，空白也不留。比對原句用：原文夾著看不見的字，也對得上。at 是每個字在原文的位置。 */
export function letters(text: string): { flat: string; at: number[] } {
  const at: number[] = [];
  let flat = "", from = 0;
  const take = (to: number) => { flat += text.slice(from, to); for (let i = from; i < to; i += 1) at.push(i); };
  for (const m of text.matchAll(BLANK)) { take(m.index); from = m.index + m[0].length; }
  take(text.length);
  return { flat, at };
}
