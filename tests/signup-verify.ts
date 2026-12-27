// 驗收 PY3。執行：node tests/signup-verify.ts。全過才印 VERIFY 那一行，否則結束碼是 1；有略過的也不算過。
// 三段：單元與資料庫測試、真瀏覽器（Chrome 與 WebKit）、正式版（沒有設定寄信服務時）。加 --pages 只跑真瀏覽器那段，不印 VERIFY。
// 不寄真的信、不碰 .data 與正式資料庫。WebKit 開不了時見 tests/pages/signup.ts 開頭。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { openPages } from "../scripts/pages-kit.ts";

const next = "node_modules/next/dist/bin/next";
const only = process.argv.includes("--pages");
process.env.IV_NEED_WEBKIT = "1";

function units(): number {
  const r = spawnSync("node", ["--test", "--test-reporter=tap", "tests/signup.test.ts", "tests/signup-after.test.ts", "tests/signup-db.test.ts"], { encoding: "utf8" });
  const n = (what: string) => Number(new RegExp(`^# ${what} (\\d+)$`, "m").exec(r.stdout)?.[1] ?? NaN);
  if (r.status !== 0) console.error(r.stdout.split("\n").filter((x) => /^\s*not ok|error:/.test(x)).join("\n"));
  assert.deepEqual([r.status, n("fail"), n("skipped"), n("todo"), n("cancelled")], [0, 0, 0, 0, 0], "單元測試沒有全過");
  assert.ok(n("pass") > 0);
  return n("pass");
}

async function pages(): Promise<number> {
  const { pages: t, problems, fresh, close } = await openPages();
  try {
    const { both } = await import("./pages/signup.ts"), { bothAfter } = await import("./pages/signup3-after.ts");
    await fresh();
    let n = await both(t);
    await fresh();
    n += await bothAfter(t);
    assert.deepEqual([...new Set(problems)], []);
    return n;
  } finally {
    await close();
  }
}

/** 真的正式版：沒有寄信服務，也沒有資料庫。 */
async function production(): Promise<number> {
  const port = await new Promise<number>((ok, no) => {
    const x = createServer().once("error", no);
    x.listen(0, "127.0.0.1", () => { const p = (x.address() as AddressInfo).port; x.close(() => ok(p)); });
  });
  // 本機開發用的設定都留著，正式版也不能理會
  const env = { ...process.env, NODE_ENV: "production" as const, DATABASE_URL: "", DEV_LOGIN: "1", IV_FAKE_MAIL: "1", AUTH_SECRET: randomBytes(32).toString("hex") };
  const built = spawnSync("node", [next, "build"], { env, encoding: "utf8" });
  assert.equal(built.status, 0, `正式版建不起來：${built.stdout.slice(-800)}${built.stderr.slice(-800)}`);
  const server = spawn("node", [next, "start", "-H", "127.0.0.1", "-p", String(port)], { env, stdio: "ignore" }), base = `http://127.0.0.1:${port}`;
  try {
    let page: Response | undefined;
    for (let i = 0; !page; i++) {
      assert.ok(i < 100 && server.exitCode === null, "正式版沒有啟動");
      page = await fetch(`${base}/signup`).catch(() => undefined);
      if (!page) await new Promise((r) => setTimeout(r, 200));
    }
    const html = (await page.text()).replace(/<script[\s\S]*?<\/script>/g, "");
    assert.equal(page.status, 200, "還沒開放時，註冊頁不能壞掉");
    assert.match(html, /還沒(?:有)?開放/);
    assert.ok(!/<input(?![^>]*(?:disabled|type="hidden"))[^>]*name="(?:company|tax|email)"/.test(html), "還沒開放，欄位要停用或不顯示");
    assert.equal((await fetch(`${base}/signup/code`)).status, 200);
    for (const method of ["GET", "POST"]) assert.equal((await fetch(`${base}/signup/dev`, { method, ...(method === "POST" && { body: '{"mode":"ok"}' }) })).status, 404, "正式版不能有假信箱");
    return 3;
  } finally {
    const gone = new Promise((ok) => server.once("exit", ok));
    if (server.exitCode === null && server.kill()) await gone;
  }
}

if (only) console.log(`真瀏覽器通過 ${await pages()} 項`);
else {
  const a = units(), b = await production(), c = await pages();
  console.log(`單元與資料庫 ${a}、正式版 ${b}、真瀏覽器 ${c}\nVERIFY cases=${a + b + c}`);
}
