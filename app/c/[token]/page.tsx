// 應徵者用手機打開的頁面，不用登入。只放應徵者自己該看到的東西：不能有內部備註、評分或別人的資料。
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { CALL_NOTICE } from "../../../core/call.ts";
import { visit } from "../../../core/candidates.ts";
import { as } from "../../../core/db.ts";
import { mailto, noContact, when } from "../../candidates/words.ts";
import { request } from "./actions.ts";
import { Choices } from "./choices.tsx";
import css from "./visit.module.css";

// 標題會留在瀏覽紀錄裡，所以不寫姓名與公司
export const metadata: Metadata = { title: "你的面試資料", robots: { index: false, follow: false } };

const KIND = { correct: "更正我的資料", review: "由人重新評估", delete: "刪除我的資料" } as const;

export default async function Visit({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await as({ me: null, tenant: null }, (q) => visit(q, token));
  if (!v) notFound();
  const { notice } = v, call = v.choices.call || v.choices.revocable ? CALL_NOTICE : null, many = call ? "四件事" : "三件事";
  const contact = noContact(notice.contact_email) ? <>請聯絡當初傳連結給你的人</> : <a href={mailto(notice.contact_email)}>{notice.contact_email}</a>;
  const later = noContact(notice.contact_email) ? "連結到期或失效後，請聯絡當初傳連結給你的人。" : `連結到期或失效後，請寄信到 ${notice.contact_email}。`;
  return (
    <main className={css.visit}>
      <div>
        <h1>你的面試資料，由你決定</h1>
        <p>{v.name}，你好。你應徵了{v.company}的「{v.job_title}」。這一頁說明公司會怎麼使用你的資料，再請你決定{many}。</p>
      </div>

      <section className="card">
        <h2>先看重點</h2>
        <ul className={css.facts}>
          <li><strong>誰看得到</strong><span>{v.company}負責這個職缺的人，和被安排面試你的面試官。</span></li>
          <li><strong>看什麼</strong><span>你提供的履歷和面試紀錄。逐字稿和 AI 整理的內容，要你同意才會有。</span></li>
          <li><strong>誰做決定</strong><span>要不要錄取，由公司的人決定。AI 只提供參考，不會替公司做決定。</span></li>
          <li><strong>留多久</strong><span>這次應徵期間會留著，結束後由公司處理，期限請看下面公司的完整說明。你也可以隨時要求刪除。刪除之後，{notice.backup_days > 0 ? `備份最多再留 ${notice.backup_days} 天。` : "備份也不會保留。"}</span></li>
          <li><strong>可以反悔嗎</strong><span>可以。連結有效時，用同一個連結就能撤回同意，或要求更正、刪除。{later}</span></li>
          <li><strong>有問題找誰</strong><span>{contact}</span></li>
          <li><strong>連結用到</strong><span>{when(v.expires_at)}。這是你專屬的連結，請不要傳給別人。</span></li>
        </ul>
        <p className={css.jump}><a href="#choices">直接到同意的地方</a></p>
      </section>

      <section className="card">
        <h2>公司的完整說明</h2>
        <p className="long">{notice.body}</p>
      </section>

      <section className="card stack" id="choices">
        <div>
          <h2>{many}，由你決定</h2>
          <p>每一項都可以分開選。不同意不會影響你參加面試，公司會改由人來記錄和評估。</p>
        </div>
        <Choices token={token} choices={v.choices} later={later} call={call} />
        <p>想反悔時，取消勾選再送出，就是撤回。撤回後，公司會停止新的記錄或 AI 處理。之前已經存下的內容還會留著，想刪掉的話，請在下面提出要求。</p>
      </section>

      <section className="card stack">
        <div>
          <h2>提出要求</h2>
          <ul className={css.dots}>
            <li>更正：公司手上的資料寫錯了，請公司改。</li>
            <li>由人重新評估：請公司的人重新看過你的面試。</li>
            <li>刪除：請公司刪掉你的資料。提出後由公司處理，不會立刻刪除，也可以不寫理由。</li>
          </ul>
        </div>
        <Form action={request} className="stack clears">
          <input type="hidden" name="token" value={token} />
          <label>想請公司做什麼
            <select name="kind" required defaultValue="" autoComplete="off">
              <option value="" disabled>請選擇</option>
              {Object.entries(KIND).map(([k, words]) => <option key={k} value={k}>{words}</option>)}
            </select>
          </label>
          <label>說明（要求刪除時可以不寫）<textarea name="body" rows={4} autoComplete="off" /></label>
          <button className="main">提出要求</button>
        </Form>
        {v.requests.length > 0 && (
          <div>
            <h3 className={css.sub}>你提出過的要求</h3>
            <ul className={css.requests}>
              {v.requests.map((r, i) => (
                <li key={i}>
                  <strong>{KIND[r.kind]}</strong>
                  {r.body && <p className="long">{r.body}</p>}
                  <p className={`long ${css.reply}`}>{r.result === null ? "公司還沒有回覆。" : `公司的回覆：${r.result}`}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </main>
  );
}
