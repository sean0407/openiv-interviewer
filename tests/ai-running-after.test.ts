// 回應送出之後（使用者取消），記費用與還位子有交給平台等到做完。約定見 CONTRACT.md「內部介面」的「同時送出」。寫功能的人不能改這個檔。
// 假裝平台：做法和 tests/ops-after.test.ts 一樣，回應一送出，就只等 after() 登記過的工作，而且之後不能再登記。
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, before, test } from "node:test";
import type { Db } from "../core/db.ts";
import type { Running } from "./ai-running-kit.ts";

type Platform = { open: boolean; held: Promise<unknown>[] };
const g = globalThis as unknown as { runningStub: Platform };
g.runningStub = { open: false, held: [] };
const STUB = `export function after(task) {
  const p = globalThis.runningStub;
  if (!p.open) throw new Error("after was called outside a request scope");
  p.held.push(typeof task === "function" ? new Promise((r) => setTimeout(r, 0)).then(task) : task);
}`;
registerHooks({ resolve: (name, context, next) => (/^next\/server(\.js)?$/.test(name) ? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true } : next(name, context)) });

// 要在上面換掉 next/server 之後才載入
const { door, EACH, model, off, openRunning } = await import("./ai-running-kit.ts");
let w: Running;
before(async () => { w = await openRunning(); }, { timeout: 60_000 });
after(() => w?.close());
const check = (name: string, f: () => Promise<void>) => test(name, { timeout: 60_000 }, async () => { w.need(); await f(); });
/** 記費用與還位子都慢一點：沒有登記的話，平台一定等不到。 */
const slow = (): Db => ({ end: async () => {}, tx: (run) => w.app.tx((q) => run(async (sql, params) => { if (/add_ai_usage|ai_done/.test(sql)) await new Promise((r) => setTimeout(r, 100)); return q(sql, params); })) });
const request = () => (g.runningStub = { open: true, held: [] });
/** 回應送出了：回傳登記了幾件；等它們做完。 */
const respond = async (p: Platform, then = () => {}) => { p.open = false; const n = p.held.length; then(); await Promise.all(p.held); return n; };

for (const fails of [false, true]) check(`送出後取消，對方在回應之後才${fails ? "斷線" : "回完"}：費用記好、位子也還了，平台都有等到`, async () => {
  const c = await w.firm(EACH), stop = new AbortController(), wait = door(), p = request();
  const m = model(slow(), async () => { stop.abort(); await wait.gate; if (fails) throw new Error("cut"); return { ok: 1 }; }, 7);
  await assert.rejects(m.ask(c.iv, { signal: stop.signal }), { name: "AbortError" });
  assert.deepEqual([await c.spent(), await c.held()], [0, 1], "前提：回應之前還沒記、還沒還");
  const n = await respond(p, wait.open);
  assert.ok(n > 0, "沒有交給平台，回應之後就停掉了");
  assert.deepEqual([await c.spent(), await c.held()], [7, 0], "平台等的做完了，費用或位子還沒好");
});
check("正在確認同意時取消：位子由平台等到還好", async () => {
  const c = await w.firm(EACH), stop = new AbortController(), p = request(), m = model(slow());
  await assert.rejects(m.ask(c.iv, { signal: stop.signal, consent: async () => { stop.abort(); return true; } }), { name: "AbortError" });
  await respond(p);
  assert.deepEqual([m.sent, await c.held()], [0, 0]);
});
check("不在要求裡（腳本、測試）：完成、沒同意、取消都照常，不多印東西", async () => {
  g.runningStub = { open: false, held: [] };
  const said: unknown[] = [], real = console.error;
  console.error = (...x: unknown[]) => { said.push(x); };
  try {
    const c = await w.firm(EACH), m = model(slow(), undefined, 7);
    assert.equal(await m.ask(c.iv), 1);
    await assert.rejects(m.ask(c.iv, { consent: async () => false }), off("no_consent"));
    assert.deepEqual([await c.spent(), await c.held()], [7, 0]);
    const stop = new AbortController(), wait = door(), late = model(slow(), async () => { stop.abort(); await wait.gate; return { ok: 1 }; }, 7);
    await assert.rejects(late.ask(c.iv, { signal: stop.signal }), { name: "AbortError" });
    wait.open();
    for (let i = 0; i < 300 && (await c.held()); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([await c.spent(), await c.held(), said], [14, 0, []]);
  } finally { console.error = real; }
});
