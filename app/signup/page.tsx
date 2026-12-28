import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Form } from "../../components/form.tsx";
import { legal } from "../../core/legal.ts";
import { COOKIE, say, signupStopped, site, unpack } from "../../core/signup.ts";
import { apply } from "./actions.ts";
import { Clear } from "./clear.tsx";
import css from "../legal/legal.module.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "註冊公司" };

export default async function Signup() {
  const kept = unpack((await cookies()).get(COOKIE)?.value);
  // 回來改資料時，不用全部重打
  const was = kept && "form" in kept ? kept.form : undefined, texts = legal();
  return (
    <main className="login">
      <h1>註冊公司，試用 3 場面試</h1>
      {await signupStopped() ? <>
        <p className="note bad">{say("signup_stopped")}</p>
        {kept && "done" in kept && <p className="note ok">你剛才已經開通了，<a href="/signup/code">看開通結果與登入</a>。</p>}
      </> : site().mailer && texts.state !== "missing" ? <>
        <ul className="list">
          <li>請填公司 Email，不能用 Gmail 這類個人信箱。</li>
          <li>開通後，要用這個 Email 以 Google 帳號登入。請先確認它能登入 Google。</li>
          <li>同一個統一編號只能試用一次。</li>
        </ul>
        {kept && "done" in kept && <p className="note ok">你剛才已經開通了，<a href="/signup/code">看開通結果與登入</a>。</p>}
        {/* 清除之後要換一張新的表單，欄位才會變空白 */}
        <Form key={was ? "back" : "new"} action={apply} className="card stack">
          <label>公司名稱<input name="company" required autoComplete="organization" defaultValue={was?.company} /></label>
          <label>統一編號（8 位數字）<input name="tax" required inputMode="numeric" autoComplete="off" defaultValue={was?.tax} /></label>
          <label>公司 Email<input name="email" type="email" required autoComplete="email" defaultValue={was?.email} /></label>
          <label>你的姓名<input name="name" required autoComplete="name" defaultValue={was?.name} /></label>
          {/* 開新分頁：填到一半的不會不見。回來改資料也要重新勾 */}
          {texts.state === "ready" && <div>
            <label className={css.tick}><input type="checkbox" name="agreed" value={texts.user.version} required /><span>我看過並同意隱私說明與服務條款（版本 {texts.user.version}）</span></label>
            <a href="/legal" target="_blank" rel="noopener">看隱私說明與服務條款</a>
          </div>}
          <button className="main">寄驗證碼給我</button>
        </Form>
        {kept && <Clear />}
      </> : <p className="note bad">{say("signup_off")}</p>}
      <p>已經有帳號？<a href="/login">回到登入</a></p>
    </main>
  );
}
