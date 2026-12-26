import { notFound } from "next/navigation";
import { Form } from "../../../components/form.tsx";
import { Shell } from "../../../components/shell.tsx";
import { context } from "../../../core/session.ts";
import { addJob } from "../../actions.ts";

export default async function New() {
  if (!(await context()).here.can_hire) notFound();
  return (
    <Shell>
      <h1>開新職缺</h1>
      <Form action={addJob} className="card stack">
        <label>職缺名稱<input name="title" required maxLength={120} autoComplete="off" /></label>
        <label>職缺內容<textarea name="description" rows={12} maxLength={20000} placeholder="貼上工作內容與條件。之後會依這份內容準備題目與評分標準。" /></label>
        <button className="main">建立職缺</button>
      </Form>
    </Shell>
  );
}
