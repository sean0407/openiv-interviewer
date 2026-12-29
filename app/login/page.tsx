import { messageOf } from "../../core/errors.ts";
import { devLogin } from "../../core/session.ts";
import { signInDev } from "../actions.ts";
import css from "./login.module.css";
import logo from "../icon.svg"; // 和瀏覽器分頁的小圖示是同一個檔

export const dynamic = "force-dynamic";
const TRY = [["lead@a.test", "甲公司負責人"], ["admin@a.test", "甲公司管理員"], ["iv@a.test", "甲公司面試官"], ["admin@b.test", "乙公司管理員"], ["both@x.test", "兩家公司的面試官"], ["both.admin@x.test", "兩家公司的管理員"]];

export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string | string[]; for?: string | string[] }> }) {
  const { error, for: goal } = await searchParams, leave = goal === "leave";
  const note = messageOf(typeof error === "string" ? error : undefined);
  return (
    <main className="login">
      {/* 標誌是裝飾，名稱就在旁邊。不用 next/image：SVG 不需要縮圖，它還會加行內樣式 */}
      <div className={css.brand}><img src={logo.src} alt="" width="40" height="40" />{leave ? <p>OpenSaid</p> : <h1>OpenSaid</h1>}</div>
      {leave && <h1>停止使用</h1>}
      <p>{leave ? "匯出或刪除整家公司的資料，只有公司管理員能做，而且要重新登入一次。公司停用中也可以。" : "問對題目，看出合不合適"}</p>
      <section aria-label="登入" className={`card ${css.card}`}>
        {note && <p role="alert" className="note bad">{note}</p>}
        {/* 一般連結：這是會轉到 Google 的 API，不能讓 Next 預先載入 */}
        <a href={leave ? "/api/google/start?for=leave" : "/api/google/start"} className="button main">用 Google 帳號登入</a>
        {!leave && <p className={css.hint}>要先由公司管理員把你的 Email 加入，才能登入。</p>}
      </section>
      <div className={css.more}>
        {leave ? <p><a href="/login">回到一般登入</a></p> : <>
          <p>公司還沒註冊？<a href="/signup">註冊公司，試用 3 場</a></p>
          <p>公司停用中，要匯出或刪除資料？<a href="/login?for=leave">管理員從這裡登入</a></p>
        </>}
      </div>
      {(await devLogin()) && (
        <form action={signInDev} className="card stack">
          <h2>本機測試登入</h2>
          {leave && <input type="hidden" name="for" value="leave" />}
          {TRY.map(([email, who]) => <button key={email} name="email" value={email}>{who}</button>)}
        </form>
      )}
    </main>
  );
}
