import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Shell } from "../../../components/shell.tsx";
import { ai, aiStopped } from "../../../core/ai.ts";
import { messageOf, UserError } from "../../../core/errors.ts";
import { sheet, whyNoAi, type Item, type Sheet, type Skill } from "../../../core/scores.ts";
import { context } from "../../../core/session.ts";
import { when } from "../../candidates/words.ts";
import css from "../scores.module.css";
import { clock, MINE, points, SPEAKER, state, title, TONE } from "../words.ts";
import { AskAi } from "./ask.tsx";
import { Write } from "./write.tsx";

/** 一項能力的分數，只能看。 */
const Line = ({ name, score, reason, children }: { name: string; score: string; reason?: ReactNode; children?: ReactNode }) => (
  <li className={css.line}>
    <h4>{name}</h4>
    <p className={css.score}>{score}</p>
    {reason && <p className="long">{reason}</p>}
    {children}
  </li>
);
const Scores = ({ skills, scores }: { skills: Skill[]; scores: Item[] }) => (
  <ul className={css.lines}>
    {skills.map((s, i) => {
      const x = scores.find((y) => y.skill_id === s.id);
      return <Line key={s.id} name={title(skills, i)} score={x ? points(x.score) : "還沒評分"} reason={x?.reason} />;
    })}
  </ul>
);

function Others({ x }: { x: Sheet }) {
  const list = x.rest!.others;
  return (
    <section className="card stack" aria-labelledby="others">
      <h2 id="others" className={css.tight}>其他面試官</h2>
      {list.length === 0 ? <p>還沒有其他面試官的分數。</p> : list.map((o, i) => (
        <div key={o.account_id} className={css.person}>
          <div className={css.top}><h3>{o.name ?? `面試官 ${i + 1}`}</h3><span className={`chip ${o.submitted_at ? "open" : "draft"}`}>{o.submitted_at ? "已交分" : "還沒交分"}</span></div>
          {o.submitted_at ? <><p>{when(o.submitted_at)} 交分</p><Scores skills={x.skills} scores={o.scores} /></> : <p>等這位面試官交分，才看得到分數和理由。</p>}
        </div>
      ))}
    </section>
  );
}
function Machine({ x, why }: { x: Sheet; why: string | null }) {
  const list = x.rest!.ai;
  return (
    <section className="card stack" aria-labelledby="machine">
      <h2 id="machine" className={css.tight}>AI 參考分數</h2>
      <p>只供參考，可能有錯。怎麼評分、最後要不要錄用，都由人決定。</p>
      {x.rest!.withheld > 0 && <p>有 {x.rest!.withheld} 句提到私人事項，沒有送給 AI。</p>}
      {list.length === 0 ? (why ? <p>{why}</p> : <AskAi key={x.id} id={x.id} />) : (
        <ul className={css.lines}>
          {x.skills.map((s, i) => {
            const a = list.find((y) => y.skill_id === s.id), name = title(x.skills, i);
            if (!a) return null;
            if (a.moved) return <Line key={s.id} name={name} score="引用已變動" reason="AI 引用的句子後來改成不是應徵者說的，所以這個分數不再顯示。" />;
            return (
              <Line key={s.id} name={name} score={points(a.score)} reason={a.reason || (a.score === null ? "AI 沒有給出能用的依據，所以沒有分數。" : undefined)}>
                {a.quotes.map((y, n) => <blockquote key={n} className={css.quote}><span>應徵者說：</span>{y.text}</blockquote>)}
              </Line>
            );
          })}
        </ul>
      )}
    </section>
  );
}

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
              {x.lines.map((l) => <li key={l.id} id={`line-${l.id}`} className={l.speaker === "candidate" ? css.own : undefined}><p className={css.by}><strong>{SPEAKER[l.speaker]}</strong> {clock(l.start_ms)}</p><p className="long">{l.text}</p></li>)}
            </ol>
            </>
          )}
        </section>
        <div className={css.side}>
          {at === "done" ? (
            <section className="card stack" aria-labelledby="mine">
              <h2 id="mine" className={css.tight}>我的評分</h2>
              <p>{when(x.mine.submitted_at!)} 交分，不能再改。</p>
              <Scores skills={x.skills} scores={x.mine.scores} />
            </section>
          ) : x.status === "ended" && !x.started_at ? <p className="card">這場面試沒有開始就取消了，不用評分。</p>
            : at === "none" ? <p className="note ok">你沒有被指派這場面試，所以不用評分，只能看。</p>
            : !x.started_at ? <p className="card">面試開始後才能評分。</p>
            : <Write key={x.id} id={x.id} skills={x.skills} scores={x.mine.scores} mark={x.mine.mark} />}
          {x.rest && <><Others x={x} /><Machine x={x} why={why} /></>}
        </div>
      </div>
    </Shell>
  );
}
