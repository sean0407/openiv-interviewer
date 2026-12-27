// 桌面 App 用系統瀏覽器登入時開的頁面。連結誰都做得出來，所以：要本人按才給、按之前說清楚會怎樣、不自動轉走。
import type { Metadata } from "next";
import { headers } from "next/headers";
import { TenantProvider } from "../../../components/form.tsx";
import { messageOf, UserError } from "../../../core/errors.ts";
import { request } from "../../../core/live.ts";
import { forForm, signedIn } from "../../../core/session.ts";
import { choose } from "../actions.ts";
import css from "../interviews.module.css";
import { Allow } from "./allow.tsx";

export const metadata: Metadata = { title: "登入 OpenSaid App" };
type Asked = Record<string, string | string[] | undefined>;
/** 只知道這個瀏覽器在哪一種電腦上，看不到電腦名稱。 */
const computer = (agent: string) => (/iPhone|iPad|Android/.test(agent) ? "手機或平板" : /Macintosh/.test(agent) ? "Mac" : /Windows/.test(agent) ? "Windows 電腦" : "電腦");
/** 不轉到 /login：那裡登入完會回首頁，這一次請求就不見了。 */
const isSignedIn = () => forForm(null).then(() => true, (e) => { if (e instanceof UserError) return e.code !== "signed_out"; throw e; });

export default async function Device({ searchParams }: { searchParams: Promise<Asked> }) {
  const { challenge, state, error } = await searchParams, asked = request(challenge, state);
  if (!asked) return (
    <main className="login">
      <h1>這個登入連結不完整</h1>
      <p>請回到 OpenSaid App，重新按一次「登入」。</p>
      <a href="/" className="button">回到首頁</a>
    </main>
  );
  const hidden = <><input type="hidden" name="challenge" value={asked.challenge} /><input type="hidden" name="state" value={asked.state} /></>;
  const login = `/api/google/start?challenge=${asked.challenge}&state=${asked.state}`;
  const kind = computer((await headers()).get("user-agent") ?? "");
  const warning = <p className="note bad">不是你自己剛剛在 OpenSaid App 按「登入」的，就不要繼續。這個頁面如果是別人傳連結給你打開的，請直接關掉。</p>;

  if (!(await isSignedIn())) {
    const note = messageOf(typeof error === "string" ? error : undefined);
    return (
      <main className="login">
        <h1>登入 OpenSaid App</h1>
        {note && <p role="alert" className="note bad">{note}</p>}
        <p>這台 {kind} 上的 OpenSaid App 要登入。先用 Google 帳號登入，下一頁再由你決定要不要允許。</p>
        {warning}
        <a href={login} className="button main">用 Google 帳號登入</a>
      </main>
    );
  }
  const { all, here } = await signedIn();
  const others = all.filter((c) => c !== here);
  return (
    <main className="login">
      <h1>{here ? "允許這台電腦登入？" : "選擇公司"}</h1>
      <p>這台 {kind} 上的 OpenSaid App 要登入。</p>
      {here && <>
        <ul className={`card ${css.facts}`}>
          <li><strong>帳號</strong><span>{here.email}</span></li>
          <li><strong>公司</strong><span>{here.tenant_name}</span></li>
          <li><strong>允許之後</strong><span>這台電腦的 OpenSaid App 30 天內可以用你的身分看面試、收音和寫逐字稿。</span></li>
        </ul>
        {warning}
        <TenantProvider id={here.tenant_id}><Allow key={here.tenant_id}>{hidden}</Allow></TenantProvider>
        <p>不是這個帳號？<a href={login}>改用別的帳號登入</a></p>
      </>}
      {others.length > 0 && (
        <form action={choose} className="card stack">
          <p>{here ? "要改用另一家公司登入：" : "這台電腦要用哪一家公司登入？選好之後，下一步再決定要不要允許。"}</p>
          {hidden}
          {others.map((c) => <button key={c.tenant_id} name="tenant" value={c.tenant_id}>{c.tenant_name}</button>)}
        </form>
      )}
    </main>
  );
}
