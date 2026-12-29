import Link from "next/link";
import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { Shell } from "../../../components/shell.tsx";
import { callOpen } from "../../../core/call.ts";
import { given } from "../../../core/candidates.ts";
import { person, type Person } from "../../../core/closing.ts";
import { UserError } from "../../../core/errors.ts";
import { context } from "../../../core/session.ts";
import { Consents, LiveLinks } from "../../candidates/[id]/given.tsx";
import { Sure } from "../../candidates/confirm.tsx";
import { STATUS, TONE, when } from "../../candidates/words.ts";
import { close } from "../actions.ts";
import css from "../closing.module.css";
import { day } from "../words.ts";
import { Save } from "./save.tsx";
import { Wipe } from "./wipe.tsx";

/** 今天的台灣日期，和最後一天同一種寫法（2027-01-05）。 */
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

function Close({ p }: { p: Person }) {
  const names = p.owing.map((o) => o.name ?? "已離開的成員").join("、");
  return (
    <section className="card stack" aria-labelledby="close">
      <h2 id="close" className={css.tight}>結案</h2>
      <ul className={css.facts}>
        <li>{p.live[0] ? `${p.live.length} 場正在進行的面試會馬上結束，正在收音的電腦也會停下來；最後幾句如果還沒存到公司，會刪掉。` : "目前沒有正在進行的面試。"}{p.planned > 0 && `${p.planned} 場排好的面試會取消。`}</li>
        {p.owing[0] && <li>{p.locked ? `你自己還沒交評分，所以看不到別人交了沒有。可能還沒交的人：${names}。` : `還沒交評分的人：${names}。`}結案後不能再交。</li>}
        <li>{p.kept ? "本人同意留用資料，所以不會自動停用。如果本人撤回，結案 30 天後就會停用。" : "結案 30 天後，如果還沒處理，系統會停用這位應徵者，面試官就看不到了。系統不會自動刪除資料。"}</li>
        <li>結案後不能再面試、評分或決定，也不能改回進行中。</li>
      </ul>
      <Form action={close} className="stack">
        <input type="hidden" name="candidate" value={p.id} />
        {p.live.map((m) => <input key={m.id} type="hidden" name="live" value={m.id} />)}
        <Sure className="main" ask={`確定結案？${p.live[0] ? `${p.live.length} 場正在進行的面試會馬上結束。` : ""}${p.owing[0] ? "還沒交的評分不能再交。" : ""}結案後不能改回進行中。`}>結案</Sure>
      </Form>
    </section>
  );
}

export default async function One({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params, { run, inApp, stop } = await context(true);
  // 還沒同意說明與條款：應徵者頁與評分頁會被轉回 /agree，不放連結
  const free = !(await stop());
  const { p, g } = await run(async (q) => ({ p: await person(q, id), g: await given(q, id) })).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  const live = g.invites.filter((i) => i.state === "active");
  return (
    <Shell open>
      <div>
        <div className="head"><h1>{p.name}</h1><span className={`chip ${TONE[p.status]}`}>{STATUS[p.status]}</span></div>
        <p>應徵：{p.job_title}</p>
        <p>{free && <><Link href={`/candidates/${p.id}`}>應徵者資料</Link>　</>}<Link href="/closing">回到結案與刪除</Link></p>
      </div>
      {p.asked && <p className="note bad">本人要求刪除資料。系統不會自動刪除，請決定怎麼處理。刪除後，本人的連結也會失效，看不到你寫的回覆，所以要用別的方式告訴本人。{free && <Link href={`/candidates/${p.id}#requests`}>看本人的要求</Link>}</p>}
      {p.status === "active" ? <Close p={p} /> : (
        <section className="card" aria-labelledby="now">
          <h2 id="now">目前狀態</h2>
          <p>{p.closed_at ? `${when(p.closed_at, false)}結案。` : "沒有結案時間的紀錄。"}{p.status === "disabled" ? `${p.disabled_at ? `${when(p.disabled_at, false)}已停用` : "已停用"}，面試官看不到這位應徵者的資料，也不能恢復。資料還在，要刪除請按最下面的「永久刪除」。`
            : !p.last_day ? "系統不會自動停用這位應徵者，請自己決定要不要刪除資料。" : p.kept ? `本人同意留用資料，所以不會自動停用。如果本人撤回，${p.last_day < today() ? "會馬上停用" : `過了 ${day(p.last_day)}就會停用`}。` : `可以處理的最後一天是 ${day(p.last_day)}。過了這天還沒處理，系統會停用這位應徵者，不會自動刪除。`}</p>
        </section>
      )}
      <Consents c={{ id: p.id, status: p.status, consents: g.consents }} call={callOpen()} />
      {live[0] && <section className="card stack" aria-labelledby="links">
        <h2 id="links" className={css.tight}>應徵者連結</h2>
        <p>本人用連結看告知內容、改變選擇、提出要求。不想讓人再打開，就把它作廢。</p>
        <LiveLinks live={live} />
      </section>}
      <section className="card stack" aria-labelledby="save">
        <h2 id="save" className={css.tight}>下載</h2>
        <p>給應徵者的副本有履歷、同意與要求的紀錄、逐字稿，沒有評分和決定。系統不會寄出，要由你交給本人。</p>
        {!inApp && <Save id={p.id} kind="copy">下載給應徵者的副本</Save>}
        <p>公司留存檔另外有交過的評分、AI 評分和決定，可以用試算表打開。檔案裡有個人資料，請放在安全的地方。</p>
        {p.status === "disabled" ? <p className="note bad">這位應徵者已停用，公司不能再下載留存檔。</p>
          : p.locked ? <p className="note bad">{p.status === "active" ? <>你還沒交出自己的評分，不能下載公司留存檔。請先到{free ? <Link href="/scores">評分</Link> : "「評分」"}交出。</> : "你沒有交出自己的評分，結案後也不能再交，所以不能下載公司留存檔。"}</p>
          : !inApp && <Save id={p.id} kind="company">下載公司留存檔</Save>}
        {inApp && <p>OpenSaid App 裡不能下載檔案。請打開電腦的瀏覽器，登入同一個網站再下載。</p>}
        {p.exported_at && <p>上次下載：{when(p.exported_at)}</p>}
      </section>
      <section className={`card stack ${css.wipe}`} aria-labelledby="wipe">
        <h2 id="wipe" className={css.tight}>刪除資料</h2>
        {p.status === "active" ? <p>要先結案，才能刪除資料。</p> : (
          <>
            <ul className={css.facts}>
              <li>會刪除這位應徵者的履歷、逐字稿、評分、決定、同意與要求的紀錄、連結和面試。</li>
              <li><strong>刪除後不能復原。</strong>要留存的檔案，請先下載。</li>
              <li>{p.backup_days === null ? "備份還會留幾天，公司還沒有發布告知頁，請問公司的管理員。" : `備份裡的資料最多還會留 ${p.backup_days} 天。`}</li>
              <li>會留下公司、職缺、時間與沒有姓名的操作紀錄。</li>
              <li>面試官的電腦裡如果還有沒存到公司的句子，要等那位面試官打開 OpenSaid App、連上網路後才會刪掉。</li>
            </ul>
            <Wipe key={p.id} id={p.id} name={p.name} />
          </>
        )}
      </section>
    </Shell>
  );
}
