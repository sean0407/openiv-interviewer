import Link from "next/link";
import { notFound } from "next/navigation";
import { Shell } from "../../../components/shell.tsx";
import { UserError } from "../../../core/errors.ts";
import { page } from "../../../core/live.ts";
import { context } from "../../../core/session.ts";
import css from "../interviews.module.css";
import { Kept } from "../kept.tsx";
import { Room } from "./room.tsx";

export default async function Interview({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params, open = { interview: id };
  const { run } = await context(open);
  const { lines, candidate, name, job, lead, ...i } = await run((q) => page(q, id)).catch((e) => { if (e instanceof UserError) notFound(); throw e; });
  return (
    <Shell open={open}>
      <Kept />
      {/* 控制鈕要一直貼在視窗底部，所以整頁放在同一個區塊裡 */}
      <div className={css.room}>
        <Room key={i.id} interview={i} name={name} stored={lines}>
          <p>{job && `應徵：${job}　`}<Link href={`/candidates/${candidate}`}>{lead ? "看應徵者資料與指派" : "看履歷與要追問的地方"}</Link></p>
        </Room>
      </div>
    </Shell>
  );
}
