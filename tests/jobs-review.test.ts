// 評分標準：獨立審查找到的問題，每條在修之前都會失敗。提醒的句型在 fair.test.ts。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { localDb, type Db } from "../core/db.ts";
import { concerns, finalize, type Skill } from "../core/standards.ts";
import { good, kit, refuses, skills, tweak } from "./jobs-kit.ts";

let on: Db;
const k = kit(() => on);
let A: Awaited<ReturnType<typeof k.company>>;
before(async () => { on = await localDb(); A = await k.company(); });
after(() => on?.end());

describe("提醒的速度：會卡住整台伺服器，所以每一欄都填滿也要很快", () => {
  const fill = (word: string, size: number) => word.repeat(Math.ceil(size / word.length)).slice(0, size);
  const full = (word: string): Skill[] => Array.from({ length: 6 }, () => ({
    name: fill(word, 120), description: fill(word, 4000), questions: Array.from({ length: 5 }, () => fill(word, 1000)), levels: Array.from({ length: 5 }, () => fill(word, 1000))
  }));
  for (const word of ["年齡", "星座", "顧客年齡", "核對年齡", "顧客的年齡、星座、宗教、口音、", "你", "你們家"]) test(`全部填滿「${word}」`, () => {
    const list = full(word);
    // 取三次裡最快的：量的是演算法，不是那一刻機器有多忙
    const ms = Math.min(...[0, 1, 2].map(() => { const t = performance.now(); concerns(list); return performance.now() - t; }));
    assert.ok(ms < 200, `花了 ${Math.round(ms)} 毫秒`);
  });
});

describe("儲存與定案", () => {
  test("存好了但沒收到回應，用舊的 rev 再送同一份：算成功，拿到新的 rev", async () => {
    const job = await k.job(A.lead), { rev } = await k.board(A.lead, job), mine = skills(4, "甲");
    const first = good(await k.save(A.lead, job, rev, mine)), was = await k.snapshot(), again = good(await k.save(A.lead, job, rev, mine));
    assert.deepEqual(again, first);
    assert.equal(await k.snapshot(), was, "沒有要改的，就什麼都不寫");
    good(await k.save(A.lead, job, again.rev, skills(5, "乙")));
  });
  test("內容差一個字、已定案、不是負責人：還是要擋", async () => {
    const job = await k.job(A.lead), { rev } = await k.board(A.lead, job), mine = skills(4, "甲");
    good(await k.save(A.lead, job, rev, mine));
    await refuses(k.save(A.lead, job, rev, tweak(mine, (l) => { l[3]!.levels[4] += "。"; })), ["changed"]);
    await refuses(k.save(A.lead, job, rev, tweak(mine, (l) => { l.reverse(); })), ["changed"]);
    for (const who of [A.iv, A.admin, A.lead2]) await refuses(k.save(who, job, rev, mine), ["forbidden", "not_found"]);
    await k.settle(A.lead, job);
    await refuses(k.save(A.lead, job, rev, mine), ["changed", "standard_final"]);
  });
  test("定案時一列都沒改到：不能說已定案", async () => {
    const job = await k.job(A.lead), { rev } = await k.put(A.lead, job, skills(4));
    await refuses(k.run(A.lead, (q) => finalize((sql, params) => (/^\s*update iv\.standards/.test(sql) ? Promise.resolve([]) : q(sql, params)), A.lead, job, rev)), ["forbidden"]);
    assert.equal((await k.stored(job))[0]!.status, "draft");
  });
});
