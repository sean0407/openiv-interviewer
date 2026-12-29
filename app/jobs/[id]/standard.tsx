"use client";
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { AskNote, useAsk } from "../../../components/ask.tsx";
import { Tenant } from "../../../components/form.tsx";
import { asked } from "../../../components/sure.ts";
import { messageOf } from "../../../core/errors.ts";
import type { Board, Problem, Skill } from "../../../core/standards.ts";
import { nextStandard, saveStandard, settleStandard } from "../actions.ts";
import { SkillList } from "./skill-list.tsx";
import css from "./standard.module.css";
import { useUnsaved } from "./unsaved.ts";

type Said = { ok?: string; error?: string };
type Send = (action: typeof saveStandard, rev: string, skills?: Skill[]) => Promise<{ said: Said; board?: Board; problems: Problem[] }>;

/** 評分標準。內容和 rev 一起放在 useState，只在自己儲存、定案、開新版本成功後更新，不看重新整理帶來的新資料。 */
export function Standard({ job, first, noAi }: { job: string; first: Board; /** 為什麼沒有 AI；可以用就是 null */ noAi: string | null }) {
  const [board, setBoard] = useState(first), [said, say] = useState<Said>({}), [busy, setBusy] = useState(false);
  const tenant = useContext(Tenant), title = useRef<HTMLHeadingElement>(null), working = useRef(false);
  const last = board.versions[0], final = last?.status === "final", older = board.versions.slice(1);

  const send: Send = async (action, rev, skills) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ tenant, job, rev, ...(skills && { skills: JSON.stringify(skills) }) })) f.set(k, v);
    const r = await action(f).catch((): Awaited<ReturnType<typeof action>> => ({ error: "連線中斷，不確定有沒有完成。你的內容還在，請再試一次。" }));
    return { said: { ok: r.ok, error: r.error }, board: r.data, problems: r.problems ?? [] };
  };
  /** 一次只做一件事，連按不會重複送 */
  const once = async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try { await work(); } finally { working.current = false; setBusy(false); }
  };
  /** 換成另一種畫面後，原本按的按鈕不見了，把焦點放到標題 */
  const turn = (next: Board, s: Said) => {
    flushSync(() => { setBoard(next); say(s); });
    title.current?.focus();
  };
  const open = () => once(async () => {
    const r = await send(nextStandard, board.rev);
    if (r.board) turn(r.board, r.said);
    else say(r.said);
  });

  return (
    <section className="card" aria-busy={busy}>
      <div className={css.title}>
        <h2 ref={title} tabIndex={-1}>評分標準</h2>
        {last && <span className={`chip ${final ? "open" : "draft"}`}>第 {last.version} 版，{final ? "已定案" : "草稿"}</span>}
      </div>
      {final ? (
        <div className="stack">
          <p>這一版已定案，面試都用同一份，不能再改。要調整就開新版本，內容會先帶過去，舊版仍會保留。</p>
          <Note said={said} />
          <SkillList skills={last.skills} />
          <button type="button" onClick={open}>開新版本</button>
        </div>
      ) : <Editor job={job} board={board} setBoard={setBoard} send={send} once={once} turn={turn} said={said} say={say} noAi={noAi} />}
      {older.length > 0 && (
        <div className={css.older}>
          <h3>之前的版本</h3>
          {older.map((v) => <details key={v.id} className={css.fold}><summary>第 {v.version} 版，已定案</summary><SkillList skills={v.skills} /></details>)}
        </div>
      )}
    </section>
  );
}
const Note = ({ said, children }: { said: Said; children?: ReactNode }) =>
  said.error || said.ok ? <div className={`note asking ${said.error ? "bad" : "ok"}`}><p role={said.error ? "alert" : "status"}>{said.error ?? said.ok}</p>{children}</div> : null;

