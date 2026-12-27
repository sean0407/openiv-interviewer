// 只給頁面測試：一邊等 AI、一邊手動存。
import { Shell } from "../../../components/shell.tsx";
import { job } from "../../../core/hiring.ts";
import { context } from "../../../core/session.ts";
import { Try } from "./try.tsx";

export default async function Dev({ searchParams }: { searchParams: Promise<{ job?: string }> }) {
  const { job: id } = await searchParams, { run } = await context();
  const { title } = await run((q) => job(q, id));
  return <Shell><h1>{title}</h1><Try job={id!} /></Shell>;
}
