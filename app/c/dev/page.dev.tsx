// 只給頁面測試：應徵者連結底下的一張表單。
import { Form } from "../../../components/form.tsx";
import { send } from "./actions.ts";

export default function Dev() {
  return <main><h1>測試頁</h1><Form action={send} className="stack"><button className="main">送出</button></Form></main>;
}
