// 第一次使用前、換了新版之後都先到這一頁。不用 components/shell.tsx：選單裡的頁面這時還不能用。
import type { Metadata } from "next";
import { Form, TenantProvider } from "../../components/form.tsx";
import { CompanyName } from "../../components/shell.tsx";
import { standing } from "../../core/legal.ts";
import { context } from "../../core/session.ts";
import { signOut } from "../actions.ts";
import { Doc } from "../legal/doc.tsx";
import css from "../legal/legal.module.css";
import { agree } from "./actions.ts";

export const metadata: Metadata = { title: "說明與條款" };

export default async function Agree() {
  const { here, all, inApp, run } = await context(true);
  const { now, mine, company, stop } = await run(standing);
  // 不同意也走得到的路，和各頁讓不讓人進去的條件一樣。管理的頁面不能在 App 裡用
  const [led] = stop ? await run((q) => q("select iv.leads_any() as yes")) : [];
  const roads = [
    (here.is_admin || led?.yes) && ["/closing", "結案、刪除、登記撤回與下載應徵者資料"],
    !inApp && ["/devices", "登入的電腦"],
    !inApp && here.is_admin && ["/pay", "購買紀錄與退款"],
    !inApp && here.is_admin && ["/leave", "不再使用，要匯出或刪除公司的資料"],
    !inApp && all.length > 1 && ["/choose", "換另一家公司"]
  ].filter((x) => x !== false && x !== undefined) as [string, string][];
  const texts = now.state === "ready" ? now : null, asking = stop === "agree_first" && texts !== null;
  // 只列這個人還沒同意的；代表公司的那一份只能在瀏覽器
  const own = asking && mine !== "yes" ? texts.user : null, owed = asking && here.is_admin && company !== "yes", firm = owed && !inApp ? texts.company : null;
  // App 攔下這個連結，走它自己的登出：還有字沒送出會先問
  const leave = (say: string) => (inApp ? <div><a href="tauri://localhost/sign-out" className="button">{say}</a></div> : <form action={signOut}><button>{say}</button></form>);
  return (
    <main>
      <div>
        <h1>{asking ? "使用前，請先看過說明與條款" : "說明與條款"}</h1>
        <p><CompanyName of={here} /><br />{here.name}</p>
        {asking && <p>{mine === "old" || company === "old" ? "內容換了新版，要再同意一次才能繼續使用。" : "同意之後才能開始使用。在那之前，你輸入的內容不會儲存，也不會送出去。"}</p>}
      </div>
      {!stop && <section className="card stack">
        <p>你已經同意現在的說明與條款，可以直接使用。</p>
        <p className={css.links}><a href="/">回到首頁</a><a href="/legal">再看一次全文</a></p>
      </section>}
      {stop === "legal_missing" && <p className="note bad">說明與條款還沒準備好，所以現在還不能使用。請晚一點再登入。</p>}
      {stop === "agree_admin" && <section className="card stack">
        <p>你的部分已經完成。還要等公司的管理員代表公司同意資料處理約定，才能開始使用。</p>
        <p>請聯絡你們公司的管理員，用瀏覽器登入 OpenSaid 處理。</p>
        <p className={css.links}><a href="/">管理員好了，再看一次</a><a href="/legal">看說明與條款全文</a></p>
      </section>}
      {own && <>
        <Doc id="privacy" title="隱私說明" version={own.version} text={own.privacy} />
        <Doc id="terms" title="服務條款" version={own.version} text={own.terms} />
      </>}
      {firm && <Doc id="dpa" title="資料處理約定" version={firm.version} text={firm.dpa} />}
      {owed && inApp && <p className="note bad">你是公司的管理員，還要代表公司同意資料處理約定。這一份不能在 OpenSaid App 裡同意，請打開電腦的瀏覽器，登入同一個網站處理。{!own && <>好了之後<a href="/">再看一次</a>。</>}</p>}
      {(own || firm) && <TenantProvider id={here.tenant_id} key={here.tenant_id}>
        <Form action={agree} className="card stack" label="同意說明與條款">
          <div>
            {own && <label className={css.tick}><input type="checkbox" name="user" value={own.version} /><span>我看過並同意隱私說明與服務條款（版本 {own.version}）</span></label>}
            {firm && <label className={css.tick}><input type="checkbox" name="company" value={firm.version} /><span>我有權代表公司，並代表「{here.tenant_name}」{here.tax && `（${here.tax}）`}同意資料處理約定（版本 {firm.version}）</span></label>}
          </div>
          <button className="main">同意並繼續</button>
        </Form>
      </TenantProvider>}
      {stop && <section className="card stack">
        {asking && <p>不同意就不能使用。我們不會記錄你不同意，帳號與公司的資料也不會變動，下次登入會再問一次。{inApp && "按下去會登出這台電腦。"}</p>}
        {leave(asking ? "不同意，登出" : "登出")}
      </section>}
      {roads[0] && stop && <section className="card stack" aria-labelledby="roads">
        <h2 id="roads" className={css.tight}>現在就能做的事</h2>
        <ul className={css.roads}>{roads.map(([to, name]) => <li key={to}><a href={to}>{name}</a></li>)}</ul>
      </section>}
    </main>
  );
}
