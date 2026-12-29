import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Shell } from "../../../components/shell.tsx";
import { ai, aiStopped } from "../../../core/ai.ts";
import { messageOf, UserError } from "../../../core/errors.ts";
import { sheet, whyNoAi, type AiScore, type Item, type Other, type Sheet, type Skill } from "../../../core/scores.ts";
import { context } from "../../../core/session.ts";
import { when } from "../../candidates/words.ts";
import css from "../scores.module.css";
import { clock, MINE, points, SPEAKER, state, title, TONE } from "../words.ts";
import { AskAi } from "./ask.tsx";
import { Write } from "./write.tsx";

type Rest = NonNullable<Sheet["rest"]>;
/** 一個人（或 AI）對一項能力的分數，只能看。 */
const Cell = ({ who, skill, score, reason, machine, children }: { who: string; skill: string; score: string; reason?: ReactNode; machine?: boolean; children?: ReactNode }) => (
  <div role="group" aria-label={`${who}，${skill}`} className={`${css.cell} ${machine ? css.machine : ""}`}>
    <p className={css.giver}>{who}</p>
    <p className={`${css.score} ${/^\d/.test(score) ? "" : css.word}`}>{score}</p>
    {reason && <p className="long">{reason}</p>}
    {children}
  </div>
);
const called = (o: Other, i: number) => o.name ?? `面試官 ${i + 1}`;
const has = (scores: Item[], skill: Skill) => {
  const x = scores.find((y) => y.skill_id === skill.id);
  return { score: x ? points(x.score) : "還沒評分", reason: x?.reason };
};
function Machine({ a, skill }: { a: AiScore; skill: string }) {
  if (a.moved) return <Cell machine who="AI 參考" skill={skill} score="引用已變動" reason="AI 引用的句子後來改成不是應徵者說的，所以這個分數不再顯示。" />;
  return (
    <Cell machine who="AI 參考" skill={skill} score={points(a.score)} reason={a.reason || (a.score === null ? "AI 沒有給出能用的依據，所以沒有分數。" : undefined)}>
      {a.quotes.map((y, n) => <a key={n} href={`#line-${y.line_id}`} className={css.quote}><span>應徵者說：</span>{y.text}</a>)}
    </Cell>
  );
}

/** 交分之後（x.rest 有值）才能放。每項能力一塊，每個人的分數並排；不算總分、不排名。 */
function Together({ x, rest }: { x: Sheet; rest: Rest }) {
  const mine = x.mine.progress === "done";
  if (!mine && !rest.others[0] && !rest.ai[0]) return null;
  return (
    <section className="card stack" aria-labelledby="together">
      <div>
        <h2 id="together" className={css.tight}>各項能力的分數</h2>
        {mine && <p className={css.small}>我的評分 {when(x.mine.submitted_at!)} 交分，不能再改。</p>}
      </div>
      {x.skills.map((s, i) => {
        const skill = title(x.skills, i), a = rest.ai.find((y) => y.skill_id === s.id);
        return (
          <div key={s.id} className={css.ability}>
            <h3>{skill}</h3>
            <div className={css.cells}>
              {mine && <Cell who="我" skill={skill} {...has(x.mine.scores, s)} />}
              {rest.others.map((o, n) => <Cell key={o.account_id} who={called(o, n)} skill={skill} {...(o.submitted_at ? has(o.scores, s) : { score: "還沒交分" })} />)}
              {a && <Machine a={a} skill={skill} />}
            </div>
          </div>
        );
      })}
    </section>
  );
}
const Others = ({ list }: { list: Other[] }) => (
  <section className="card stack" aria-labelledby="others">
    <h2 id="others" className={css.tight}>其他面試官</h2>
    {list.length === 0 ? <p>還沒有其他面試官的分數。</p> : (
      <ul className={css.people}>
        {list.map((o, i) => (
          <li key={o.account_id}>
            <strong>{called(o, i)}</strong><span>{o.submitted_at ? `${when(o.submitted_at)} 交分` : "還沒交分"}</span>
            {!o.submitted_at && <p>等這位面試官交分，才看得到分數和理由。</p>}
          </li>
        ))}
      </ul>
    )}
  </section>
);
const AboutAi = ({ id, rest, why }: { id: string; rest: Rest; why: string | null }) => (
  <section className="card stack" aria-labelledby="machine">
    <h2 id="machine" className={css.tight}>AI 參考分數</h2>
    <p>只供參考，可能有錯。怎麼評分、最後要不要錄用，都由人決定。</p>
    {rest.withheld > 0 && <p>有 {rest.withheld} 句提到私人事項，沒有送給 AI。</p>}
    {rest.ai.length === 0 && (why ? <p>{why}</p> : <AskAi key={id} id={id} />)}
  </section>
);

export default async function One({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { run, who } = await context();
  const { x, stop } = await run(async (q) => {
    const x = await sheet(q, id);
    // 還沒交分時連原因都不問：什麼都不能透露
    return { x, stop: x.rest && !x.rest.ai[0] ? await whyNoAi(q, id) : null };
  }).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  const at = x.mine.progress;
  const why = stop === "ai_no_consent" ? "應徵者沒有同意 AI 輔助，或已經撤回，所以不能用 AI 評分。"
    : stop ? messageOf(stop)
    : ai() === null ? "目前沒有開啟 AI 功能。"
    // 沒有要放按鈕就不用問
    : x.rest && !x.rest.ai[0] && await aiStopped(who) ? "AI 目前暫停使用，所以現在不能用 AI 評分。面試官自己評分照常。" : null;
  return (
    <Shell>
      <div>
        <div className="head"><h1>{x.candidate_name}</h1><span className={`chip ${TONE[at]}`}>{MINE[at]}</span></div>
        {x.job_title && <p>應徵：{x.job_title}</p>}
        <p>面試{state(x)}{x.started_at && `，${when(x.started_at)} 開始`}</p>
      </div>
      <div className={css.sides}>
        <section className={`card ${css.talk}`} aria-labelledby="talk">
          <h2 id="talk">逐字稿</h2>
          {x.lines.length === 0 ? <p>{x.mode === "manual" ? "這場是手動面試，沒有逐字稿。請依你的筆記評分。" : "這場還沒有逐字稿。"}</p> : (
            <>
            <p className={css.count}>共 {x.lines.length} 句。沒看到全部時，請在框裡往下捲。</p>
            <ol className={css.said} tabIndex={0} aria-label="逐字稿內容">
              {x.lines.map((l) => <li key={l.id} id={`line-${l.id}`} tabIndex={-1} className={l.speaker === "candidate" ? css.own : undefined}><p className={css.by}><strong>{SPEAKER[l.speaker]}</strong> {clock(l.start_ms)}</p><p className="long">{l.text}</p></li>)}
            </ol>
            </>
          )}
        </section>
        <div className={css.side}>
          {at === "done" ? null
            : x.status === "ended" && !x.started_at ? <p className="card">這場面試沒有開始就取消了，不用評分。</p>
            : at === "none" ? <p className="note ok">你沒有被指派這場面試，所以不用評分，只能看。</p>
            : !x.started_at ? <p className="card">面試開始後才能評分。</p>
            : <Write key={x.id} id={x.id} skills={x.skills} scores={x.mine.scores} mark={x.mine.mark} />}
          {x.rest && <><Together x={x} rest={x.rest} /><Others list={x.rest.others} /><AboutAi id={x.id} rest={x.rest} why={why} /></>}
        </div>
      </div>
    </Shell>
  );
}
