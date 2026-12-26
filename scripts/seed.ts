// 本機假資料：兩家公司、很多人、很長的名字。只對全新的本機資料庫有效。
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { as, localDb } from "../core/db.ts";
import * as h from "../core/hiring.ts";
import { openCompany } from "../core/tenants.ts";

const env = existsSync(".env.local") ? readFileSync(".env.local", "utf8") : "";
if (!/^AUTH_SECRET=/m.test(env)) appendFileSync(".env.local", `AUTH_SECRET=${randomBytes(32).toString("base64url")}\nDEV_LOGIN=1\n`, { mode: 0o600 });

const on = await localDb(process.env.IV_DATA || ".data");
if ((await on.tx((q) => q("select 1 from iv.tenants limit 1")))[0]) console.log("已經有資料，沒有更動。");
else {
  const crowd = Array.from({ length: 24 }, (_, i) => ({ email: `very.long.interviewer.name.${i + 1}@subsidiary-of-a-company.test`, name: i % 3 ? `測試面試官 ${i + 1}` : `歐陽測試名字特別長的資深面試官 ${i + 1}` }));
  const a = await openCompany(on, "甲測試股份有限公司台灣分公司", [
    { email: "admin@a.test", name: "甲管理員", admin: true }, { email: "lead@a.test", name: "甲負責人", hire: true }, { email: "iv@a.test", name: "甲面試官" }, { email: "both@x.test", name: "兼任顧問" }, { email: "both.admin@x.test", name: "集團人資", admin: true }, ...crowd
  ]);
  const b = await openCompany(on, "乙測試公司", [{ email: "admin@b.test", name: "乙管理員", admin: true, hire: true }, { email: "both@x.test", name: "兼任顧問" }, { email: "both.admin@x.test", name: "集團人資", admin: true }]);
  const lead = { me: a.ids[1]!, tenant: a.tenant }, other = { me: b.ids[0]!, tenant: b.tenant };
  await as(lead, async (q) => {
    const titles = ["門市主管", "護理師（夜班）", "Senior Backend Engineer, Payments and Reconciliation Platform (Taipei / Remote)", "負責北區通路業務拓展與經銷商關係維護並兼任教育訓練規劃的資深業務專員"];
    for (const [i, t] of [...titles, ...Array.from({ length: 12 }, (_, n) => `測試職缺 ${n + 1}`)].entries()) {
      const job = await h.addJob(q, lead, t, "負責門市營運、排班與庫存。\n帶領 8 人團隊。\n".repeat(12));
      await h.setStatus(q, job, (["open", "draft", "open", "closed"] as const)[i % 4]);
      for (const p of a.ids.slice(2, i ? 4 : 20)) await h.assign(q, a.tenant, job, p, false);
    }
  }, on);
  await as(other, (q) => h.addJob(q, other, "乙公司的機密職缺", "只有乙公司看得到。"), on);
  console.log("假資料完成。");
}
await on.end();
