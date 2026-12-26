import { signedIn } from "../../core/session.ts";
import { signOut, switchCompany } from "../actions.ts";

export default async function Choose() {
  const { all } = await signedIn();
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
