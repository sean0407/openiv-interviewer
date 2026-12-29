// 負責人職缺頁最上面的「下一步」。scored 只能來自 core/scores.ts 的 onJob：我還欠分的應徵者不算，這裡才不會透露別人或 AI 打了沒。
import Link from "next/link";
import type { Job } from "../../../core/hiring.ts";
import { STATUS } from "../../../core/words.ts";
import css from "./job.module.css";

export type Part = "about" | "standard" | "status" | "team";
type Step = { say: string; go?: readonly [string, string]; first: Part };

export function stepOf(job: Pick<Job, "id" | "description" | "status">, settled: boolean, { people, active, scored }: { people: boolean; active: boolean; scored: boolean }): Step | null {
  const compare = ["比較應徵者", `/compare/${job.id}`] as const;
  if (job.status === "closed") return scored ? { say: "這個職缺已結案，決定與紀錄還看得到。", go: compare, first: "about" } : null;
  if (scored) return { say: "已經有分數了，可以比較應徵者，再由人決定。", go: compare, first: "about" };
  if (!job.description.trim()) return { say: "先寫好職缺內容，AI 才能照著擬題。", first: "about" };
  if (!settled) return { say: "擬好評分標準，看過再按定案。", first: "standard" };
  const add = people ? undefined : ["新增應徵者", "/candidates/new"] as const; // 準備中也能新增，和狀態無關
  if (job.status !== "open") return { say: `開始面試了，就把狀態改成「${STATUS.open}」。`, go: add, first: "status" };
  if (add) return { say: "新增第一位應徵者。", go: add, first: "about" };
  if (!active) return { say: `沒有進行中的應徵者了。還要找人就新增，不用了就把狀態改成「${STATUS.closed}」。`, go: ["新增應徵者", "/candidates/new"], first: "status" };
  return { say: "安排面試，結束後各自評分。", go: ["安排面試", "/interviews"], first: "about" };
}

export const Next = ({ step }: { step: Step }) => (
  <section className={`card ${css.next}`} aria-labelledby="next">
    <div><h2 id="next">下一步</h2><p>{step.say}</p></div>
    {step.go && <Link href={step.go[1]} className="button main">{step.go[0]}</Link>}
  </section>
);
export const Records = ({ job }: { job: string }) => <Link href={`/compare/${job}`} className={css.record}>應徵者的決定與紀錄</Link>;
