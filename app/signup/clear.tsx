import { Form } from "../../components/form.tsx";
import { clear } from "./actions.ts";

/** 填過的資料會在 cookie 留一小時；共用電腦的人可以先清掉。 */
export const Clear = () => (
  <Form action={clear} className="stack">
    <p>用的是共用電腦嗎？離開前請先清除。</p>
    <button>清除這次填的資料</button>
  </Form>
);
