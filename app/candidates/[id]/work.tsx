"use client";
// 履歷與追問點：兩張表單改的是同一筆資料，共用一個 mark，存好任何一張都要換成新的。
// 正在寫的字都放在 useState，重新整理伺服器資料時不會被清掉，也不會拿到別人的新 mark 去蓋掉別人的修改。
import { useCallback, useRef, useState } from "react";
import { AskNote, useAsk } from "../../../components/ask.tsx";
import { Form } from "../../../components/form.tsx";
import type { Result } from "../../../core/act.ts";
import type { Draft, FollowUp, Preview } from "../../../core/candidates.ts";
import { preview, storeFollowUps, storeResume } from "../actions.ts";
import css from "../candidates.module.css";
import { Parts } from "./parts.tsx";

const MOST = 30;
const NONE: number[] = [];
/** ai：從 AI 的草稿來、還沒存過。存的時候要再確認一次同意。 */
type Row = { key: number; ask: string; quote: string | null; ai: boolean };
const filled = (rows: Row[]) => rows.filter((r) => r.ask.trim());
const top = (rows: Row[]) => rows.reduce((n, r) => Math.max(n, r.key), 0) + 1;
/** 最後一定留一格空的可以寫，直到滿 30 條。 */
const roomy = (rows: Row[]) => (rows.length < MOST && (!rows.length || rows.at(-1)!.ask.trim()) ? [...rows, { key: top(rows), ask: "", quote: null, ai: false }] : rows);
const listed = (all: FollowUp[], ai: boolean, from = 0) => roomy(all.map((f, i) => ({ key: from + i, ask: f.ask, quote: f.quote, ai })));
const count = (s: string) => [...s].length;

