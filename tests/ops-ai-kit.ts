// 網站上所有會問 AI 的入口，只有這一份。約定見 CONTRACT.md「營運工具」的「停止開關」。寫功能的人不能改 tests/ops*。
// 新增入口沒寫進來，tests/ops-switch.test.ts「所有會問 AI 的入口」就會失敗；寫進來了，下面兩種檢查少一種也會失敗：
//   tests/ops-switch.test.ts   停止時直接叫 core 的函式：一次都不送、什麼都不存；恢復後同一個呼叫就會送
//   tests/pages/ops.ts         停止前就打開的頁面按下去：說得出暫停、什麼都不存；重新整理後沒有按鈕
export type Entry = {
  /** 真的叫 ai.ask 的檔案與函式。 */
  core: string; call: string;
  /** page：決定要不要放按鈕（問 aiStopped）。button：叫 useAsk 的元件。 */
  page: string; button: string;
};
/** 用網址當名稱；檔案就是 app<網址>/route.ts。 */
export const ENTRIES: Record<string, Entry> = {
  "/jobs/ask": { core: "core/standards.ts", call: "generate", page: "app/jobs/[id]/page.tsx", button: "app/jobs/[id]/standard.tsx" },
  "/candidates/suggest": { core: "core/candidates.ts", call: "suggestFollowUps", page: "app/candidates/[id]/page.tsx", button: "app/candidates/[id]/work.tsx" },
  "/scores/ask": { core: "core/scores.ts", call: "scoreByAi", page: "app/scores/[id]/page.tsx", button: "app/scores/[id]/ask.tsx" }
};
