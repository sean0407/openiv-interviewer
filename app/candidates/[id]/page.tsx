import Link from "next/link";
import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { Shell } from "../../../components/shell.tsx";
import { ai, aiStopped } from "../../../core/ai.ts";
import { callOpen } from "../../../core/call.ts";
import { candidate, ITEMS, losing, notices, type Candidate } from "../../../core/candidates.ts";
import { UserError } from "../../../core/errors.ts";
import { people } from "../../../core/hiring.ts";
import { context } from "../../../core/session.ts";
import { assign, unassign } from "../actions.ts";
import css from "../candidates.module.css";
import { Sure } from "../confirm.tsx";
import { ITEM, noContact, ONE_LETTER, oneLetter, STATUS, TONE, when } from "../words.ts";
import { Consents, effect, LiveLinks, said } from "./given.tsx";
import { MakeLink } from "./link.tsx";
import { EditPerson } from "./person.tsx";
import { Reply } from "./reply.tsx";
import { Work } from "./work.tsx";

const KIND = { correct: "要求更正資料", review: "要求由人重新評估", delete: "要求刪除資料" } as const;
/** 面試官看到的線上會議：只說能不能用，不說是誰不同意。 */
function online({ status, consents: { transcript, call } }: Candidate) {
  const ok = status === "active" && [transcript, call].every((c) => c.granted && c.current);
  return ok ? "可以用線上會議收音。" : "目前不能用線上會議收音，可以改用面對面或手動記錄，不影響應徵。";
}

