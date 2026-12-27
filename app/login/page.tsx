import { messageOf } from "../../core/errors.ts";
import { devLogin } from "../../core/session.ts";
import { signInDev } from "../actions.ts";

export const dynamic = "force-dynamic";
const TRY = [["lead@a.test", "甲公司負責人"], ["admin@a.test", "甲公司管理員"], ["iv@a.test", "甲公司面試官"], ["admin@b.test", "乙公司管理員"], ["both@x.test", "兩家公司的面試官"], ["both.admin@x.test", "兩家公司的管理員"]];

export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  const { error } = await searchParams;
  const note = messageOf(typeof error === "string" ? error : undefined);
  return (
    <main className="login">
      <h1>面試官</h1>
      <p>同一職缺用同一套標準，一起面試、各自評分。</p>
      {note && <p role="alert" className="note bad">{note}</p>}
      {/* 一般連結：這是會轉到 Google 的 API，不能讓 Next 預先載入 */}
      <a href="/api/google/start" className="button main">用 Google 帳號登入</a>
      <p>要先由公司管理員把你的 Email 加入，才能登入。</p>
      <p>公司還沒註冊？<a href="/signup">註冊公司，試用 3 場</a></p>
      {(await devLogin()) && (
        <form action={signInDev} className="card stack">
          <h2>本機測試登入</h2>
          {TRY.map(([email, who]) => <button key={email} name="email" value={email}>{who}</button>)}
        </form>
      )}
    </main>
  );
}
