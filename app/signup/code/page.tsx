import type { Metadata } from "next";
import { cookies } from "next/headers";
import { afterEnter, COOKIE, say, unpack } from "../../../core/signup.ts";
import { Clear } from "../clear.tsx";
import { Enter } from "./enter.tsx";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "輸入驗證碼" };

export default async function Code() {
  const kept = unpack((await cookies()).get(COOKIE)?.value);
  if (!kept) return (
    <main className="login">
      <h1>要重新申請</h1>
      <p>{say("signup_lost")}</p>
      <a href="/signup" className="button main">重新填寫</a>
      <p>已經開通過？<a href="/login">回到登入</a></p>
    </main>
  );
  if ("done" in kept) return (
    <main className="login">
      <h1>公司已開通</h1>
      <p role="status" className="note ok">{kept.trial === false ? "這個統編以前用過 3 場試用，所以這次沒有再送。要開始面試，請先購買場次；手動方式不扣場數。" : "送你的 3 場試用面試已經可以用了。"}</p>
      <p>請用 {kept.done} 這個 Google 帳號登入。</p>
      {/* 一般連結：這是會轉到 Google 的 API，不能讓 Next 預先載入 */}
      <a href="/api/google/start" className="button main">用 Google 帳號登入</a>
      <Clear />
    </main>
  );
  return (
    <main className="login">
      <h1>輸入驗證碼</h1>
      <Enter email={kept.email} unsent={kept.sent ? null : say("signup_mail")} unsure={afterEnter("signup_unsure")} />
      <p><small>之前按過確認卻沒看到結果？公司可能已經開好了，請先<a href="/login">試著登入</a>。</small></p>
      <p>Email 填錯了？<a href="/signup">回去改資料</a></p>
      <Clear />
    </main>
  );
}