/** key 讓欄位在調整順序時跟著自己的內容走 */
/** seen：這次打開頁面之後展開過 */
type Item = Skill & { key: number; open: boolean; seen: boolean };
const plain = (items: Item[]): Skill[] => items.map(({ name, description, questions, levels }) => ({ name, description, questions, levels }));
/** 一次放進來的（打開頁面、AI 填入）只展開第一項，才看得完全部有哪些 */
const items = (skills: Skill[], from = 0): Item[] => skills.map((s, i) => ({ ...s, key: from + i, open: i === 0, seen: i === 0 }));
/** 刪掉的東西原本在哪裡：key 是哪一項能力的題目，null 是整項能力 */
type Undo = { key: number | null; at: number; say: string; back: () => void };
/** AI 填入之後留著另一份，兩份可以來回換。ai：畫面上是 AI 那份；other 是沒在畫面上的，原本是空的就沒有 */
type Filled = { ai: boolean; outdated: boolean; other: Item[] | null };
/** 貼到哪裡都看得懂的純文字 */
const words = (skills: Skill[]) => skills.map((s, i) => [
  `能力 ${i + 1}：${s.name.trim()}`, `說明：${s.description.trim()}`, ...s.questions.map((x, k) => `題目 ${k + 1}：${x.trim()}`), ...s.levels.map((x, k) => `${k + 1} 分：${x.trim()}`)
].join("\n")).join("\n\n");
/** 裝飾用的線條圖示，名稱寫在按鈕上 */
const ICONS = { up: "M8 13V3M3.5 7.5 8 3l4.5 4.5", down: "M8 3v10M3.5 8.5 8 13l4.5-4.5", bin: "M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.7 9h6.6l.7-9M6.7 7.2v3.6M9.3 7.2v3.6" };
const Icon = ({ name, icon, ...rest }: { name: string; icon: keyof typeof ICONS } & Omit<ComponentProps<"button">, "name">) => (
  <button type="button" className={css.icon} aria-label={name} title={name} {...rest}><svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path d={ICONS[icon]} /></svg></button>
);
const spot = (key: number, part: Problem["part"], index: number | null) => `skill-${key}-${part}-${index ?? 0}`;

