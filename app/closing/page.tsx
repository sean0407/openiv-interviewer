import Link from "next/link";
import { notFound } from "next/navigation";
import { Shell } from "../../components/shell.tsx";
import { overview, type Person } from "../../core/closing.ts";
import { context } from "../../core/session.ts";
import { STATUS } from "../candidates/words.ts";
import css from "./closing.module.css";
import { Many } from "./many.tsx";
import { day, group, GROUPS } from "./words.ts";

const ABOUT = {
  要求刪除: "本人提出刪除要求。系統不會自動刪除，要由你決定並處理。",
  已停用: "過了最後一天還沒處理，面試官已經看不到。資料還在，請決定要不要刪除。",
  等待處理: "過了最後一天還沒處理，系統會停用，不會自動刪除。",
  還沒結案: "職缺已經結案，但這些人還在進行中。請勾選要結案的人。",
  本人同意留用: "本人同意公司留用資料，所以不會自動停用。本人撤回後，過了最後一天就會停用。"
} as const;
/** 一位目前的狀況。 */
const now = (p: Person) => (p.status === "closed" ? (p.kept ? "同意留用" : p.last_day ? `最後一天：${day(p.last_day)}` : "沒有結案時間的紀錄") : STATUS[p.status]);
/** 自己也沒交時，資料庫不讓我看別人交了沒。 */
const owing = (p: Person) => (p.locked ? "你還沒交評分" : p.owing[0] ? `還沒交評分：${p.owing.map((o) => o.name ?? "已離開的成員").join("、")}` : "");

export default async function Closing({ searchParams }: { searchParams: Promise<{ deleted?: string }> }) {
  const { deleted } = await searchParams, { run, here, stop } = await context(true);
  // 還沒同意說明與條款：職缺頁會被轉回 /agree，不放連結
  const free = !(await stop());
  const { jobs, people } = await run(overview);
  const leads = jobs.some((j) => j.mine), busy = jobs.filter((j) => j.still_open || j.waiting || j.disabled || j.asked);
  if (!here.is_admin && !leads) notFound();
  return (
    <Shell open>
      <h1>結案與刪除</h1>
      {deleted !== undefined && <p role="status" className="note ok">已刪除這位應徵者的資料。</p>}
      {leads && !people[0] && <p className="card">目前沒有要處理的應徵者。</p>}
      {GROUPS.map((name, i) => {
        const list = people.filter((p) => group(p) === name);
        return list[0] && (
          <section key={name} className="card stack" aria-labelledby={`g${i}`}>
            <div><h2 id={`g${i}`} className={css.tight}>{name}（{list.length}）</h2><p>{ABOUT[name]}</p></div>
            {name === "還沒結案" ? <Many list={list.map((p) => ({ id: p.id, name: p.name, job: p.job_title, live: p.live.map((m) => m.id), planned: p.planned, owing: owing(p) }))} /> : (
              <ul className={`people ${css.list}`}>
                {list.map((p) => <li key={p.id}><div className="who"><strong><Link href={`/closing/${p.id}`}>{p.name}</Link></strong><span>{p.job_title}</span><span>{now(p)}</span></div></li>)}
              </ul>
            )}
          </section>
        );
      })}
      {here.is_admin && (
        <section className="card stack" aria-labelledby="counts">
          <div><h2 id="counts" className={css.tight}>各職缺的數量</h2><p>只有職缺的負責人看得到是誰，也只有負責人能處理。提出刪除要求的那幾位，也可能算在其他數量裡。</p></div>
          {!busy[0] ? <p>目前沒有要處理的應徵者。</p> : (
            <ul className={`people ${css.list}`}>
              {busy.map((j) => (
                <li key={j.id}><div className="who">
                  <strong>{free ? <Link href={`/jobs/${j.id}`}>{j.title}</Link> : j.title}</strong>
                  <span>要求刪除 {j.asked} 位，已停用 {j.disabled} 位，等待處理 {j.waiting} 位，還沒結案 {j.still_open} 位</span>
                  {!j.led && <span className="note bad">這個職缺沒有負責人，請先指定新的負責人。</span>}
                </div></li>
              ))}
            </ul>
          )}
        </section>
      )}
    </Shell>
  );
}
