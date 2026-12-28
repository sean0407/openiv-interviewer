// 在真的 Postgres 上跑隔離與並行測試。執行：TEST_DATABASE_URL=<網址> node tests/remote-verify.ts，全過而且沒有略過才印 VERIFY 那一行。約定在 CONTRACT.md「在真的 Postgres 上跑隔離與並行測試」。
// 後面加名稱（例如 decisions-parallel）只跑那幾個，不印 VERIFY。結束碼：1 沒全過或資料庫不能用，2 沒設網址或名稱打錯。不印網址、密碼與資料庫的原文：沒過的只印是哪一條。
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { outside } from "./outside.ts";

const ALL = ["isolation", ...readdirSync(import.meta.dirname).filter((f) => f.endsWith("parallel.test.ts")).map((f) => f.replace(".test.ts", "")).sort()], asked = process.argv.slice(2);
async function main(): Promise<number> {
  if (!process.env.TEST_DATABASE_URL?.trim()) { console.error("沒有設 TEST_DATABASE_URL。不會改用內建的 Postgres"); return 2; }
  const wrong = asked.filter((x) => !ALL.includes(x));
  if (wrong.length) { console.error(`沒有這個檔。可以跑的：${ALL.join("、")}`); return 2; }
  // 先試一次：不能用的話說得出原因，不必等每個檔各失敗一次
  try { await (await outside())!.close(); } catch (e) { console.error(`不能用這個資料庫：${/^[a-z_]+(（[0-9A-Z_a-z]+）)?$/.test((e as Error).message) ? (e as Error).message : "unknown"}`); return 1; }
  let cases = 0, bad = false;
  for (const name of asked.length ? ALL.filter((x) => asked.includes(x)) : ALL) {
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", join(import.meta.dirname, `${name}.test.ts`)], { cwd: join(import.meta.dirname, ".."), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const n = (what: string) => Number(new RegExp(`^# ${what} (\\d+)$`, "m").exec(r.stdout)?.[1] ?? NaN), pass = n("pass");
    const good = r.status === 0 && pass > 0 && ["fail", "skipped", "todo", "cancelled"].every((x) => n(x) === 0);
    console.log(`${good ? "ok" : "沒有全過"} ${name}：過 ${pass}、失敗 ${n("fail")}、略過 ${n("skipped") + n("todo")}、取消 ${n("cancelled")}`);
    if (!good) for (const x of r.stdout.split("\n").filter((l) => /^\s*not ok \d+/.test(l) || /^\s*ok \d+ .* # (SKIP|TODO)/i.test(l))) console.log(`  ${x.trim()}`);
    if (good) cases += pass; else bad = true;
  }
  if (bad) return 1;
  console.log(asked.length ? "這幾個都過了；不是全部，所以不算驗收" : `VERIFY cases=${cases}`);
  return 0;
}
process.exitCode = await main();
