import { notFound } from "next/navigation";
import { Fragment } from "react";
import { BrowserOnly } from "../../components/browser-only.tsx";
import { Form } from "../../components/form.tsx";
import { RoleNotices } from "../../components/role-notices.tsx";
import { Shell } from "../../components/shell.tsx";
import * as h from "../../core/hiring.ts";
import { group, list as moved } from "../../core/roles.ts";
import { context } from "../../core/session.ts";
import { addPerson, editPerson } from "../actions.ts";

export default async function Members() {
  const { run, here, inApp } = await context();
  if (!here.is_admin) notFound();
  if (inApp) return <BrowserOnly title="成員" />;
  const { list, roles } = await run(async (q) => ({ list: await h.people(q), roles: group(await moved(q)) }));
  return (
    <Shell>
      <h1>成員</h1>
      <RoleNotices groups={roles} />
      <section className="card">
        <h2>加入成員</h2>
        <Form action={addPerson} className="stack clears">
          <div className="pair">
            <label>姓名<input name="name" required maxLength={60} autoComplete="off" /></label>
            <label>Google 帳號 Email<input name="email" type="email" required maxLength={254} autoComplete="off" /></label>
          </div>
          <div className="checks"><label><input type="checkbox" name="hire" />可開職缺</label><label><input type="checkbox" name="admin" />公司管理員</label></div>
          <p>沒有勾選的人是面試官，只看得到被指派的職缺。</p>
          <button className="main">加入</button>
        </Form>
      </section>
      <section className="card">
        <h2>目前成員（{list.length}）</h2>
        <div className="stack">
          <p>停用後，這個人登入 OpenSaid App 的電腦會全部登出；重新啟用後，要在電腦上重新登入。</p>
          <ul className="people">
            {list.map((p) => (
              <li key={p.account_id}>
                <div className="who"><strong>{p.name}</strong><span>{p.email}</span></div>
                <Form action={editPerson} className="checks" label={`${p.name} 的權限`}>
                  <Fragment key={p.version}>
                  <input type="hidden" name="account" value={p.account_id} /><input type="hidden" name="version" value={p.version} />
                  <label><input type="checkbox" name="hire" defaultChecked={p.can_hire} />可開職缺</label>
                  <label><input type="checkbox" name="admin" defaultChecked={p.is_admin} />管理員</label>
                  <label><input type="checkbox" name="active" defaultChecked={p.active} />啟用</label>
                  </Fragment>
                  <button>儲存</button>
                </Form>
              </li>
            ))}
          </ul>
        </div>
      </section>
      <section className="card">
        <h2>停止使用</h2>
        <p>可以匯出整家公司的資料，或要求刪除。</p>
        {/* 不能用 <Link>：那一頁要重新登入，也不在這個選單裡 */}
        <p><a href={`/leave?company=${here.tenant_id}`}>匯出或刪除公司資料</a></p>
      </section>
    </Shell>
  );
}
