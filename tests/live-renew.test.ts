// 真的 Postgres、兩條連線：斷線的那台連回來，和另一台按「開始收音」同時發生，只有一台收得到。
// tests/live-one-device.test.ts 用的 PGlite 只有一條連線，看不出少了鎖。約定見 CONTRACT.md「同一場同時只能一台電腦收音」。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { codeOf } from "../core/errors.ts";
import { sha } from "./candidates-kit.ts";
import { company, openPostgres, type Company, type Step } from "./quota-kit.ts";

let pg: Awaited<ReturnType<typeof openPostgres>>, c: Company;
before(async () => {
  pg = await openPostgres();
  // 提案還沒放進 db/ 時用 tests/ 裡的
  if (!readdirSync("db").some((f) => f.endsWith("_renew.sql"))) {
    const sql = readFileSync("tests/proposed-renew.sql", "utf8").replace(/^--.*$/gm, ""), [head, body, tail] = sql.split("$$");
    const parts = head!.split(";"), create = parts.pop()!, [end, ...rest] = tail!.split(";");
    await pg.owner.tx(async (q) => { for (const s of [...parts, `${create}$$${body}$$${end}`, ...rest]) if (s.trim()) await q(s); });
  }
  c = await company(pg.owner, 5);
});
after(() => pg?.close());

test("連回來與另一台開始同時發生：後到的等先到的，再看是誰佔著", async () => {
  for (const back of [true, false]) {
    const { id } = await c.planned([c.iv, c.lead]);
    const device = async (who: { me: string; tenant: string }) => {
      const token = randomBytes(32).toString("base64url");
      await c.sys("insert into iv.devices (tenant_id, account_id, token_hash) values ($1, $2, $3)", [who.tenant, who.me, sha(token)]);
      return token;
    };
    const a = await device(c.iv), b = await device(c.lead);
    await c.sys("insert into iv.recorders (interview_id, tenant_id, device_id, seen_at) select $1, tenant_id, id, now() - interval '3 minutes' from iv.devices where token_hash = $2", [id, sha(a)]);
    const renew: Step = (q) => q("select iv.renew_interview($1, $2)", [id, a]), start: Step = (q) => q("select iv.hold_interview($1, $2, true)", [id, b]);
    const r = back ? await pg.inTurn([c.iv, renew], [c.lead, start]) : await pg.inTurn([c.lead, start], [c.iv, renew]);
    assert.equal(r.first.error, undefined);
    assert.ok(r.second.error, "兩台都以為是自己在收");
    assert.equal(codeOf(r.second.error), "other_device");
    const [row] = await c.sys("select d.token_hash from iv.recorders r join iv.devices d on d.id = r.device_id where r.interview_id = $1", [id]);
    assert.equal(row!.token_hash, sha(back ? a : b));
  }
});
