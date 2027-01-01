// 只給 scores-live.ts 與 scores-fair-live.ts 用：記下模型原本的回覆，沒過或引用對不上時印出來，才看得出真正的原因。
// 逐字稿全部虛構才可以印；產品的程式不能用這個檔。不印錯誤本身，也不碰金鑰。
import type { Ai } from "../core/ai.ts";
import { redact } from "../core/redact.ts";
import { visible } from "../core/visible.ts";
import type { Talk } from "./scores-kit.ts";

const flat = (s: string) => s.replace(/\s+/g, "");
type Who = { name: string; email: string };

/** 回覆的樣子不一定對，所以每一層都當作不知道。回傳每一筆引用對不對得上；odd 是有沒有任何一筆要更正或對不上。 */
export function explain(reply: unknown, talk: Talk, who: Who): { odd: boolean; notes: string[] } {
  const sent = talk.map(([, text]) => flat(redact(visible(text), who))), notes: string[] = [];
  let odd = false;
  const scores = (reply as { scores?: unknown } | null)?.scores;
  for (const x of Array.isArray(scores) ? scores : []) for (const y of Array.isArray(x?.quotes) ? x.quotes : []) {
    const text = flat(typeof y?.text === "string" ? y.text : ""), at = sent.flatMap((s, i) => (text && s.includes(text) ? [i + 1] : [])), there = at.includes(y?.line), ok = there && talk[y.line - 1]![0] === "candidate";
    if (!ok) odd = true;
    notes.push(`能力 ${x?.skill} 說第 ${y?.line} 句，${ok ? "對得上" : there ? "字對得上，但不是應徵者說的" : at.length ? `其實在第 ${at.join("、")} 句` : "沒有一句逐字相同"}`);
  }
  return { odd, notes };
}

/** 包住 AI：格式檢查之前就記下回覆，格式不對的也看得到。take 拿出這一次的全部回覆並清空。 */
export function recorder(real: Ai) {
  let seen: unknown[] = [];
  const ai: Ai = { ask: (c) => real.ask({ ...c, schema: { ...c.schema, parse: (v) => { seen.push(v); return c.schema.parse(v); } } }) };
  const take = () => { const all = seen; seen = []; return all; };
  return { ai, take };
}

/** 沒過，或有引用要更正，就回傳要印的字；都好就是空的。 */
export function report(name: string, replies: unknown[], talk: Talk, who: Who, failed: boolean): string {
  const all = replies.map((v) => ({ v, ...explain(v, talk, who) }));
  if (!failed && !all.some((x) => x.odd)) return "";
  return [`\n[模型原本的回覆] ${name}：${replies.length} 次`, ...all.flatMap(({ v, notes }) => [JSON.stringify(v, null, 1), ...notes.map((n) => `  ${n}`)])].join("\n");
}
