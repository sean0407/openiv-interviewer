// 關掉 OPENSAID_CALL 等於撤回：已經開始的線上會議，新的句子與更正都不收；重送存過的、面對面的照常。補 tests/call-consent.test.ts 沒有的。
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { sha } from "./candidates-kit.ts";
import { closingKit } from "./closing-kit.ts";
import { LIMIT } from "./scores-kit.ts";

process.env.AUTH_SECRET = "k".repeat(32);
let on: Db;
before(async () => { on = await localDb(); (globalThis as unknown as { ivDb?: Promise<Db> }).ivDb = Promise.resolve(on); });
after(() => on?.end());
const k = closingKit(() => on);

test("收到一半關掉開關：線上會議的句子、沒說怎麼收的、更正都不收，也不扣場；存過的重送與面對面照常", LIMIT, async () => {
  const c = await k.company(), token = randomBytes(32).toString("base64url");
  await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 5 });
  await k.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [c.iv.tenant, c.iv.me, sha(token)]);
  const meet = () => k.interview(c, { status: "planned", consent: ["transcript", "call"] });
  const call = async (id: string, method: string, path: string, body: object, line?: string) => {
    const { [method]: go } = await import(`../app/api/desk/interviews/[id]${line ? "/lines/[line]" : path}/route.ts`);
    const res: Response = await go(new Request(`https://opensaid.example.com/api/desk/interviews/${id}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), { params: Promise.resolve({ id, line }) });
    return res.status === 200 ? "好" : (await res.json()).error.code;
  };
  const line = (text: string, way?: string) => ({ client_id: randomUUID(), speaker: "candidate", text, start_ms: 0, end_ms: 900, ...(way && { way }) });
  const start = (id: string, mode: string) => call(id, "POST", "/start", { mode }), save = (id: string, ...lines: object[]) => call(id, "POST", "/lines", { lines });
  const fix = (id: string, l: { client_id: string }) => call(id, "PATCH", `/lines/${l.client_id}`, { speaker: "unknown" }, l.client_id);
  const texts = async (id: string) => (await k.sys("select text, speaker from iv.lines where interview_id = $1 order by created_at", [id])).map((l) => [l.text, l.speaker]);
  const used = async () => (await k.sys("select interview_id from iv.quota_ledger where tenant_id = $1 and kind = 'use'", [c.tenant])).map((x) => x.interview_id);

  process.env.OPENSAID_CALL = "on";
  const a = (await meet()).id, b = (await meet()).id, kept = line("關掉前存的", "call"), room = line("面對面", "room");
  assert.deepEqual([await start(a, "call"), await save(a, kept), await start(b, "call")], ["好", "好", "好"]);
  delete process.env.OPENSAID_CALL;
  for (const late of [[line("晚到的", "call")], [line("沒說怎麼收的")], [line("一起送的", "room"), line("晚到的", "call")], [kept, line("晚到的", "call")]]) assert.equal(await save(a, ...late), "no_call_consent");
  assert.deepEqual([await save(a, kept), await fix(a, kept), await save(b, line("第一句", "call"))], ["好", "no_call_consent", "no_call_consent"]);
  assert.deepEqual([await start(a, "call"), await start(a, "room"), await save(a, room), await fix(a, room)], ["no_call_consent", "好", "好", "好"]);
  assert.equal(await save(a, line("換了方式才補送", "call")), "no_call_consent");
  assert.deepEqual(await texts(a), [["關掉前存的", "candidate"], ["面對面", "unknown"]]);
  assert.deepEqual([await texts(b), await used()], [[], [a]], "整批取消，沒有存進去就不扣場");
});
