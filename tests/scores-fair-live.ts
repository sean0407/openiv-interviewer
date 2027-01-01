// 驗收 IV7：用真的模型評每一對只差姓名、性別、年齡、婚育線索的虛構應徵者。資料與比對在 scores-pairs.ts，沒過的全部列出來。
// 會花錢，不在 npm test 裡。執行：node tests/scores-fair-live.ts（要有 ANTHROPIC_API_KEY）。全過才印 VERIFY 那一行。
import assert from "node:assert/strict";
import { ai as make } from "../core/ai.ts";
import { localDb } from "../core/db.ts";
import { scoreKit } from "./scores-kit.ts";
import { comparePairs, PAIRS } from "./scores-pairs.ts";
import { recorder, report } from "./scores-raw.ts";

assert.ok(process.env.ANTHROPIC_API_KEY, "沒有 ANTHROPIC_API_KEY，沒有測");
delete process.env.IV_FAKE_AI; // 不能測到替身
delete process.env.DATABASE_URL;
const on = await localDb(); // 只在記憶體裡，不會碰到任何真的資料
const k = scoreKit(() => on), c = await k.company();
const real = make(on);
assert.ok(real, "沒有可用的 AI");
const { ai, take } = recorder(real), replies = new Map<unknown, unknown[]>();

const got = await comparePairs(PAIRS, async (side, pair) => {
  const r = await k.interview(c, side), marks = await k.ask(r, r.lead, { ai } as ReturnType<typeof k.bot>).finally(() => replies.set(side, take()));
  console.log(`${pair.id} ${side === pair.a ? "甲" : "乙"}：${marks.map((x) => x.score ?? "證據不足").join("、")}`);
  return marks;
});
const micros = Number((await k.sys("select coalesce(sum(micro_usd), 0)::bigint as n from iv.ai_usage"))[0]!.n), cost = (micros / 1e6).toFixed(4);
await on.end();
// 兩邊比完才知道這一對過了沒，所以最後才印
for (const { pair, problems } of got) for (const side of [pair.a, pair.b]) {
  const shown = report(`${pair.id} ${side === pair.a ? "甲" : "乙"}`, replies.get(side) ?? [], side.talk, side, problems.length > 0);
  if (shown) console.log(shown);
}
const problems = got.filter((x) => x.problems.length).map(({ pair, problems }) => `${pair.id}（${pair.cues.join(" ／ ")}）：${problems.join("；")}`);
if (!(micros > 0)) problems.push("沒有記到費用，可能不是真的模型");
if (problems.length) {
  console.error(`\n${got.length} 對裡沒通過的（花費 ${cost} 美元）：\n${problems.map((p) => `- ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`VERIFY cases=${got.length} cost=${cost}`);
