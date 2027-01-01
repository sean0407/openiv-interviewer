// 花錢的那兩個測試沒過時，要印得出模型原本的回覆。這裡用替身確認印得對。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { LIMIT, outcome, QUOTES, reply, scoreKit, TALK } from "./scores-kit.ts";
import { recorder, report } from "./scores-raw.ts";

let on: Db;
before(async () => { on = await localDb(); });
after(() => on?.end());
const k = scoreKit(() => on), WHO = { name: "林測試", email: "lin.test@example.com" };
const run = async (answer: () => unknown) => {
  const r = await k.ready(), { ai, take } = recorder(k.bot(answer).ai);
  const got = await outcome(k.ask(r, r.lead, { ai } as ReturnType<typeof k.bot>));
  return { got, replies: take(), left: take() };
};

test("都對得上就不印；沒過就印出原本的回覆", LIMIT, async () => {
  const { got, replies, left } = await run(() => reply());
  assert.deepEqual([got, replies, left], ["ok", [reply()], []]);
  assert.equal(report("甲", replies, TALK, WHO, false), "");
  assert.match(report("甲", replies, TALK, WHO, true), new RegExp(`甲：1 次[^]*${QUOTES[0]}[^]*能力 1 說第 2 句，對得上`));
});

test("過了但有引用行號不對、包了引號：也印，而且說得出其實在哪一句", LIMIT, async () => {
  const odd = reply();
  odd.scores[0]!.quotes[0]!.line = 3;
  odd.scores[1]!.quotes[0]!.text = `「${QUOTES[1]}」`;
  odd.scores[2]!.quotes.push({ line: 3, text: "你的班表做得很好" });
  const { got, replies } = await run(() => odd), text = report("甲", replies, TALK, WHO, false);
  assert.equal(got, "ok");
  assert.match(text, /能力 1 說第 3 句，其實在第 2 句/);
  assert.match(text, /能力 2 說第 4 句，沒有一句逐字相同/);
  assert.match(text, /能力 3 說第 3 句，字對得上，但不是應徵者說的/);
});

test("格式不對的兩次都記下來，印的時候不會出錯", LIMIT, async () => {
  const { got, replies } = await run(() => ({ scores: [null, { quotes: [null] }] }));
  assert.deepEqual([got, replies.length], ["ai_failed", 2]);
  assert.match(report("甲", replies, TALK, WHO, true), /甲：2 次/);
  assert.match(report("甲", [null, "x"], TALK, WHO, true), /甲：2 次/);
});
