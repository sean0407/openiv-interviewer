// 只給頁面測試：一邊等 AI、一邊手動存。
import { Shell } from "../../../components/shell.tsx";
import { Try } from "./try.tsx";

export default async function Dev({ searchParams }: { searchParams: Promise<{ job?: string }> }) {
  return <Shell><h1>測試頁</h1><Try job={(await searchParams).job ?? ""} /></Shell>;
}
