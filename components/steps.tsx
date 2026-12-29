// 還沒有資料時的「三步驟開始」。children：這一頁現在要做的那一步（按鈕），沒有就不放。
import type { ReactNode } from "react";
import css from "./steps.module.css";

const STEPS = [
  ["貼職缺", "貼上職缺內容。"],
  ["AI 擬題", "AI 先擬評分標準和題目，你按定案才算。"],
  ["面試評分", "面試後各自評分，交分後才看得到別人的分數。"]
] as const;

export const Steps = ({ children }: { children?: ReactNode }) => (
  <section className="card" aria-label="開始使用">
    <h2>三步驟開始</h2>
    {/* role：拿掉項目符號後，Safari 就不把它當清單唸 */}
    <ol role="list" className={css.steps}>{STEPS.map(([name, what]) => <li key={name}><strong>{name}</strong><span>{what}</span></li>)}</ol>
    {children && <div className={css.go}>{children}</div>}
  </section>
);
