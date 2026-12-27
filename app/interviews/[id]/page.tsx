import Link from "next/link";
import { notFound } from "next/navigation";
import { Shell } from "../../../components/shell.tsx";
import { UserError } from "../../../core/errors.ts";
import { page } from "../../../core/live.ts";
import { context } from "../../../core/session.ts";
import css from "../interviews.module.css";
import { STATUS, TONE } from "../words.ts";
import { Room } from "./room.tsx";

export default async function Interview({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { run } = await context();
  const { lines, candidate, name, job, lead, ...i } = await run((q) => page(q, id)).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  return (
    <Shell>
      {/* 控制鈕要一直貼在視窗底部，所以整頁放在同一個區塊裡 */}
      <div className={css.room}>
        <div>
          <div className="head"><h1>{name}</h1><span className={`chip ${TONE[i.status]}`}>{STATUS[i.status]}</span></div>
          <p>{job && `應徵：${job}　`}<Link href={`/candidates/${candidate}`}>{lead ? "看應徵者資料與指派" : "看履歷與要追問的地方"}</Link></p>
        </div>
        <Room key={i.id} interview={i} stored={lines} />
      </div>
    </Shell>
  );
}
