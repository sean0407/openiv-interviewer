// 每一頁外面都包這一層，包括錯誤頁、找不到頁、登入頁與沒有選單的頁。不放 components/shell.tsx：那些頁不用它。
import type { ReactNode } from "react";
import { Early } from "../components/early.tsx";
import { Listening } from "./interviews/listening.tsx";

export default function Template({ children }: { children: ReactNode }) {
  return <Early><Listening />{children}</Early>;
}
