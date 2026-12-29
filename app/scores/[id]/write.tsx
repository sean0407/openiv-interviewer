"use client";
// 還沒交分時的評分表。正在寫的字和 mark 一起放在 useState，只在自己存好後換新的 mark：
// 重新整理伺服器資料時字不會被清掉，也不會拿到別的分頁的新 mark 去蓋掉那邊的修改。
import { useState } from "react";
import { Form } from "../../../components/form.tsx";
import { sure } from "../../../components/sure.ts";
import type { Result } from "../../../core/act.ts";
import type { Item, Skill } from "../../../core/scores.ts";
import { hand, store } from "../actions.ts";
import { useUnsaved } from "../../jobs/[id]/unsaved.ts";
import css from "../scores.module.css";
import { title } from "../words.ts";

const MOST = 4000;
/** score：空字串是還沒選，none 是證據不足。 */
type Row = { score: string; reason: string };
const first = (skills: Skill[], scores: Item[]): Row[] => skills.map((s) => {
  const x = scores.find((y) => y.skill_id === s.id);
  return x ? { score: x.score === null ? "none" : String(x.score), reason: x.reason } : { score: "", reason: "" };
});

export function Write({ id, skills, scores, mark: firstMark }: { id: string; skills: Skill[]; scores: Item[]; mark: string }) {
  const [mark, setMark] = useState(firstMark);
  const [rows, setRows] = useState(() => first(skills, scores));
  const [saved, setSaved] = useState(rows);
  const [handing, setHanding] = useState(false);
  /** 被擋下之後，才在缺分數的那幾項標出來：交分是每一項，存草稿只算寫了理由的。 */
  const [marked, setMarked] = useState<"" | "draft" | "hand">("");
  const edit = (i: number, change: Partial<Row>) => setRows((now) => now.map((r, n) => (n === i ? { ...r, ...change } : r)));
  const changed = rows.some((r, i) => r.score !== saved[i]!.score || r.reason !== saved[i]!.reason);

  useUnsaved(changed);

  /** 送出前先看，說得出是哪一項；沒選分數的不能替使用者當成「證據不足」。 */
  const wrong = (all: boolean): string | null => {
    const named = (list: number[]) => list.map((i) => `「${title(skills, i)}」`).join("、");
    const which = (test: (r: Row) => boolean) => rows.flatMap((r, i) => (test(r) ? [i] : []));
    const long = which((r) => [...r.reason].length > MOST), empty = which((r) => !r.score), wrote = empty.filter((i) => rows[i]!.reason.trim());
    if (long[0] !== undefined) return `${named(long)}的理由超過 ${MOST.toLocaleString("en-US")} 字，這次都沒有儲存。請刪短後再試。`;
    if (all) return empty[0] === undefined ? null : `還沒交出：${named(empty)}還沒選分數。聽不出來的，請選「證據不足」。`;
    if (wrote[0] !== undefined) return `${named(wrote)}寫了理由，但還沒選分數，所以這次都沒有儲存。請先選分數，聽不出來就選「證據不足」。你打的字都還在。`;
    return empty.length === rows.length ? "還沒有選任何分數，沒有東西可以存。" : null;
  };
  const send = async (f: FormData): Promise<Result> => {
    const all = f.get("go") === "hand", error = wrong(all), sent = rows;
    setMarked(!error ? "" : all ? "hand" : "draft");
    if (error) return { error };
    f.set("interview", id);
    f.set("mark", mark);
    f.set("items", JSON.stringify(rows.flatMap((r, i) => (r.score ? [{ skill_id: skills[i]!.id, score: r.score === "none" ? null : Number(r.score), reason: r.reason }] : []))));
    if (!all) {
      const r = await store(f);
      if (r.data !== undefined) { setMark(r.data); setSaved(sent); }
      return r;
    }
    // 交出後就不能改，等的時候打的字交不出去，所以先鎖住
    setHanding(true);
    try {
      return await hand(f);
    } finally {
      setHanding(false);
    }
  };

  return (
    <section className="card stack" aria-labelledby="mine">
      <h2 id="mine" className={css.tight}>我的評分</h2>
      <p>請先自己評分。交分後，才看得到其他面試官和 AI 的分數，也不能再改。</p>
      <Form action={send} className="stack">
        {skills.map((s, i) => {
          const r = rows[i]!, missing = !r.score && (marked === "hand" || (marked === "draft" && r.reason.trim() !== "")), n = Number(r.score);
          return (
            <fieldset key={s.id} className={css.skill}>
              <legend>{title(skills, i)}</legend>
              {s.description && <p className="long">{s.description}</p>}
              <details className={css.more}>
                <summary>題目和評分標準</summary>
                <div>
                  <ul className={css.dots}>{s.questions.map((x, k) => <li key={k}>{x}</li>)}</ul>
                  <ul className={css.levels}>{s.levels.map((x, k) => <li key={k}><strong>{k + 1} 分</strong><span>{x}</span></li>)}</ul>
                </div>
              </details>
              <label>分數
                <select autoComplete="off" value={r.score} disabled={handing} aria-invalid={missing || undefined} aria-describedby={`means-${i}`} onChange={(e) => edit(i, { score: e.target.value })}>
                  <option value="" disabled>請選擇</option>
                  {[1, 2, 3, 4, 5].map((k) => <option key={k} value={k}>{k} 分</option>)}
                  <option value="none">證據不足</option>
                </select>
              </label>
              <p id={`means-${i}`} className={missing ? css.missing : css.hint}>{missing ? "還沒選分數。" : r.score === "none" ? "這場沒有談到，或聽不出來。" : n ? s.levels[n - 1] : "選了分數，這裡會顯示那一分的標準。"}</p>
              <label>理由<textarea rows={3} value={r.reason} readOnly={handing} autoComplete="off" placeholder="應徵者說了什麼，為什麼是這個分數" onChange={(e) => edit(i, { reason: e.target.value })} /></label>
            </fieldset>
          );
        })}
        {changed && <p>有修改還沒儲存。</p>}
        <div className="row">
          <button name="go" value="draft">存草稿</button>
          <button name="go" value="hand" className="main" onClick={(e) => { if (!wrong(true) && !sure("交分後就不能再改，也會看到其他面試官和 AI 的分數。確定交分？", e.currentTarget)) e.preventDefault(); }}>交分</button>
        </div>
      </Form>
    </section>
  );
}
