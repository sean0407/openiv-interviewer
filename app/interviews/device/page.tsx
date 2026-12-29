// 桌面 App 用系統瀏覽器登入時開的頁面。連結誰都做得出來，所以：要本人按才給、按之前說清楚會怎樣、不自動轉走。
import type { Metadata } from "next";
import { headers } from "next/headers";
import { TenantProvider } from "../../../components/form.tsx";
import { CompanyName } from "../../../components/shell.tsx";
import { messageOf, UserError } from "../../../core/errors.ts";
import { checkCode, request } from "../../../core/live.ts";
import { forForm, signedIn } from "../../../core/session.ts";
import { choose } from "../actions.ts";
import css from "../interviews.module.css";
import { Allow } from "./allow.tsx";

export const metadata: Metadata = { title: "登入 OpenSaid App" };
type Asked = Record<string, string | string[] | undefined>;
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
  // 伺服器不知道是哪一台電腦在要求，所以只說「有一台」，由本人比對數字
  const phone = /iPhone|iPad|Android/.test((await headers()).get("user-agent") ?? ""), digits = checkCode(asked.challenge);
  const who = <>
    <p>有一台電腦的 OpenSaid App 要登入。先看那台電腦的 App 畫面，上面的數字要和這裡一樣：</p>
    <p className={css.code}><span aria-hidden="true">{digits}</span><span className={css.spoken}>核對碼：{[...digits.replace(" ", "")].join("、")}</span></p>
    <p className="note bad">App 沒有顯示這組數字，或數字不一樣，就不要繼續。連結是別人傳給你的，也請直接關掉這一頁。{phone && "手機和平板上沒有 OpenSaid App，請改用你要登入的那台電腦打開。"}</p>
  </>;

  if (!(await isSignedIn())) {
    const note = messageOf(typeof error === "string" ? error : undefined);
    return (
      <main className="login">
        <h1>登入 OpenSaid App</h1>
        {note && <p role="alert" className="note bad">{note}</p>}
        {who}
        <p>數字一樣的話，先用 Google 帳號登入，下一頁再由你決定要不要允許。</p>
        <a href={login} className="button main">用 Google 帳號登入</a>
      </main>
    );
  }
  const { all, here, device } = await signedIn();
  // App 不能替別的 App 登入；動作（allow）自己也會擋
  if (device) return (
    <main className="login">
      <h1>允許 App 登入</h1>
      <p>請在瀏覽器操作。這一頁在 OpenSaid App 裡不能用。</p>
      <a href="/" className="button">回到首頁</a>
    </main>
  );
  const others = all.filter((c) => c !== here);
  return (
    <main className="login">
      <h1>{here ? "允許這個 App 登入？" : "選擇公司"}</h1>
      {who}
      {here && <>
        <ul className={`card ${css.facts}`}>
          <li><strong>帳號</strong><span>{here.email}</span></li>
          <li><strong>公司</strong><CompanyName of={here} /></li>
          <li><strong>允許之後</strong><span>顯示這組數字的那個 App，30 天內可以用你的身分看和修改這家公司的職缺（包括指派）、應徵者與面試，也能收音、寫逐字稿。它不能管理成員、購買或退款、發布告知頁，也不能換公司。</span></li>
        </ul>
        <TenantProvider id={here.tenant_id}><Allow key={here.tenant_id}>{hidden}</Allow></TenantProvider>
        <p>不是這個帳號？<a href={login}>改用別的帳號登入</a></p>
      </>}
      {others.length > 0 && (
        <form action={choose} className="card stack">
          <p>{here ? "要改用另一家公司登入：" : "App 要用哪一家公司登入？選好之後，下一步再決定要不要允許。"}</p>
          {hidden}
          {others.map((c) => <button key={c.tenant_id} name="tenant" value={c.tenant_id}><CompanyName of={c} /></button>)}
        </form>
      )}
    </main>
  );
}
