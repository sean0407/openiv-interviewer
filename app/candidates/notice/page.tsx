// 告知頁：應徵者打開連結時看到的公司說明。管理員發布，負責人只能看。
import { notFound } from "next/navigation";
import { BrowserOnly } from "../../../components/browser-only.tsx";
import { Shell } from "../../../components/shell.tsx";
import { notices, type Notice } from "../../../core/candidates.ts";
import { context } from "../../../core/session.ts";
import css from "../candidates.module.css";
import { mailto, noContact, when } from "../words.ts";
import { Write } from "./write.tsx";

const Version = ({ n }: { n: Notice }) => (
  <>
    <ul className={css.facts}>
      <li><strong>發布時間</strong><span>{when(n.published_at)}</span></li>
      <li><strong>備份保留</strong><span>{n.backup_days} 天</span></li>
      <li><strong>聯絡 Email</strong><span>{noContact(n.contact_email) ? "沒有填" : <a href={mailto(n.contact_email)}>{n.contact_email}</a>}</span></li>
    </ul>
    <p className="long">{n.body}</p>
  </>
);

export default async function NoticePage() {
  const { run, here, inApp } = await context();
  const { all, sees } = await run(async (q) => ({ all: await notices(q), sees: here.is_admin || (await q("select iv.leads_any() as yes"))[0]!.yes === true }));
  if (!sees) notFound();
  if (inApp) return <BrowserOnly title="告知頁" />;
  const [now, ...old] = all;
  const missing = now && noContact(now.contact_email);
  return (
    <Shell>
      <h1>告知頁</h1>
      <p>應徵者打開專屬連結時，會先看到這裡的內容，再決定要不要同意。發布過才能產生應徵者連結。</p>
      {missing && <p className="note bad">{here.is_admin
        ? "目前這一版沒有聯絡 Email，應徵者不知道要找誰，也不能再產生新的連結。請在下面填好 Email，發布新版本。"
        : "目前這一版沒有聯絡 Email，不能再產生新的連結。請公司管理員到這一頁發布新版本。"}</p>}
      {!now && <p className="note bad">{here.is_admin ? "還沒有發布過告知頁。請填好下面的內容再發布。" : "還沒有發布過告知頁。請公司管理員到這一頁發布。"}</p>}
      {here.is_admin && (
        <section className="card stack">
          <h2 className={css.tight}>{now ? "修改並發布新版本" : "撰寫告知頁"}</h2>
          <div>
            <p>內容請寫清楚：</p>
            <ul className={css.dots}>
              <li>公司為什麼要蒐集這些資料、會用在哪裡</li>
              <li>會蒐集哪些資料，例如履歷、面試紀錄</li>
              <li>哪些人看得到，會不會交給公司以外的單位</li>
              <li>資料保留多久，什麼時候刪除</li>
            </ul>
            <p>公司名稱、職缺、三項同意的說明、怎麼撤回與提出要求，系統會自動寫在應徵者的頁面上，不用重複。</p>
          </div>
          <Write now={now ? { version: now.version, body: now.body, backup_days: now.backup_days, contact: missing ? undefined : now.contact_email } : null} />
        </section>
      )}
      {now && <section className="card stack"><h2 className={css.tight}>目前的版本（第 {now.version} 版）</h2><Version n={now} /></section>}
      {old.length > 0 && (
        <section className="card">
          <h2>以前的版本</h2>
          {old.map((n) => <details key={n.version} className={css.more}><summary>第 {n.version} 版，{when(n.published_at, false)}發布</summary><div className="stack"><Version n={n} /></div></details>)}
        </section>
      )}
    </Shell>
  );
}
