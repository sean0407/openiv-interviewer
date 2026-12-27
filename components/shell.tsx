import Link from "next/link";
import type { ReactNode } from "react";
import { signOut, switchCompany } from "../app/actions.ts";
import { context } from "../core/session.ts";
import { TenantProvider, Theme } from "./form.tsx";

export async function Shell({ children }: { children: ReactNode }) {
  const { here, all, run } = await context();
  // 負責職缺的人看得到告知頁，和資料庫規則一樣；管理員自己沒有參與任何職缺時，看不到應徵者
  const [on] = await run((q) => q("select iv.leads_any() as lead, exists (select 1 from iv.job_members where account_id = iv.me()) as job"));
  return (
    <>
      <header>
        <div className="bar">
          <Link href="/" className="brand">{here.tenant_name}</Link>
          <nav aria-label="主選單">
            <Link href="/">職缺</Link>
            {(!here.is_admin || on!.job) && <Link href="/candidates">應徵者</Link>}
            {here.is_admin && <Link href="/members">成員</Link>}
            {(here.is_admin || on!.lead) && <Link href="/candidates/notice">告知頁</Link>}
          </nav>
          <details key={here.tenant_id}>
            <summary><span className="long-name">{here.name}</span><span className="short">選單</span></summary>
            <div className="menu">
              <p><strong>{here.name}</strong><br />{here.email}</p>
              {all.length > 1 && (
                <form action={switchCompany}>
                  <p>切換公司</p>
                  {all.map((c) => <button key={c.tenant_id} name="tenant" value={c.tenant_id} className="quiet" disabled={c.tenant_id === here.tenant_id}>{c.tenant_name}</button>)}
                </form>
              )}
              <Theme />
              <form action={signOut}><button className="quiet">登出</button></form>
            </div>
          </details>
        </div>
      </header>
      <main><TenantProvider id={here.tenant_id} key={here.tenant_id}>{children}</TenantProvider></main>
    </>
  );
}
