// 開始面試的規則一起成立。iv.start_interview 被好幾個資料庫檔各自整個重寫，後套的會蓋掉前面的規則而且不會報錯；
// 這裡在 db/ 全部套用之後，把每一條規則都走一遍。哪一條的檔還沒進 db/ 就先略過並寫明缺哪個檔，檔一合併就自動生效。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Query, Who } from "../core/db.ts";
import { codeOf } from "../core/errors.ts";
import { KEY, leaveKit } from "./leave-kit.ts";
import { openPostgres } from "./quota-kit.ts";

const files = readdirSync(join(import.meta.dirname, "../db")).filter((f) => f.endsWith(".sql"));
const has = (n: string) => files.some((f) => f.startsWith(`${n}_`));
type Need = [boolean, string];
const S: Need = [has("0014"), "0014（換方式）"], L: Need = [has("0015"), "0015（停止使用）"], C: Need = [has("0016"), "0016（線上會議另外同意）"];
const need = (...all: Need[]) => { const no = all.filter(([ok]) => !ok).map(([, what]) => what); return { timeout: 120_000, skip: no.length ? `db/ 還沒有 ${no.join("、")}` : false }; };

let pg: Awaited<ReturnType<typeof openPostgres>>;
before(async () => { pg = await openPostgres(); }, { timeout: 120_000 });
after(() => pg?.close());
const k = leaveKit(() => pg.owner, () => pg.app);
type Co = Awaited<ReturnType<typeof k.small>>;
const begin = (who: Who, id: string, mode: string) => k.run(who, (q) => q("select iv.start_interview($1, $2)", [id, mode])).then(() => "ok", codeOf);
const mode = async (id: string) => { const [r] = await k.sys("select status, mode from iv.interviews where id = $1", [id]); return r!.status === "planned" ? "planned" : r!.mode; };
const planned = (x: Co) => k.interview(x, { status: "planned" });
/** 線上會議的同意；還沒有這一項的版本不用。 */
const agree = async (candidate: string, yes = true) => {
  if (C[0]) await k.sys(`insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id, wording)
    select tenant_id, candidate_id, 'call', $2, notice_id, case when $2 then iv.call_wording() end from iv.consents where candidate_id = $1 and item = 'transcript' order by seq desc limit 1`, [candidate, yes]);
};
const unagree = (candidate: string) => k.sys("insert into iv.consents (tenant_id, candidate_id, item, granted, notice_id) select tenant_id, candidate_id, 'transcript', false, notice_id from iv.consents where candidate_id = $1 and item = 'transcript' order by seq desc limit 1", [candidate]);
/** 只有一場的公司。 */
async function one(): Promise<Co> {
  const c = await k.company(), name = (await k.sys("select name from iv.tenants where id = $1", [c.tenant]))[0]!.name as string;
  await k.f.add("quota_ledger", { tenant_id: c.tenant, kind: "trial", amount: 1 });
  const x = { ...c, name, second: await k.addAdmin(c, "另一位") };
  return { ...x, meet: await k.interview(x, { status: "planned" }) };
}

test("一直都有的：沒同意逐字稿、場次不足都不能開始；手動的不看同意與場次；同一種方式重送不出錯", need(), async () => {
  const x = await k.small(), a = await planned(x), b = await planned(x);
  await agree(a.candidate); await unagree(a.candidate);
  for (const m of ["room", "call"]) assert.equal(await begin(x.iv, a.id, m), "no_consent", m);
  assert.equal(await begin(x.iv, a.id, "manual"), "ok");
  assert.equal(await begin(x.iv, b.id, "room"), "ok"); assert.equal(await begin(x.iv, b.id, "room"), "ok");
  assert.equal(await begin(x.iv, b.id, "manual"), "already_started"); assert.equal(await begin(x.iv, a.id, "room"), "already_started");
  assert.deepEqual([await mode(a.id), await mode(b.id)], ["manual", "room"]);
  // 只剩一場：進行中還沒扣的也算
  const y = await one(), d = await planned(y);
  for (const r of [y.meet, d]) await agree(r.candidate);
  assert.equal(await begin(y.iv, y.meet.id, "room"), "ok");
  for (const m of ["room", "call"]) assert.equal(await begin(y.iv, d.id, m), "no_interviews_left", m);
  assert.equal(await mode(d.id), "planned"); assert.equal(await begin(y.iv, d.id, "manual"), "ok");
});