export default async function One({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { run, here, who } = await context();
  const { c, notice, staff, lost } = await run(async (q) => {
    const c = await candidate(q, id);
    return c.lead ? { c, notice: (await notices(q))[0], staff: await people(q), lost: await losing(q, id) } : { c, notice: undefined, staff: [], lost: [] };
  }).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  const open = callOpen();
  const head = (
    <div>
      <div className="head"><h1>{c.name}</h1><span className={`chip ${TONE[c.status]}`}>{STATUS[c.status]}</span></div>
      {c.job_title && <p>應徵：{c.job_title}</p>}
      {c.lead && <><p>{c.email}</p><EditPerson key={c.id} id={c.id} now={{ name: c.name, email: c.email }} /><p><Link href={`/closing/${c.id}`}>結案、下載與刪除</Link></p></>}
    </div>
  );

  // 被指派的面試官：只能看
  if (!c.lead) return (
    <Shell>
      {head}
      <section className="card">
        <h2>面試時要追問的地方</h2>
        {c.resume.follow_ups.length ? (
          <ol className={css.asks}>{c.resume.follow_ups.map((f, i) => <li key={i}><p className="long">{i + 1}. {f.ask}</p>{f.quote && <p className={css.quote}>履歷原句：{f.quote}</p>}</li>)}</ol>
        ) : <p>負責人還沒有寫。</p>}
      </section>
      <section className="card"><h2>履歷</h2><p className="long">{c.resume.body || "負責人還沒有貼上履歷。"}</p></section>
      <section className="card">
        <h2>應徵者同意了什麼</h2>
        <ul className={css.facts}>
          {ITEMS.map((i) => <li key={i}><strong>{ITEM[i]}</strong><span>{said(c.consents[i])}。{effect(c, i)}</span></li>)}
          {open && <li><strong>{ITEM.call}</strong><span>{online(c)}</span></li>}
        </ul>
      </section>
    </Shell>
  );

  const waiting = c.requests.filter((r) => r.result === null).length;
  const live = c.invites.filter((i) => i.state === "active"), dead = c.invites.filter((i) => i.state !== "active");
  const free = staff.filter((p) => p.active && !c.interviewers.some((i) => i.account_id === p.account_id));
  const over = c.status !== "active";
  const stuck = !notice ? "公司的告知頁還沒有發布，所以不能產生連結。" : noContact(notice.contact_email) ? "目前的告知頁沒有聯絡 Email，所以不能產生新的連結。" : null;
  const blocked = over ? "這位應徵者已結案或停用，不能再請 AI 整理。"
    : ai() === null ? "目前沒有開啟 AI 功能，請自己寫在下面。"
    : await aiStopped(who) ? "AI 目前暫停使用，請自己寫在下面。其他功能照常。"
    : c.consents.ai_score.granted && !c.consents.ai_score.current ? "公司更新了告知，應徵者需要重新同意 AI 輔助，所以現在不能請 AI。請自己寫在下面，或先請應徵者用最新的連結重新選擇。"
    : !c.consents.ai_score.granted ? "應徵者還沒有同意 AI 輔助，或已經撤回，所以不能請 AI。請自己寫在下面，或先請應徵者用連結回答。" : null;
  return (
    <Shell>
      {head}
      {c.lead && oneLetter(c.name) && <p className="note bad">{ONE_LETTER}</p>}
      {waiting > 0 && <p className="note bad">應徵者有 {waiting} 筆要求等你處理。<a href="#requests">去處理</a></p>}

      <section className="card stack">
        <h2 className={css.tight}>應徵者連結</h2>
        <p>應徵者用自己的連結看公司的告知內容、選擇要不要同意，也能提出要求。系統不會自動寄信，要由你把連結傳給本人。連結 30 天內有效。</p>
        {over && <p className="note bad">這位應徵者已結案或停用，不能再產生連結。</p>}
        {!over && stuck && <p className="note bad">{stuck}{here.is_admin ? <Link href="/candidates/notice">到告知頁發布</Link> : "請公司管理員到「告知頁」發布新版本。"}</p>}
        <MakeLink id={c.id} live={live.map((i) => i.id)} ready={!stuck && !over} losing={lost} />
        <LiveLinks live={live} />
        {dead.length > 0 && (
          <details className={css.more}>
            <summary>過期或作廢的連結（{dead.length}）</summary>
            <ul>{dead.map((i) => <li key={i.id}>{when(i.created_at)} 產生，{i.state === "revoked" ? "已作廢" : "已過期"}</li>)}</ul>
          </details>
        )}
      </section>

      <Consents c={c} call={open} />

      <Work key={c.id} id={c.id} body={c.resume.body} follow_ups={c.resume.follow_ups} mark={c.resume.mark} person={`${c.name}\n${c.email}`} blocked={blocked} />

      <section className="card stack">
        <h2 className={css.tight}>誰來面試</h2>
        <p>指派後，對方看得到這位應徵者的履歷、追問和同意狀態，看不到連結與應徵者的要求。</p>
        {c.interviewers.length > 0 && (
          <ul className={`people ${css.last}`}>
            {c.interviewers.map((p) => (
              <li key={p.account_id}>
                <div className="who"><strong>{p.name ?? "已離開的成員"}</strong></div>
                <Form action={unassign} className="end" label={`移除 ${p.name ?? "已離開的成員"}`}>
                  <input type="hidden" name="candidate" value={c.id} /><input type="hidden" name="account" value={p.account_id} />
                  <Sure ask="移除後，對方馬上就看不到這位應徵者。確定移除？">移除</Sure>
                </Form>
              </li>
            ))}
          </ul>
        )}
        {free.length > 0 ? (
          <Form action={assign} className="row">
            <input type="hidden" name="candidate" value={c.id} />
            <label>面試官<select name="account" required defaultValue=""><option value="" disabled>請選擇</option>{free.map((p) => <option key={p.account_id} value={p.account_id}>{p.name}（{p.email}）</option>)}</select></label>
            <Sure ask="指派後，對方就看得到這位應徵者的履歷。確定指派？">指派</Sure>
          </Form>
        ) : <p>公司的成員都已指派。</p>}
      </section>

      <section className="card stack" id="requests">
        <h2 className={css.tight}>應徵者的要求</h2>
        {c.requests.length === 0 ? <p>目前沒有。應徵者用連結提出更正、重新評估或刪除時，會出現在這裡。</p> : (
          <ul className={css.requests}>
            {c.requests.map((r) => (
              <li key={r.id} className="stack">
                <div><h3>{KIND[r.kind]}</h3><p>{when(r.created_at)} 提出</p></div>
                {r.body && <p className="long">{r.body}</p>}
                {r.kind === "delete" && r.result === null && <p className="note bad">這只是要求，系統不會自動刪除資料。請先確認公司要怎麼處理，再把結果和時間寫給應徵者。</p>}
                <Reply id={r.id} result={r.result} by={r.handled_by} what={KIND[r.kind]} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </Shell>
  );
}
