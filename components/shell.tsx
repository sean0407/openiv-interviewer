import Link from "next/link";
import type { ReactNode } from "react";
import { signOut, switchCompany } from "../app/actions.ts";
import { context, type Company, type Open } from "../core/session.ts";
import { when } from "../app/candidates/words.ts";
import { MESSAGES } from "../core/errors.ts";
import { view } from "../core/leave.ts";
import { TenantProvider, Theme } from "./form.tsx";

/** 給人分辨是哪一家的公司名稱：同名的多一行統編。 */
export const CompanyName = ({ of: c }: { of: Pick<Company, "tenant_name" | "tax"> }) => <span>{c.tenant_name}{c.tax && <><br />{c.tax}</>}</span>;

/** open：頁面自己叫 context() 時給了什麼，這裡就給一樣的。 */
export async function Shell({ children, open }: { children: ReactNode; open?: Open }) {
  const { here, all, run, inApp, stop } = await context(open);
  // 還不能用（沒同意說明與條款）時，只放打得開的連結。進行中那一場的頁面打得開，其他頁還是打不開，所以不看 open
  const usable = !(await stop());
  // 負責職缺的人看得到告知頁，和資料庫規則一樣；管理員要自己參與某個職缺，或被指派了應徵者，才有應徵者可看；有看得到的面試，才有評分可看
  const [on] = await run((q) => q("select iv.leads_any() as lead, exists (select 1 from iv.job_members where account_id = iv.me()) or exists (select 1 from iv.assignments where account_id = iv.me()) as meets, exists (select 1 from iv.interviews) as rates, iv.tax_lost() as lost"));
  const leaving = here.is_admin ? await run(view) : null;
  return (
    <>
      <header>
        <div className="bar">
          {/* 不用 <CompanyName>：名稱太長要在這裡截掉，包一層就截不到 */}
          <Link href={usable ? "/" : "/agree"} className="brand">{here.tenant_name}{here.tax && <><br />{here.tax}</>}</Link>
          {(usable || here.is_admin) && <nav aria-label="主選單">
            {usable && <Link href="/">職缺</Link>}
            {usable && (!here.is_admin || on!.meets) && <Link href="/candidates">應徵者</Link>}
            {usable && (!here.is_admin || on!.meets) && <Link href="/interviews">面試</Link>}
            {usable && (!here.is_admin || on!.rates) && <Link href="/scores">評分</Link>}
            {usable && here.is_admin && <Link href="/members">成員</Link>}
            {/* 不能用 <Link>：付款頁的安全規則要整頁載入才會換 */}
            {here.is_admin && <a href="/pay">購買場次</a>}
            {usable && (here.is_admin || on!.lead) && <Link href="/candidates/notice">告知頁</Link>}
          </nav>}
          <details key={here.tenant_id}>
            <summary><span className="long-name">{here.name}</span><span className="short">選單</span></summary>
            <div className="menu">
              <p><strong>{here.name}</strong><br />{here.email}</p>
              {all.length > 1 && (
                <form action={switchCompany}>
                  <p>切換公司</p>
                  {all.map((c) => <button key={c.tenant_id} name="tenant" value={c.tenant_id} className="quiet" disabled={c.tenant_id === here.tenant_id}><CompanyName of={c} /></button>)}
                </form>
              )}
              <Theme />
              {!inApp && <Link href="/devices" className="button quiet">登入的電腦</Link>}
              {/* App 攔下這個連結，走它自己的登出：還有字沒送出會先問 */}
              {inApp ? <a href="tauri://localhost/sign-out" className="button quiet">登出</a> : <form action={signOut}><button className="quiet">登出</button></form>}
            </div>
          </details>
        </div>
      </header>
      <main><TenantProvider id={here.tenant_id} key={here.tenant_id}>{on!.lost && <p className="note bad">{MESSAGES.tax_id_lost}</p>}{leaving?.due_at && <p className="note bad">{leaving.asked_name}要求刪除公司的全部資料，{when(leaving.due_at)}之後就會刪除。<a href={`/leave?company=${here.tenant_id}`}>查看或取消</a></p>}{children}</TenantProvider></main>
    </>
  );
}
