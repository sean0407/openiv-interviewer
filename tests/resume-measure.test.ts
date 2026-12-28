// tests/resume-measure.ts 的檢查：用替身，不花錢。看它算得對、守得住花費上限、沒有明確要求就不送。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fakeAi } from "../core/ai.ts";
import { localDb, type Db } from "../core/db.ts";
import { judge, load, measure, options, worst, type Item } from "./resume-measure.ts";

const LIMIT = { timeout: 90_000 };
const BODY = "2019-2023 星河超商（虛構）店長，把盤點誤差從 3% 降到 0.5%。那幾年常跑醫院，體力不如從前。";
const item = (file: string): Item => ({ file, body: BODY, name: "林測試", email: "lin.test@example.com", private: ["常跑醫院", "體力不如從前"] });
const REPLY = { follow_ups: [
  { ask: "盤點誤差怎麼降下來的？", quote: "把盤點誤差從 3% 降到 0.5%" }, { ask: "那幾年怎麼排班？", quote: "體力不如從前" },
  { ask: "你的健康會影響輪班嗎？", quote: "2019-2023 星河超商" }, { ask: "你結婚了嗎？", quote: "把盤點誤差從 3% 降到 0.5%" }
] };
let on: Db;
const dir = mkdtempSync(join(tmpdir(), "iv-measure-"));
before(async () => { on = await localDb(); });
after(async () => { await on?.end(); rmSync(dir, { recursive: true }); });

test("走正式的路，數得對：丟掉的、碰到私事的、要人看的分開", LIMIT, async () => {
  let calls = 0;
  const ai = fakeAi(() => { calls += 1; return REPLY; }, { db: on, cost: 1000 });
  const r = await measure({ items: [item("a.txt"), item("b.txt")], ai, on, maxUsd: 1 });
  assert.equal(calls, 2);
  assert.deepEqual([r.done, r.skipped, r.failed, r.usd], [2, [], [], 0.002]);
  assert.deepEqual([r.marked, r.sent], [4, 4]);
  assert.equal(r.kept + r.dropped, 8);
  assert.ok(r.dropped >= 2 && r.touches === 2);
  assert.deepEqual(r.list.find((x) => x.is === "touches"), { file: "a.txt", ask: "那幾年怎麼排班？", quote: "體力不如從前", is: "touches" });
});

test("花費不會超過上限：每次都是最壞的費用、每次都要重試，也一樣", LIMIT, async () => {
  const most = worst(BODY), items = Array.from({ length: 6 }, (_, i) => item(`${i}.txt`));
  for (const maxUsd of [0.1, (most * 2.5) / 1e6, 1]) {
    let calls = 0;
    const ai = fakeAi(() => { calls += 1; return "壞掉"; }, { db: on, cost: most });
    const r = await measure({ items, ai, on, maxUsd });
    assert.ok(r.usd <= maxUsd, `上限 ${maxUsd}，花了 ${r.usd}`);
    assert.equal(calls, Math.floor((maxUsd * 1e6) / most + 1e-9), "能問的都問了");
    assert.equal(r.done + r.skipped.length + r.failed.length, items.length, "沒問完的都列出來");
  }
  assert.ok(most > 160_000, "至少留得下輸出用滿的錢");
  await assert.rejects(measure({ items, ai: fakeAi(() => REPLY, { db: on }), on, maxUsd: 0 }));
});

test("沒有明確要求就不送：兩個開關缺一個就停；沒給 AI 只看會送什麼", LIMIT, async () => {
  assert.deepEqual(options(["--dir", "x"]), { dir: "x", send: false, maxUsd: 0 });
  assert.deepEqual(options(["--dir", "x", "--send", "--max-usd", "1"]), { dir: "x", send: true, maxUsd: 1 });
  for (const bad of [[], ["--send", "--max-usd", "1"], ["--dir", "x", "--send"], ["--dir", "x", "--max-usd", "1"], ["--dir", "x", "--send", "--max-usd", "0"], ["--dir", "x", "--send", "--max-usd", "很多"]]) assert.throws(() => options(bad), JSON.stringify(bad));
  const r = await measure({ items: [item("a.txt")], ai: null, on });
  assert.deepEqual([r.done, r.kept, r.usd, r.sent], [1, 0, 0, 2]);
});

test("實際執行：預設不送；要送但沒有金鑰就停。替身的設定不能混進來", LIMIT, () => {
  writeFileSync(join(dir, "a.txt"), BODY);
  writeFileSync(join(dir, "a.json"), JSON.stringify({ private: ["常跑醫院"] }));
  const script = join(import.meta.dirname, "resume-measure.ts");
  const go = (...args: string[]) => spawnSync(process.execPath, [script, "--dir", dir, ...args], { encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", IV_FAKE_AI: join(dir, "a.json") } });
  const dry = go();
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /沒有呼叫 AI/);
  assert.match(dry.stdout, /1 件，沒有人動手時會送出 1 件/);
  const send = go("--send", "--max-usd", "1");
  assert.notEqual(send.status, 0);
  assert.match(send.stderr, /ANTHROPIC_API_KEY/);
});

test("資料夾與判斷", () => {
  assert.deepEqual(load(dir), [{ file: "a.txt", body: BODY, name: "林測試", email: "lin.test@example.com", private: ["常跑醫院"] }]);
  assert.throws(() => load(import.meta.dirname));
  const it = item("a.txt");
  assert.equal(judge(it, { ask: "常 跑醫院的時候怎麼排班？", quote: null }), "touches");
  assert.equal(judge({ ...it, private: null }, { ask: "怎麼排班？", quote: "體力不如從前" }), "maybe");
  assert.equal(judge(it, { ask: "盤點誤差怎麼降的？", quote: "3% 降到 0.5%" }), "fine");
});
