// 驗收 IV12：到達公司用量上限就停止 AI（真的沒有送出），同一個職缺可以改用手動做完。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fakeAi, type Ai } from "../core/ai.ts";
import { localDb, type Db } from "../core/db.ts";
import { generate, type Staff } from "../core/standards.ts";
import { good, kit, refuses, reply, skills } from "./jobs-kit.ts";

let on: Db;
const k = kit(() => on);
before(async () => { on = await localDb(); });
after(() => on?.end());

/** 上限 limit、本月已經用了 used 的公司 */
async function company(limit: number, used: number) {
  const c = await k.company();
  await k.sys("update iv.tenants set ai_limit_micro_usd = $2 where id = $1", [c.tenant, limit]);
  if (used) await k.sys("insert into iv.ai_usage (tenant_id, purpose, micro_usd) values ($1, 'score', $2)", [c.tenant, used]);
  return c;
}
const spent = async (tenant: string) => (await k.sys("select micro_usd::int as n from iv.ai_usage where tenant_id = $1 and purpose = 'standard'", [tenant])).map((r) => r.n as number);
const model = (answer: () => unknown, cost: number) => {
  const m: { sent: number; ai: Ai } = { sent: 0, ai: fakeAi(() => { m.sent += 1; return answer(); }, { db: on, cost }) };
  return m;
};
const ask = async (who: Staff, jobId: string, ai: Ai) => generate({ who, jobId, rev: (await k.board(who, jobId)).rev, ai, on });

test("到達上限：沒有送出、不記費用、說明原因；接著同一個職缺可以手動做完並定案", async () => {
  for (const [limit, used] of [[100, 100], [100, 250], [0, 0]] as const) {
    const c = await company(limit, used), job = await k.job(c.lead), m = model(() => reply(), 9);
    for (let i = 0; i < 2; i++) {
      const r = await ask(c.lead, job, m.ai);
      assert.ok(!r.ok);
      assert.equal(r.why, "limit");
      assert.match(r.message, /手動/, "要告訴使用者可以改用手動");
    }
    assert.equal(m.sent, 0, "到達上限還是送出了");
    assert.deepEqual(await spent(c.tenant), []);
    assert.deepEqual((await k.stored(job)).flatMap((s) => s.skills), []);

    await k.put(c.lead, job, skills(4, "手動"));
    await k.settle(c.lead, job);
    assert.deepEqual(await k.stored(job), [{ version: 1, status: "final", skills: skills(4, "手動") }]);
  }
});

test("到達上限：已經手動輸入的草稿不會不見", async () => {
  const c = await company(100, 100), job = await k.job(c.lead), m = model(() => reply(4, "機器"), 9);
  await k.put(c.lead, job, skills(5, "手動"));
  assert.equal((await ask(c.lead, job, m.ai)).ok, false);
  assert.equal(m.sent, 0);
  assert.deepEqual(await k.stored(job), [{ version: 1, status: "draft", skills: skills(5, "手動") }]);
});

test("還沒到上限可以用，費用記到這家公司；用到上限後，同公司別的職缺也停，別家不受影響", async () => {
  const c = await company(100, 60), other = await company(100, 0);
  const first = await k.job(c.lead), second = await k.job(c.lead2), theirs = await k.job(other.lead), m = model(() => reply(), 40);
  good(await ask(c.lead, first, m.ai));
  assert.deepEqual(await spent(c.tenant), [40]);
  const r = await ask(c.lead2, second, m.ai);
  assert.ok(!r.ok && r.why === "limit");
  assert.equal(m.sent, 1);
  good(await ask(other.lead, theirs, m.ai));
  assert.equal(m.sent, 2);
});

test("第一次回覆不合格又剛好用完：不再送第二次，草稿不變", async () => {
  const c = await company(100, 60), job = await k.job(c.lead), m = model(() => reply(3), 40);
  await k.put(c.lead, job, skills(4, "手動"));
  const r = await ask(c.lead, job, m.ai);
  assert.ok(!r.ok && r.why === "limit" && /手動/.test(r.message));
  assert.equal(m.sent, 1);
  assert.deepEqual(await spent(c.tenant), [40], "送出的那一次照記");
  assert.deepEqual((await k.stored(job))[0]!.skills, skills(4, "手動"));
});

test("沒有權限的人看不出公司到上限了沒", async () => {
  const full = await company(100, 100), free = await company(100, 0);
  for (const c of [full, free]) {
    const job = await k.job(c.lead), { rev } = await k.board(c.lead, job), m = model(() => reply(), 1);
    await refuses(generate({ who: c.lead2, jobId: job, rev, ai: m.ai, on }), ["forbidden", "not_found"]);
    assert.equal(m.sent, 0);
  }
});
