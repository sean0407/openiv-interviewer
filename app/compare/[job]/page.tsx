import Link from "next/link";
import { notFound } from "next/navigation";
import type { ComponentProps, ReactNode } from "react";
import { Shell } from "../../../components/shell.tsx";
import { compare, MOST, type Compared, type Met } from "../../../core/decisions.ts";
import { messageOf, UserError } from "../../../core/errors.ts";
import { context } from "../../../core/session.ts";
import { STATUS, when } from "../../candidates/words.ts";
import { points } from "../../scores/words.ts";
import css from "../compare.module.css";
import { CHOICE, FIRST } from "../words.ts";

/** 連到某一句的要整頁載入：<Link> 換頁時瀏覽器不認 :target，那一句就沒有標示。 */
const To = (x: ComponentProps<"a"> & { href: string }) => (x.href.includes("#line-") ? <a {...x} /> : <Link {...x} />);
/** 一個人的分數。有分數就能點回原話；沒有的只寫字。of 是哪位應徵者的哪項能力，給螢幕閱讀器唸。 */
const Score = ({ of, who, href, children }: { of: string; who: string; href?: string; children: string }) => (
  <li>{href ? <To href={href} className={css.score} aria-label={`${of}，${who} ${children}`}><span>{who}</span> <strong>{children}</strong></To>
    : <div className={css.score}><span>{who}</span> <span className={css.none}>{children}</span></div>}</li>
);
function Scores({ of, met, skill }: { of: string; met: Met; skill: string }) {
  if (met.waiting) return <p>{FIRST}</p>;
  const talk = `/scores/${met.id}`, a = met.ai.find((x) => x.skill_id === skill);
  if (!met.people[0] && !a) return <p>還沒有人評分</p>;
  return (
    <ul className={css.scores}>
      {met.people.map((p, i) => {
        const x = p.scores.find((y) => y.skill_id === skill);
        return <Score key={p.account_id} of={of} who={p.name ?? `面試官 ${i + 1}`} href={x && `${talk}#talk`}>{x ? points(x.score) : "還沒交分"}</Score>;
      })}
      {a && <Score of={of} who="AI 參考" href={a.moved ? undefined : a.quotes[0] ? `${talk}#line-${a.quotes[0].line_id}` : `${talk}#talk`}>{a.moved ? "引用已變動" : points(a.score)}</Score>}
    </ul>
  );
}
const Person = ({ job, c, link, children }: { job: string; c: { id: string; name: string }; link: string; children: ReactNode }) => (
  <li>
    <div className="who"><strong>{c.name}</strong>{children}</div>
    <Link href={`/compare/${job}/${c.id}`} className={`button ${css.none}`} aria-label={`${link}：${c.name}`}>{link}</Link>
  </li>
);
const now = (c: Compared) => (c.locked ? FIRST : c.latest ? `${CHOICE[c.latest.decision]}，${c.latest.by ?? "負責人"}，${when(c.latest.at)}` : "還沒決定");

export default async function Compare({ params, searchParams }: { params: Promise<{ job: string }>; searchParams: Promise<{ c?: string | string[] }> }) {
  const { job } = await params, ids = [...new Set([(await searchParams).c ?? []].flat())], many = ids.length > MOST;
  const { run } = await context();
  // 選太多時不比較，只留下選人的地方，勾過的都還在
  const x = await run((q) => compare(q, job, many ? [] : ids[0] ? ids : undefined)).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  const picked = many ? ids : x.candidates.map((c) => c.id);
  return (
    <Shell>
      <div><h1>比較應徵者</h1><p>職缺：<Link href={`/jobs/${x.job.id}`}>{x.job.title}</Link></p></div>
      {many && <p role="alert" className="note bad">{messageOf("too_many_compared")}</p>}
      {x.all.length > MOST && (
        <details className={`card ${css.more}`} open={many}>
          <summary>選擇要比較的人（已選 {picked.length}／{x.all.length}）</summary>
          <form autoComplete="off">
            <fieldset className={css.pick}>
              <legend>選擇應徵者</legend>
              <p>一次最多 {MOST} 位。</p>
              <div className="checks">{x.all.map((c) => <label key={c.id}><input type="checkbox" name="c" value={c.id} defaultChecked={picked.includes(c.id)} />{c.name}</label>)}</div>
              <button className="main">比較</button>
            </fieldset>
          </form>
        </details>
      )}
      {!x.all[0] && <p className="card">這個職缺沒有進行中的應徵者。</p>}
      {!many && x.all[0] && (
        <>
          <p>照加入的先後列出。點分數可以看原話和理由。</p>
          {x.standards.length > 1 && <p className="note bad">評分標準版本不同：這些面試用了 {x.standards.length} 版標準，下面分開列。不同版的分數不能直接對照。</p>}
          {x.standards.map((s) => {
            const rows = x.candidates.map((c) => ({ c, met: c.interviews.filter((m) => m.standard_id === s.id) })).filter((r) => r.met[0]);
            return (
              <section key={s.id} className="card" aria-labelledby={`v${s.version}`}>
                <h2 id={`v${s.version}`}>第 {s.version} 版評分標準</h2>
                {s.skills.map((k, i) => (
                  <table key={k.id} className={css.table}>
                    <caption>能力 {i + 1}：{k.name}</caption>
                    <thead><tr><th scope="col">應徵者</th><th scope="col">分數（1 到 5 分）</th></tr></thead>
                    <tbody>
                      {rows.map(({ c, met }) => (
                        <tr key={c.id}>
                          <th scope="row">{c.name}</th>
                          <td>{met.map((m) => <div key={m.id}>{met[1] && <p>{when(m.started_at)} 的面試</p>}<Scores of={`${c.name}，能力 ${i + 1}：${k.name}`} met={m} skill={k.id} /></div>)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ))}
              </section>
            );
          })}
          <section className="card" aria-labelledby="decided">
            <h2 id="decided">決定</h2>
            <ul className={`people ${css.list}`}>
              {x.candidates.map((c) => <Person key={c.id} job={x.job.id} c={c} link="決定與紀錄"><span>{now(c)}</span>{!c.interviews[0] && <span>還沒有開始過的面試</span>}</Person>)}
            </ul>
          </section>
        </>
      )}
      {!many && x.stopped[0] && (
        <section className="card" aria-labelledby="stopped">
          <h2 id="stopped">不再進行的應徵者</h2>
          <ul className={`people ${css.list}`}>
            {x.stopped.map((c) => <Person key={c.id} job={x.job.id} c={c} link="看紀錄"><span>{STATUS[c.status]}</span>{c.locked && <span>{FIRST}</span>}</Person>)}
          </ul>
        </section>
      )}
    </Shell>
  );
}
