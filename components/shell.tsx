import Link from "next/link";
import type { ReactNode } from "react";
import { signOut, switchCompany } from "../app/actions.ts";
import { context } from "../core/session.ts";
import { TenantProvider, Theme } from "./form.tsx";

export async function Shell({ children }: { children: ReactNode }) {
  const { here, all } = await context();
  return (
    <>
      <header>
        <div className="bar">
          <Link href="/" className="brand">{here.tenant_name}</Link>
          <nav aria-label="主選單">
            <Link href="/">職缺</Link>
            {here.is_admin && <Link href="/members">成員</Link>}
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
