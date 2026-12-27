import { redirect } from "next/navigation";
import { signedIn } from "../../core/session.ts";
import { signOut, switchCompany } from "../actions.ts";

export default async function Choose() {
  const { all, device } = await signedIn();
  // App 的登入只有一家公司，沒得選；登出要走 App 自己的流程
  if (device) redirect("/");
  return (
    <main className="login">
      <h1>選擇公司</h1>
      <form action={switchCompany} className="card stack">
        {all.map((c) => <button key={c.tenant_id} name="tenant" value={c.tenant_id}>{c.tenant_name}</button>)}
      </form>
      <form action={signOut} className="stack"><button className="quiet">登出</button></form>
    </main>
  );
}
