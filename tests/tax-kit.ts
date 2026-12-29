// 統編被別人先註冊的測試共用。約定見 CONTRACT.md「統編被別人先註冊」。寫功能的人不能改這個檔。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { as, type Db } from "../core/db.ts";
import { KEY } from "./leave-kit.ts";
import { log, part, type Firm, type World } from "./ops-kit.ts";
import { mailTo } from "./signup-kit.ts";

export const NOBODY = { me: null, tenant: null };
export const LOST = [{ actor: null, action: "tenants.tax", detail: { changed: ["tax_id"] } }];
export function taxKit(w: () => World) {
  const sys: World["sys"] = (sql, params) => w().sys(sql, params);
  /** 驗證碼已經輸對的申請，回傳 token。 */
  async function applied(tax: string, email = mailTo()) {
    const token = randomUUID();
    await sys("delete from iv.signups where email = $1", [email]);
    await sys("insert into iv.signups (token_hash, code_hash, company, tax_id, email, name, created_at, passed) values (iv.hash($1), 'x', '虛構的真公司', $2, $3, '真管理員', now(), true)", [token, tax, email]);
    return token;
  }
  const open = (token: string, on: Db = w().app) => as(NOBODY, (q) => q("select iv.signup_open($1, $2) as trial", [token, KEY]), on).then((r) => r[0]!.trial as boolean);
  /** 用這個統編開通；回傳有沒有試用，或被拒絕的代碼。 */
  const signUp = async (tax: string, email?: string) => open(await applied(tax, email)).catch((e: Error) => e.message);
  const holder = async (tax: string) => (await sys("select id from iv.tenants where tax_id = $1", [tax]))[0]?.id as string | undefined;
  const taxOf = async (tenant: string) => (await sys("select tax_id from iv.tenants where id = $1", [tenant]))[0]!.tax_id as string | null;
  async function run(args: string[], on: Db = w().sean) {
    const { ops } = await part<{ ops: (a: string[], d: { on: Db; say: (l: string) => void }) => Promise<number> }>("scripts/ops.ts", "ops");
    const out: string[] = [], had = (await log(w())).length, exit = await ops(args, { on, say: (l) => { out.push(l); } });
    return { exit, text: out.join("\n"), log: (await log(w())).slice(had).map((r) => [r.action, r.target, r.reason, r.code]) };
  }
  const WHY = ["--reason", "customer_request"], go = async (args: string[]) => { const r = await run([...args, ...WHY, "--yes"]); assert.equal(r.exit, 0, r.text); return r; };
  const release = (tenant: string, tax: string, email: string) => go(["tax-release", tenant, tax, email]);
  const set = (tenant: string, tax: string) => go(["tax-set", tenant, tax]);
  const buy = (x: Firm, tax: string | null = null) => as(x.admin, (q) => q("select id, trade_no from iv.pay_start('pack20', 'ecpay', null, $1, $2, now())", [tax, tax && "虛構買受人"]), w().app).then((r) => r[0] as { id: string; trade_no: string });
  const lost = (who: Firm["iv"]) => as(who, (q) => q("select iv.tax_lost() as yes"), w().app).then((r) => r[0]!.yes as boolean);
  const audits = (tenant: string) => sys("select actor, action, detail from iv.audit where tenant_id = $1 and action = 'tenants.tax' order by id", [tenant]);
  return { sys, applied, open, signUp, holder, taxOf, run, go, release, set, buy, lost, audits, WHY };
}