function Editor({ job, board, setBoard, send, once, turn, said, say, noAi }: {
  job: string; board: Board; setBoard: (b: Board) => void; send: Send; once: (work: () => Promise<void>) => Promise<void>;
  turn: (b: Board, s: Said) => void; said: Said; say: (s: Said) => void; noAi: string | null;
}) {
  const [list, setList] = useState(() => items(board.versions[0]?.skills ?? []));
  const [saved, setSaved] = useState(() => JSON.stringify(plain(list)));
  const [problems, setProblems] = useState<Problem[]>([]), [undo, setUndo] = useState<Undo | null>(null);
  const [filled, setFilled] = useState<Filled | null>(null);
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const [settling, setSettling] = useState(false), [moved, setMoved] = useState("");
  const keys = useRef(list.length), skills = plain(list), text = JSON.stringify(skills), dirty = text !== saved;
  const latest = useRef(text);
  useLayoutEffect(() => { latest.current = text; });
  useUnsaved(dirty);

  // 按鈕列只在看得到編輯區時才固定在畫面底部，才不會蓋住前面的說明
  const work = useRef<HTMLDivElement>(null), [stuck, setStuck] = useState(false);
  useEffect(() => {
    const see = new IntersectionObserver(([e]) => setStuck(e!.isIntersecting), { rootMargin: "0px 0px -100px 0px" });
    see.observe(work.current!);
    return () => see.disconnect();
  }, []);

  const ask = useAsk<{ skills: Skill[]; outdated: boolean }>("/jobs/ask", {
    value: skills,
    fill: (d) => {
      setFilled({ ai: true, outdated: d.outdated, other: list.length ? list : null });
      setList(items(d.skills, keys.current));
      keys.current += d.skills.length;
      setProblems([]); setUndo(null); say({});
    }
  });
  // 按過的按鈕會跟著說明一起消失，下一次畫好後把焦點接到相關的按鈕，才不會掉回頁首
  const next = useRef<string[]>([]);
  useLayoutEffect(() => { focus(...next.current.splice(0)); });
  const then = (work: () => void, ...ids: string[]) => () => { next.current = ids; work(); };
  const note = { ...ask, take: then(ask.take, "swap", "store"), keep: then(ask.keep, "store", "ask-ai"), cancel: then(ask.cancel, "ask-ai") };
  const askAi = async () => {
    if (ask.busy || settling) return;
    const some = skills.some((s) => [s.name, s.description, ...s.questions, ...s.levels].some((x) => x.trim()));
    if (some && !await asked("AI 寫好後會換掉畫面上現在的內容；等待時你又改過的話，會先問你要用哪一份。確定要請 AI 寫嗎？")) return;
    say({});
    void ask.go({ job });
  };

  // ---- 修改 ----
  const focus = (...ids: string[]) => {
    for (const x of ids) {
      const el = document.getElementById(x) as HTMLButtonElement | null;
      if (el && !el.disabled) return el.focus();
    }
  };
  const edit = (key: number, change: (s: Item) => Partial<Item>) => setList((l) => l.map((s) => (s.key === key ? { ...s, ...change(s) } : s)));
  /** 改一格：那一格的錯誤標示拿掉 */
  const type = (i: number, part: Problem["part"], index: number | null, value: string) => {
    const put = (x: string[]) => x.map((old, k) => (k === index ? value : old));
    edit(list[i]!.key, (s) => part === "question" ? { questions: put(s.questions) } : part === "level" ? { levels: put(s.levels) } : { [part]: value });
    if (problems.length) setProblems((p) => p.filter((x) => !(x.skill === i && x.part === part && (x.index === null || x.index === index))));
  };
  /** 位置會變的修改：錯誤標示是照位置記的，所以一起清掉 */
  const reshape = (work: () => void, ...then: string[]) => {
    flushSync(() => { setProblems([]); setUndo(null); work(); });
    focus(...then);
  };
  const add = () => {
    const key = keys.current++;
    reshape(() => setList((l) => [...l, { key, open: true, seen: true, name: "", description: "", questions: [""], levels: ["", "", "", "", ""] }]), spot(key, "name", null));
  };
  const remove = (i: number) => {
    const gone = list[i]!;
    const back = () => reshape(() => setList((l) => [...l.slice(0, i), { ...gone, open: true, seen: true }, ...l.slice(i)]), spot(gone.key, "name", null));
    reshape(() => {
      setList((l) => l.filter((s) => s.key !== gone.key));
      setUndo({ key: null, at: i, say: `已刪除「${gone.name.trim() || "沒有名稱的能力"}」。`, back });
    }, "undo");
  };
  const move = (i: number, by: 1 | -1) => {
    const me = list[i]!, up = `up-${me.key}`, down = `down-${me.key}`;
    reshape(() => {
      setList((l) => { const n = [...l]; n.splice(i, 1); n.splice(i + by, 0, me); return n; });
      setMoved(`${me.name.trim() || "這項能力"}移到第 ${i + by + 1} 項`);
    }, ...(by < 0 ? [up, down] : [down, up]));
  };
  const addQuestion = (s: Item) => reshape(() => edit(s.key, (x) => ({ questions: [...x.questions, ""] })), spot(s.key, "question", s.questions.length));
  const removeQuestion = (s: Item, k: number) => {
    const gone = s.questions[k]!;
    const back = () => reshape(() => edit(s.key, (x) => ({ questions: [...x.questions.slice(0, k), gone, ...x.questions.slice(k)] })), spot(s.key, "question", k));
    reshape(() => {
      edit(s.key, (x) => ({ questions: x.questions.filter((_, n) => n !== k) }));
      setUndo({ key: s.key, at: k, say: `已刪除題目 ${k + 1}。`, back });
    }, "undo");
  };
  /** 兩份對調；焦點留在同一顆按鈕上 */
  const swap = (f: Filled) => reshape(() => { setList(f.other!); setFilled({ ...f, ai: !f.ai, other: list }); }, "swap");
  const undone = (key: number | null, at: number) => undo?.key === key && undo.at === at &&
    <div className="note ok asking"><p>{undo.say}</p><button type="button" id="undo" onClick={undo.back}>復原</button></div>;

  // ---- 儲存與定案 ----
  const store = async () => {
    const r = await send(saveStandard, board.rev, skills);
    say(r.said);
    setCopied(null);
    setProblems(r.problems);
    if (!r.board) return null;
    setBoard(r.board); setSaved(text); setFilled(null); setUndo(null);
    return r.board;
  };
  const empty = (s: Skill) => [s.name, ...s.questions, ...s.levels].filter((x) => !x.trim()).length;
  const blanks = skills.reduce((n, s) => n + empty(s), 0);
  const left = [skills.length < 4 && `還差 ${4 - skills.length} 項能力`, blanks > 0 && `還有 ${blanks} 格沒填`].filter(Boolean).join("，");
  const settle = () => once(async () => {
    setSettling(true); // 定案的必須是畫面上這一份，送出期間先不能改
    try {
      const now = dirty ? await store() : board;
      if (!now) return;
      const odd = now.warnings.length ? `目前有 ${now.warnings.length} 處提到和工作無關的個人事項，建議先改。\n` : "沒有自動提醒不代表沒問題，請確認已經有人看過每一題。\n";
      const unseen = list.filter((s) => !s.seen).length;
      // 沒填完的一定定不了，不用先問，直接讓伺服器指出是哪一格
      if (!left && !await asked(`${unseen ? `還有 ${unseen} 項這次還沒打開看過。\n` : ""}${odd}定案後這一版就不能再改，要調整得開新版本。確定要定案嗎？`)) return;
      if (latest.current !== text) return say({ error: "剛才內容又有變動，還沒有定案。請看過後再按一次定案。" });
      ask.cancel();
      const r = await send(settleStandard, now.rev);
      if (r.board) return turn(r.board, r.said);
      say(r.said);
      setProblems(r.problems);
    } finally {
      setSettling(false);
    }
  });

  // ---- 標示 ----
  const wrong = (i: number, part: Problem["part"], index: number | null) => problems.filter((p) => p.skill === i && p.part === part && (p.index ?? 0) === (index ?? 0));
  /** 提醒是針對存進去的那段文字：改掉就不再顯示，搬到別的位置也跟著走 */
  const odd = (part: Problem["part"], value: string) => board.warnings.find((w) => w.part === part && w.text.trim() === value.trim());
  const marked = list.flatMap((s, i) => {
    const here = (part: Problem["part"], index: number | null, value: string) => (wrong(i, part, index).length || odd(part, value) ? [{ key: s.key, id: spot(s.key, part, index) }] : []);
    return [...here("name", null, s.name), ...here("description", null, s.description), ...s.questions.flatMap((x, k) => here("question", k, x)), ...s.levels.flatMap((x, k) => here("level", k, x))];
  });
  const goTo = () => {
    const [to] = marked;
    if (!to) return;
    flushSync(() => edit(to.key, () => ({ open: true, seen: true })));
    focus(to.id);
  };
  const field = (i: number, part: Problem["part"], index: number | null, label: ReactNode, value: string, extra?: ReactNode) => {
    const at = spot(list[i]!.key, part, index), bad = wrong(i, part, index), warn = odd(part, value), why = bad.length > 0 || warn;
    const props = { id: at, value, "aria-invalid": bad.length > 0 || undefined, "aria-describedby": why ? `${at}-why` : undefined };
    return (
      <div className={`${css.field} ${part === "level" ? css.level : ""}`} key={at}>
        <div className={css.label}><label htmlFor={at}>{label}</label>{extra}</div>
        {part === "name"
          ? <input {...props} maxLength={120} autoComplete="off" onChange={(e) => type(i, part, index, e.target.value)} />
          : <textarea {...props} autoComplete="off" rows={2} maxLength={part === "description" ? 4000 : 5000} onChange={(e) => type(i, part, index, e.target.value)} />}
        {why && (
          <div id={`${at}-why`} className={css.why}>
            {bad.map((p) => <p key={p.message} className="note bad">{p.message}</p>)}
            {warn && <p role="note" className={`note ${css.warn}`}>{warn.message}</p>}
          </div>
        )}
      </div>
    );
  };
  // 改過之後，「已儲存」就不再是真的
  const status: Said = said.error ? said : dirty ? {} : said.ok && board.warnings.length ? { ok: `${said.ok}有 ${board.warnings.length} 處提到和工作無關的個人事項，請看標示的地方。` } : said;
  /** 存的時候已經被別人改過：要重新整理才能再改，先讓人把自己寫的帶走 */
  const lost = status.error === messageOf("changed");
  const copy = () => navigator.clipboard.writeText(words(skills)).then(() => setCopied("yes"), () => setCopied("no"));
  const foldAll = (open: boolean) => setList((l) => l.map((s) => ({ ...s, open, seen: s.seen || open })));

  const shown = ask.busy || ask.ready ? null : filled; // 正在等或正在選的時候，先只講那一件事

  return (
    <div className="stack">
      {/* 用 aria-disabled：真的停用的話，鍵盤焦點會掉回頁首 */}
      {!noAi && (
        <div className={css.ai}>
          <button type="button" id="ask-ai" className={list.length ? "" : "main"} aria-disabled={ask.busy || settling} onClick={askAi}>用 AI 產生草稿</button>
          <p>AI 寫的只是草稿，可能有錯。要不要採用、怎麼評分、要不要錄取，都由你們決定。</p>
        </div>
      )}
      <ol className={css.steps}>
        <li>{noAi ? `先有草稿：${noAi}，請按「新增能力」自己填寫。` : "先有草稿：請 AI 依照已儲存的職缺內容寫，或自己新增能力。"}</li>
        <li>逐項看過、改成你們要的樣子。需要 4 到 6 項能力，每項 1 到 5 題。</li>
        <li>儲存後，明顯問到私事的地方會有提醒。提醒只抓得到一部分，沒有提醒不代表沒問題，定案前請人看過。</li>
        <li>按「定案」。之後每位面試官都用同一份題目與標準。</li>
      </ol>
      <div ref={work} className="stack">
      {list.length > 1 && (
        <button type="button" className={css.all} onClick={() => foldAll(!list.some((s) => s.open))}>{list.some((s) => s.open) ? "全部收合" : "全部展開"}</button>
      )}
      <div className={css.skills} inert={settling}>
        {list.map((s, i) => (
          <div key={s.key} className={css.slot}>
            {undone(null, i)}
            <div role="group" aria-labelledby={`title-${s.key}`} className={css.skill}>
              <div className={css.top}>
                <h3 id={`title-${s.key}`}>能力 {i + 1}{s.name.trim() && `：${s.name}`}</h3>
                <button type="button" aria-expanded={s.open} onClick={() => edit(s.key, (x) => ({ open: !x.open, seen: true }))}>{s.open ? "收合" : "展開"}</button>
              </div>
              <div className={css.tools}>
                {/* 收合時，裡面有什麼要處理在這裡看得到；展開後就看欄位旁邊的 */}
                <p>
                  <span>{s.questions.length} 題</span>
                  {!s.open && empty(s) > 0 && <span>還有 {empty(s)} 格沒填</span>}
                  {!s.open && marked.some((m) => m.key === s.key) && <span className={css.fix}>有要改的地方</span>}
                </p>
                <div>
                  <Icon name="上移" icon="up" id={`up-${s.key}`} disabled={i === 0} onClick={() => move(i, -1)} />
                  <Icon name="下移" icon="down" id={`down-${s.key}`} disabled={i === list.length - 1} onClick={() => move(i, 1)} />
                  <Icon name="刪除能力" icon="bin" onClick={() => remove(i)} />
                </div>
              </div>
              <div className={css.body} hidden={!s.open}>
                {field(i, "name", null, "能力名稱", s.name)}
                {field(i, "description", null, "說明（這份工作哪裡會用到，可不填）", s.description)}
                {s.questions.map((x, k) => (
                  <div key={k} className={css.slot}>
                    {undone(s.key, k)}
                    {field(i, "question", k, `題目 ${k + 1}`, x, s.questions.length > 1 && <Icon name={`刪除題目 ${k + 1}`} icon="bin" onClick={() => removeQuestion(s, k)} />)}
                  </div>
                ))}
                {undone(s.key, s.questions.length)}
                {s.questions.length < 5 && <button type="button" onClick={() => addQuestion(s)}>增加題目</button>}
                <p className={css.hint}>評分：聽到什麼樣的回答給幾分</p>
                {s.levels.map((x, k) => field(i, "level", k, `${k + 1} 分${k === 0 ? "（最低）" : k === 4 ? "（最高）" : ""}`, x))}
              </div>
            </div>
          </div>
        ))}
        {undone(null, list.length)}
        {list.length < 6 ? <button type="button" className={css.add} onClick={add}>新增能力</button> : <p>已經有 6 項，這是上限。</p>}
      </div>
      <p className={css.quiet} aria-live="polite">{moved}</p>
      {(list.length > 0 || dirty || ask.busy || ask.result?.error || status.error || status.ok) && (
        <div className={`${css.bar} ${stuck ? css.stuck : ""}`}>
          <AskNote ask={note} />
          {/* 一直在頁面上，只換裡面的字：讀螢幕軟體只唸本來就在的 role=status 裡新出現的字 */}
          <div className={shown ? "note ok asking" : css.quiet}>
            <p role="status">{shown && (shown.ai ? `AI 草稿已填入，還沒有儲存，請逐項看過。${shown.outdated ? "這份是照修改前的職缺內容寫的，請確認還適不適用。" : ""}` : "已換回原來的內容。AI 的版本留到你儲存為止。")}</p>
            {shown?.other && <button type="button" id="swap" onClick={() => swap(shown)}>{shown.ai ? "換回原來的" : "換回 AI 的版本"}</button>}
          </div>
          <Note said={ask.ready && !status.error ? {} : status}>
            {lost && <button type="button" onClick={copy}>複製我寫的全部內容</button>}
            {!lost && marked.length > 0 && <button type="button" onClick={goTo}>前往標示處</button>}
          </Note>
          <p role="status" className={lost && copied === "yes" ? css.hint : css.quiet}>{lost && copied === "yes" && "已複製，可以先貼到別的地方，再重新整理。"}</p>
          {lost && copied === "no" && <label>我寫的全部內容<textarea readOnly rows={3} autoFocus value={words(skills)} onFocus={(e) => e.target.select()} /></label>}
          {(list.length > 0 || dirty) && (
            <div className={`${css.end} ${ask.ready ? css.brief : ""}`}>
              <p>{dirty ? "有修改還沒儲存" : "都已儲存"}{list.length > 0 && `；${left || "都填好了，可以定案"}`}</p>
              <div>
                <button type="button" id="store" onClick={() => once(async () => void (await store()))}>儲存草稿</button>
                <button type="button" className="main" onClick={settle}>定案</button>
              </div>
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
