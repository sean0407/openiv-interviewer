// 驗收 PB3、PB4、PB8 的自動部分。執行：node tests/ops-verify.ts。全過才印 VERIFY 那一行，否則結束碼是 1；有略過的也不算過。
// 兩段：資料庫、指令、開關、通知（含回應之後）、備份還原與補做；真瀏覽器。加 --pages 只跑真瀏覽器那段，不印 VERIFY。不寄信、不連外、不碰 .data 與正式資料庫。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { openPages } from "../scripts/pages-kit.ts";

function units(): number {
  const files = ["db", "switch", "alert", "tool", "restore", "restore-redo", "restore-decide", "restore-leave", "restore-walk", "settle", "reason", "after"].map((x) => `tests/ops-${x}.test.ts`);
  const r = spawnSync("node", ["--test", "--test-reporter=tap", ...files], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const n = (what: string) => Number(new RegExp(`^# ${what} (\\d+)$`, "m").exec(r.stdout)?.[1] ?? NaN);
  if (r.status !== 0) console.error(r.stdout.split("\n").filter((x) => /^\s*not ok|error:/.test(x)).join("\n"));
  assert.deepEqual([r.status, n("fail"), n("skipped"), n("todo"), n("cancelled")], [0, 0, 0, 0, 0], "單元測試沒有全過");
  assert.ok(n("pass") > 0);
  return n("pass");
}
async function pages(): Promise<void> {
  const { pages: t, problems, fresh, close } = await openPages();
  try {
    await fresh();
    await (await import("./pages/ops.ts")).default(t);
    assert.deepEqual([...new Set(problems)], []);
  } finally { await close(); }
}
const cases = process.argv.includes("--pages") ? null : units();
await pages();
console.log(cases === null ? "真瀏覽器通過" : `VERIFY cases=${cases + 1}`);
