import Link from "next/link";
import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { Shell } from "../../../components/shell.tsx";
import { jobs } from "../../../core/hiring.ts";
import { context } from "../../../core/session.ts";
import { add } from "../actions.ts";
import { NameField } from "../name.tsx";

export default async function New() {
  const { here, run } = await context();
  if (!here.can_hire) notFound();
  const mine = (await run(jobs)).filter((j) => j.lead && j.status !== "closed");
  return (
    <Shell>
      <h1>新增應徵者</h1>
      {mine.length === 0 ? (
        <section className="card stack"><p>你目前沒有負責中的職缺。先開一個職缺，再回來新增應徵者。</p><p><Link href="/jobs/new" className="button main">開新職缺</Link></p></section>
      ) : (
        <Form action={add} className="card stack">
          <label>職缺
            <select name="job" autoComplete="off" required defaultValue={mine.length === 1 ? mine[0]!.id : ""}>
              {mine.length > 1 && <option value="" disabled>請選擇</option>}
              {mine.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
            </select>
          </label>
          <NameField />
          <label>Email<input name="email" type="email" required maxLength={254} autoComplete="off" /></label>
          <p>姓名請填應徵者的全名。之後請 AI 整理履歷時，會用姓名和 Email 找出要遮蔽的地方；羅馬拼音的姓名可能遮不掉。系統不會自動寄信給應徵者。</p>
          <button className="main">新增應徵者</button>
        </Form>
      )}
    </Shell>
  );
}