type Props = {
  id: string;
  body: string;
  follow_ups: FollowUp[];
  mark: string;
  /** 姓名與 Email；遮蔽靠這兩欄，改過就要重看。 */
  person: string;
  /** 不能請 AI 的原因；null 就是可以。 */
  blocked: string | null;
};
export function Work({ id, body: firstBody, follow_ups, mark: firstMark, person, blocked }: Props) {
  const [mark, setMark] = useState(firstMark);
  const [saving, setSaving] = useState<"" | "resume" | "asks">("");
  const [body, setBody] = useState(firstBody), [savedBody, setSavedBody] = useState(firstBody);
  const [rows, setRows] = useState(() => listed(follow_ups, false));
  /** 遮蔽後的履歷，等人看過確認。 */
  const [looked, setShown] = useState<(Preview & { person: string }) | null>(null);
  const shown = looked?.person === person ? looked : null;
  /** 設成不送的是哪幾段。記著是哪一份內容的：先不要送、失敗、取消後重看，同一份的選擇還在；內容不同就對不上，要重選。 */
  const [picked, setPicked] = useState<{ seen: string; skip: number[] }>({ seen: "", skip: [] });
  const seen = shown?.seen ?? "", same = picked.seen === seen, skip = same ? picked.skip : NONE;
  const pick = useCallback((at: number, send: boolean) => setPicked((p) => {
    const rest = p.seen === seen ? p.skip.filter((n) => n !== at) : [];
    return { seen, skip: send ? rest : [...rest, at] };
  }), [seen]);
  const buttons = useRef<HTMLDivElement>(null);
  /** 被 AI 草稿換掉的內容，可以換回來。 */
  const [before, setBefore] = useState<Row[] | null>(null);
  /** 這份草稿拿掉了幾條問到個人事項的。 */
  const [dropped, setDropped] = useState(0);

  const items = filled(rows).map(({ ask, quote }) => ({ ask, quote }));
  const ask = useAsk<Draft>("/candidates/suggest", {
    value: items,
    fill: (draft) => {
      setBefore(rows);
      setRows(listed(draft.follow_ups, true, top(rows)));
      setDropped(draft.dropped);
    }
  });
  const changed = body !== savedBody;
  const why = blocked ?? (changed ? "履歷有還沒儲存的修改。請先按「儲存履歷」，再請 AI 整理。" : !body.trim() ? "請先貼上履歷並儲存，才能請 AI 整理。" : null);

  /** 送出時帶著看到的 mark，存好後換成新的。一次只存一張，另一張才不會帶著舊的 mark。 */
  const store = async (which: "resume" | "asks", f: FormData, send: (f: FormData) => Promise<Result<string>>, done: (mark: string) => void) => {
    f.set("candidate", id);
    f.set("mark", mark);
    setSaving(which);
    try {
      const r = await send(f);
      if (r.data !== undefined) {
        setMark(r.data);
        done(r.data);
      }
      return r;
    } finally {
      setSaving("");
    }
  };
  const keepResume = (f: FormData) => {
    f.set("body", body);
    return store("resume", f, storeResume, () => {
      setSavedBody(body);
      setShown(null); // 看過的是舊的履歷，要重看
    });
  };
  const keepAsks = (f: FormData) => {
    const sent = new Set(filled(rows).map((r) => r.key));
    f.set("items", JSON.stringify(items));
    f.set("ai", filled(rows).some((r) => r.ai) ? "1" : "0");
    return store("asks", f, storeFollowUps, (made) => {
      setRows((now) => now.map((r) => (sent.has(r.key) ? { ...r, ai: false } : r)));
      setBefore((b) => (b === before ? null : b)); // 等的時候才填進來的草稿，還要換得回去
      // 履歷沒變，剛才看過的遮蔽結果仍然有效
      setShown((s) => (s?.mark === mark ? { ...s, mark: made } : s));
    });
  };
  const look = async (f: FormData) => {
    f.set("candidate", id);
    const r = await preview(f);
    if (r.data) setShown({ ...r.data, person });
    return r;
  };
  const edit = (key: number, text: string) => setRows((now) => roomy(now.map((r) => (r.key === key ? { ...r, ask: text } : r))));

  return (
    <>
      <section className="card">
        <h2>履歷</h2>
        <Form action={keepResume} className="stack">
          <label>履歷內容<textarea rows={12} value={body} onChange={(e) => setBody(e.target.value)} aria-describedby="resume-help" autoComplete="off" /></label>
          <p id="resume-help">把履歷的文字複製後貼在這裡，不用上傳檔案。目前 {count(body).toLocaleString("en-US")} 字，最多 40,000 字。{changed && "有修改還沒儲存。"}</p>
          <button className="main" disabled={saving === "asks"}>儲存履歷</button>
        </Form>
      </section>

      <section className="card stack">
        <h2 className={css.tight}>面試時要追問的地方</h2>
        <p>一格寫一條。可以全部自己寫，也可以請 AI 先整理草稿，再由你修改。儲存後，被指派的面試官也看得到。</p>
        <p>自己寫的追問，系統不會檢查有沒有問到私事，請自己留意。AI 整理的草稿會先拿掉認得出來的，但只抓得到一部分。</p>

        <div className={css.ai}>
          <Form action={look} className="stack">
            <button disabled={why !== null || ask.busy || shown !== null}>請 AI 整理草稿</button>
            <p>{why ?? "會先讓你看遮蔽過的履歷，你確認後才會送出。"}</p>
          </Form>
          {shown && (
            <div className="stack">
              <h3>這些內容會送給 AI</h3>
              <p>程式可能會漏掉應徵者的私事，尤其是健康、年齡、外貌和說得含蓄的話。請自己看過，不該送的就取消勾選。存著的履歷不會改。</p>
              <p>姓名、電話、Email、地址這類資料會換成 [姓名] 這樣的標記，也可能漏掉，例如羅馬拼音的姓名。</p>
              {shown.removed > 0 && <p>程式先拿掉了 {shown.removed} 處個人事項，位置標著「已拿掉」。如果拿錯了，請修改上面的履歷再儲存。</p>}
              {!same && picked.skip.length > 0 && <p className="note bad">會送出的內容和上次看的不一樣，剛才設的「不送」沒有留著。請重新看過。</p>}
              <p><span id="sends">勾著的會送給 AI。</span>重新整理或換頁後，要重新選不送的句子。</p>
              <button type="button" className={css.jump} onClick={() => buttons.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus()}>跳到確認</button>
              <Parts parts={shown.parts} skip={skip} about="sends" onPick={pick} />
              <p role="status">{skip.length ? `你設了 ${skip.length} 段不送。` : "目前勾選的都會送。"}</p>
              <p>AI 的草稿會填進下面的格子，換掉目前寫的內容。要按「儲存追問」才會存起來。</p>
              <div className="row" ref={buttons}>
                <button type="button" className="main" disabled={why !== null} onClick={() => { setShown(null); setBefore(null); void ask.go({ candidate: id, mark: shown.mark, seen: shown.seen, skip }); }}>確認，送給 AI</button>
                <button type="button" onClick={() => setShown(null)}>先不要送</button>
              </div>
            </div>
          )}
          <AskNote ask={ask} />
          {before && (
            <div className="note ok asking">
              <p role="status">AI 的草稿已填在下面，標著「AI 草稿」，還沒儲存。請逐條看過，需要時修改。{dropped > 0 && `另外拿掉 ${dropped} 條，因為問到應徵者的個人事項，面試不該問。`}</p>
              {filled(before).length > 0 && <button type="button" onClick={() => { setRows(before); setBefore(null); }}>換回原本的內容</button>}
            </div>
          )}
        </div>

        <Form action={keepAsks} className="stack">
          <ol className={css.asks}>
            {rows.map((r, i) => (
              <li key={r.key}>
                {r.ai && <p id={`ai-${r.key}`}><span className="chip draft">AI 草稿</span></p>}
                <label>追問 {i + 1}<textarea rows={2} value={r.ask} onChange={(e) => edit(r.key, e.target.value)} autoComplete="off" aria-describedby={[r.ai && `ai-${r.key}`, r.quote && `quote-${r.key}`].filter(Boolean).join(" ") || undefined} /></label>
                {r.quote && <p id={`quote-${r.key}`} className={css.quote}>履歷原句：{r.quote}</p>}
                {(r.ask || r.quote) && <button type="button" aria-label={`刪掉第 ${i + 1} 條${r.ai ? "（AI 草稿）" : ""}`} onClick={() => setRows((now) => roomy(now.filter((x) => x.key !== r.key)))}>刪掉</button>}
              </li>
            ))}
          </ol>
          <p>每條最多 500 字，最多 30 條。空白的格子不會存。</p>
          <button className="main" disabled={saving === "resume"}>儲存追問</button>
        </Form>
      </section>
    </>
  );
}
