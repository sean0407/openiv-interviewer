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

// 提醒會卡住整台伺服器，所以每一欄都填滿也要很快。各種寫法的速度在 fair.test.ts，這裡只看整份標準一起算的時候。
test("整份標準每一欄都填滿時，提醒的時間還是和字數成正比", async () => {
  const fill = (word: string, size: number) => word.repeat(Math.ceil(size / word.length)).slice(0, size);
  const full = (word: string, part: number): Skill[] => Array.from({ length: 6 }, () => ({
    name: fill(word, 120 * part), description: fill(word, 4000 * part), questions: Array.from({ length: 5 }, () => fill(word, 1000 * part)), levels: Array.from({ length: 5 }, () => fill(word, 1000 * part))
  }));
  for (const word of ["年齡", "顧客的年齡、星座、宗教、口音、", "你"]) {
    // 比四分之一滿和全滿的時間，不看絕對值：線性大約是 4 倍，平方是 16 倍。短的連跑四次再平均，兩邊被別的程式插隊的機會才一樣。
    // 超標就等一下再量，前面最快的一次留著，三輪都超標才算失敗（和 fair.test.ts 同樣的量法）。
    const lists = [full(word, 0.25), full(word, 1)], best = [Infinity, Infinity], tried: string[] = [];
    for (let round = 0; round < 3; round++) {
      if (round) await new Promise((done) => setTimeout(done, 200));
      for (let n = 0; n < 3; n++) for (const [i, list] of lists.entries()) {
        const again = i ? 1 : 4, start = performance.now();
        for (let k = 0; k < again; k++) concerns(list);
        best[i] = Math.min(best[i]!, (performance.now() - start) / again);
      }
      const [a, b] = best as [number, number];
      assert.ok(b < 5_000, `「${word}」花了 ${Math.round(b)} 毫秒，像是卡死了`);
      if (b / a < 8) break;
      tried.push(`${a.toFixed(2)} → ${b.toFixed(2)} 毫秒，${(b / a).toFixed(1)} 倍`);
    }
    assert.ok(tried.length < 3, `「${word}」三輪都超標：${tried.join("；")}`);
  }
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
