// 用法：node run.ts <專案根目錄> <測試檔名>…    例：node run.ts /home/user/oi-tests screens-start.ts screens-room.ts
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [root, ...files] = [resolve(process.argv[2]!), ...process.argv.slice(3)];
process.chdir(root);
const load = (p: string) => import(pathToFileURL(join(root, p)).href);
const { openPages } = await load("scripts/pages-kit.ts");
const { pages, problems, shots, fresh, close } = await openPages();
let bad = 0;
try {
  for (const file of files) {
    const { default: run } = await load(`tests/probe/${file}`), before = problems.length, start = Date.now();
    await fresh();
    let error: unknown;
    try { await run(pages); } catch (e) { error = e; bad++; }
    console.log(`\n== ${file} ${error ? "沒有通過" : "檢查通過"}，${Math.round((Date.now() - start) / 1000)} 秒`);
    if (error) console.log((error as Error).message);
    const seen = [...new Set(problems.slice(before))];
    if (seen.length) { bad++; console.log(`版面與瀏覽器問題：\n${seen.join("\n")}`); }
  }
} finally { await close(); }
console.log(`\n${bad ? "有問題" : "全部通過"}，${shots()} 張截圖在 ${root}/shots`);
process.exitCode = bad ? 1 : 0;
