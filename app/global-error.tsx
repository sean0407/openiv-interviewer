"use client";
// 連最外層都壞掉時的頁面，template.tsx 包不到，所以自己放「停止收音」。
import "./globals.css";
import Broken from "./error.tsx";
import { Listening } from "./interviews/listening.tsx";

export default function Fallen({ reset }: { reset: () => void }) {
  return <html lang="zh-Hant-TW"><body><Listening /><Broken reset={reset} /></body></html>;
}