test("換方式：面對面和線上會議可以互換，場次用完了也能換；和手動之間不行；撤回後不能換", need(S), async () => {
  const x = await one(), r = x.meet;
  await agree(r.candidate);
  assert.equal(await begin(x.iv, r.id, "room"), "ok");
  for (const m of ["call", "room", "call"]) { assert.equal(await begin(x.iv, r.id, m), "ok", m); assert.equal(await mode(r.id), m); }
  assert.equal(await begin(x.iv, r.id, "manual"), "already_started");
  await unagree(r.candidate);
  assert.equal(await begin(x.iv, r.id, "room"), "no_consent"); assert.equal(await mode(r.id), "call");
});

test("等待刪除：三種方式都不能開始；已經開始的重送照常；取消後可以", need(L), async () => {
  const x = await k.small(), live = await planned(x), next = await planned(x);
  for (const r of [live, next]) await agree(r.candidate);
  assert.equal(await begin(x.iv, live.id, "room"), "ok");
  await k.asks(x);
  for (const m of ["room", "call", "manual"]) assert.equal(await begin(x.iv, next.id, m), "company_leaving", m);
  assert.equal(await mode(next.id), "planned");
  assert.equal(await begin(x.iv, live.id, "room"), "ok");
  await k.run(x.admin, (q) => q("select iv.leave_cancel()"));
  assert.equal(await begin(x.iv, next.id, "call"), "ok");
});

test("等待刪除時，已經開始的還可以換方式", need(S, L), async () => {
  const x = await k.small();
  await agree(x.meet.candidate);
  assert.equal(await begin(x.iv, x.meet.id, "room"), "ok");
  await k.asks(x);
  assert.equal(await begin(x.iv, x.meet.id, "call"), "ok"); assert.equal(await mode(x.meet.id), "call");
});

test("線上會議要另外同意：只同意逐字稿不行；同意後可以；撤回後重送也不行；面對面和手動不受影響", need(C), async () => {
  const x = await k.small(), a = await planned(x), b = await planned(x), c = await planned(x);
  assert.equal(await begin(x.iv, a.id, "call"), "no_call_consent"); assert.equal(await mode(a.id), "planned");
  await agree(a.candidate); assert.equal(await begin(x.iv, a.id, "call"), "ok");
  await agree(a.candidate, false); assert.equal(await begin(x.iv, a.id, "call"), "no_call_consent", "撤回後當成重送放行了");
  assert.equal(await begin(x.iv, b.id, "room"), "ok"); assert.equal(await begin(x.iv, c.id, "manual"), "ok");
});

test("從面對面換成線上會議，也要另外同意；撤回線上的，還可以換回面對面", need(S, C), async () => {
  const x = await k.small(), r = x.meet;
  assert.equal(await begin(x.iv, r.id, "room"), "ok");
  assert.equal(await begin(x.iv, r.id, "call"), "no_call_consent"); assert.equal(await mode(r.id), "room");
  await agree(r.candidate); assert.equal(await begin(x.iv, r.id, "call"), "ok");
  await agree(r.candidate, false); assert.equal(await begin(x.iv, r.id, "room"), "ok");
});

test("和要求刪除公司同時：三種方式（連手動）都分得出先後；先開始的照常，先要求的就開始不了", need(L), async () => {
  type Go = [Who, (q: Query) => Promise<unknown>];
  const start = (x: Co, m: string): Go => [x.iv, (q) => q("select iv.start_interview($1, $2)", [x.meet.id, m])];
  const ask = (x: Co): Go => [x.admin, (q) => q("select iv.leave_ask($1, $2)", [x.name, KEY])];
  for (const m of ["room", "call", "manual"]) {
    const a = await k.small(); await agree(a.meet.candidate);
    const x = await pg.inTurn(start(a, m), ask(a));
    assert.deepEqual([x.first.error, x.second.error], [undefined, undefined], m); assert.equal(await mode(a.meet.id), m);
    const b = await k.small(); await agree(b.meet.candidate);
    const y = await pg.inTurn(ask(b), start(b, m));
    assert.equal(y.first.error, undefined, m); assert.ok(y.second.error, `${m}：先要求了還開始得了`); assert.equal(codeOf(y.second.error), "company_leaving", m);
    assert.equal(await mode(b.meet.id), "planned");
  }
});
