// 驗收 PY1、PY2、PY5 的自動部分。執行：node tests/pay-verify.ts。全過才印 VERIFY 那一行，否則結束碼是 1；有略過的也不算過。
// 兩段：單元與資料庫、真瀏覽器（設定是編的）。加 --pages 只跑真瀏覽器那段，不印 VERIFY。綠界一律是本機替身，不會連出去。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { createServer as http } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openPages, type Pages } from "../scripts/pages-kit.ts";
import { ecpay } from "./pay-ecpay.ts";
import { ENV } from "./pay-kit.ts";
import { CRON, paused, whole } from "./pay-pages.ts";

const only = process.argv.includes("--pages");
function units(): number {
  const r = spawnSync("node", ["--test", "--test-reporter=tap", "tests/pay.test.ts", "tests/pay-refund.test.ts", "tests/pay-invoice.test.ts", "tests/pay-ops.test.ts", "tests/pay-config.test.ts"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const n = (what: string) => Number(new RegExp(`^# ${what} (\\d+)$`, "m").exec(r.stdout)?.[1] ?? NaN);
  if (r.status !== 0) console.error(r.stdout.split("\n").filter((x) => /^\s*not ok|error:/.test(x)).join("\n"));
  assert.deepEqual([r.status, n("fail"), n("skipped"), n("todo"), n("cancelled")], [0, 0, 0, 0, 0], "單元測試沒有全過");
  assert.ok(n("pass") > 0);
  return n("pass");
}
async function pages(): Promise<void> {
  const ec = ecpay(), net = http(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const p of req) parts.push(p);
    try {
      const r = await ec.fetch(String(req.headers["x-to"]), { method: String(req.headers["x-method"]), body: Buffer.concat(parts).toString(), headers: { "content-type": String(req.headers["content-type"]) } });
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "text/html" }).end(await r.text());
    } catch { res.destroy(); }
  });
  await new Promise<void>((ok) => { net.listen(0, "127.0.0.1", ok); });
  Object.assign(process.env, ENV, { CRON_SECRET: CRON, IV_PAY_NET: `http://127.0.0.1:${(net.address() as AddressInfo).port}`, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(join(import.meta.dirname, "pay-net.ts")).href}`.trim() });
  try {
    // 網站的設定在啟動時決定，停賣要另外開一次
    for (const [sales, run] of [["on", (t: Pages) => whole(t, ec)], ["off", paused]] as const) {
      process.env.PAY_SALES = sales;
      const { pages: t, problems, fresh, close } = await openPages();
      try {
        await fresh();
        await run(t);
        assert.deepEqual([...new Set(problems)], []);
      } finally { await close(); }
    }
  } finally { net.closeAllConnections(); net.close(); }
}
if (only) { await pages(); console.log("真瀏覽器通過"); }
else {
  const n = units();
  await pages();
  console.log(`單元與資料庫 ${n}、真瀏覽器 2 個流程\nVERIFY cases=${n + 2}`);
}
