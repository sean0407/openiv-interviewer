import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { BrowserOnly } from "../../components/browser-only.tsx";
import { Form, TenantProvider } from "../../components/form.tsx";
import { CompanyName } from "../../components/shell.tsx";
import { as } from "../../core/db.ts";
import { markKey, view, type Stuck, type View } from "../../core/leave.ts";
import { forLeave } from "../../core/session.ts";
import { signOut } from "../actions.ts";
import { when } from "../candidates/words.ts";
import { ask, cancel, prepare } from "./actions.ts";
import css from "./leave.module.css";
import { Parts } from "./parts.tsx";
import { Typed } from "./typed.tsx";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "停止使用" };
const WHY: Record<Stuck, string> = {
  pending: "有付款還沒確定結果。通常一天內會有結果；超過一天請聯絡客服。",
  refund: "有退款正在處理。退款完成後才會刪除。",
  invoice: "有發票還沒開好，或退款後還沒作廢。處理完才會刪除。"
};

const Again = ({ to }: { to: string }) => (
  <div className="stack">
    <p className="note bad">為了安全，{to}要先重新登入，登入後 10 分鐘內完成。</p>
    {/* 一般連結：這是會轉到 Google 的頁，不能讓 Next 預先載入 */}
    <a href="/login?for=leave" className="button">重新登入</a>
  </div>
);

/** 產生之後照實際的份數說；公司的部分太大時不只一份。 */
function Which({ company, parts }: { company: number; parts: number }) {
  const span = (from: number, to: number) => (from === to ? `第 ${from} 份` : `第 ${from} 到 ${to} 份`);
  return <p>{span(1, company)}是公司資料{parts > company && `，${span(company + 1, parts)}是應徵者`}。請下載每一份，少一份就少一部分資料。</p>;
}

const Off = () => <p className="note bad">現在還不能要求刪除，因為系統的設定還沒完成。請聯絡客服；匯出照常。</p>;

/** ready：主機設好了比對密鑰，才收刪除的要求。 */
function One({ v, name, tax, fresh, ready }: { v: View; name: string; tax?: string; fresh: boolean; ready: boolean }) {
  const backup = v.backup_days === null ? "備份還會留幾天，公司還沒有發布告知頁，請問系統的客服。" : `備份裡的資料最多還會留 ${v.backup_days} 天。`;
  const stuck = v.stuck[0] && <div><p>現在還不能刪除，要先處理完這些事：</p><ul className={css.facts}>{v.stuck.map((s) => <li key={s}>{WHY[s]}</li>)}</ul></div>;
  const credits = v.credits > 0 && <p className="note bad">還有 {v.credits} 場沒用完。{v.due_at ? "要處理這些場次，請先聯絡客服。" : "要處理這些場次，請先聯絡客服，再要求刪除。"}</p>;
  return (
    <>
      {v.status === "suspended" && <p className="note bad">這家公司目前停用中。你還是可以在這裡匯出和要求刪除資料。</p>}
      {v.due_at && (
        <section className="card stack" aria-labelledby="waiting">
          <h2 id="waiting" className={css.tight}>等待刪除</h2>
          <p><strong>{v.asked_name}</strong>在 {when(v.asked_at!)}要求刪除公司的全部資料。</p>
          <p><strong>{when(v.due_at)}之後就會刪除。</strong>開始刪除之前，任何一位公司管理員都可以取消。</p>
          <p>這段時間不能開始新的面試，也不能購買場次。已經開始的面試、看資料和匯出照常。</p>
          {stuck}{credits}
          <Form action={cancel}><button className="main">取消刪除</button></Form>
        </section>
      )}
      <section className="card stack" aria-labelledby="export">
        <h2 id="export" className={css.tight}>匯出整家公司的資料</h2>
        <p>檔案會分成好幾份，可以用試算表打開。前面是公司資料：成員、職缺、評分標準、告知、場次和付款。後面是應徵者：履歷、逐字稿、交過的評分和決定，一份最多 50 位；資料很多的人，一個人會分成連著的好幾份。</p>
        <p>已停用的應徵者不會放進來。檔案裡有很多人的個人資料，請放在安全的地方。</p>
        {v.export_id && <div className={css.parts}><p>{when(v.export_at!)}產生，{when(v.export_until!)}以前可以下載。只有你能下載這一次的檔案。</p><Which company={v.export_company!} parts={v.export_parts!} /><Parts key={v.export_id} id={v.export_id} parts={v.export_parts!} company={v.export_company!} /></div>}
        {fresh ? <Typed name={name} tax={tax} action={prepare}>{v.export_id ? "重新產生" : "產生匯出檔"}</Typed> : <Again to={v.export_id ? "重新產生" : "產生匯出檔"} />}
      </section>
      {!v.due_at && (
        <section className={`card stack ${css.wipe}`} aria-labelledby="wipe">
          <h2 id="wipe" className={css.tight}>刪除整家公司的資料</h2>
          <ul className={css.facts}>
            <li>會刪除 {v.people} 位應徵者的履歷、逐字稿、評分和決定，還有全部的職缺、成員和登入的電腦。</li>
            <li>要求後有 7 天可以取消。<strong>7 天後開始刪除，刪除後不能復原。</strong></li>
            <li>這 7 天不能開始新的面試，也不能購買場次。</li>
            <li>付款和發票的紀錄依法要保留，包含抬頭和統編；和人有關的欄位會拿掉。</li>
            <li>有登記統編的，會留一個由統編算出來的比對值，只用來判斷是不是重新註冊。沒有我們保管的密鑰，不能從它還原成統編。</li>
            <li>{backup}</li>
          </ul>
          {stuck}{credits}
          {!ready ? <Off /> : fresh ? <Typed name={name} tax={tax} action={ask} ask={`要求刪除「${name}」${tax ? `（${tax}）` : ""}的全部資料？7 天內可以取消，之後不能復原。`}>要求刪除</Typed> : <Again to="要求刪除" />}
        </section>
      )}
    </>
  );
}

export default async function Leave({ searchParams }: { searchParams: Promise<{ company?: string | string[] }> }) {
  const s = await forLeave();
  if (!s) redirect("/login?for=leave");
  if (s.inApp) return <BrowserOnly title="停止使用" open />;
  const { company } = await searchParams, only = s.companies.length === 1 ? s.companies[0] : undefined;
  const here = s.companies.find((c) => c.tenant_id === company) ?? only;
  const v = here && here.status !== "deleting" ? await as({ me: s.me, tenant: here.tenant_id }, view) : null;
  return (
    <main>
      <div>
        <h1>停止使用</h1>
        {here && <p className={css.name}><CompanyName of={here} /></p>}
        <p><a href="/">回到首頁</a></p>
      </div>
      {!s.companies[0] && <p className="card">只有公司管理員能匯出或刪除整家公司的資料。請找你們公司的管理員處理。</p>}
      {!here && s.companies[0] && (
        <section className="card stack" aria-labelledby="which">
          <h2 id="which" className={css.tight}>要處理哪一家公司？</h2>
          {s.companies.map((c) => <a key={c.tenant_id} href={`/leave?company=${c.tenant_id}`} className={css.name}><CompanyName of={c} /></a>)}
        </section>
      )}
      {here?.status === "deleting" && <p className="card">這家公司的資料正在刪除，不能取消了。</p>}
      {v && here && <TenantProvider id={here.tenant_id} key={here.tenant_id}><One v={v} name={here.tenant_name} tax={here.tax} fresh={s.fresh} ready={markKey() !== null} /></TenantProvider>}
      <form action={signOut}><button className="quiet">登出</button></form>
    </main>
  );
}
