// 應徵者測試共用的假資料。假資料用資料庫擁有者直接寫，不靠 core/candidates.ts，才看得出是哪一個函式壞掉。
import { createHash, randomBytes } from "node:crypto";
import type { Item, Staff } from "../core/candidates.ts";
import { as, type Db, type Query, type Row } from "../core/db.ts";
import * as h from "../core/hiring.ts";
import { firm } from "./wire.ts";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** 比對原句時不計空白：PDF 貼上的文字常在中間斷行。 */
export const squash = (s: string) => s.replace(/\s+/g, "");

/** q 是資料庫擁有者的查詢。 */
export function fixtures(q: Query) {
  const add = async (table: string, v: Record<string, unknown>): Promise<Row> => {
    const keys = Object.keys(v);
    return (await q(`insert into iv.${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning *`, Object.values(v)))[0]!;
  };
  /** 好幾列一句寫完，照順序。每一列的欄位要一樣。 */
  const addAll = async (table: string, all: Record<string, unknown>[]): Promise<Row[]> => {
    if (!all.length) return [];
    const keys = Object.keys(all[0]!), n = keys.length;
    return q(`insert into iv.${table} (${keys.join(", ")}) values ${all.map((_, r) => `(${keys.map((_, i) => `$${r * n + i + 1}`).join(", ")})`).join(", ")} returning *`, all.flatMap((v) => keys.map((k) => v[k])));
  };
  return {
    add, addAll,
    candidate: async (tenant: string, job: string, name = "林測試", email = "lin.test@example.com") =>
      (await add("candidates", { tenant_id: tenant, job_id: job, name, email })).id as string,
    resume: (tenant: string, id: string, body: string) => add("resumes", { tenant_id: tenant, candidate_id: id, body }),
    notice: async (tenant: string, body = "我們會用你的資料安排面試。", backup_days = 23, contact_email = "hr@example.com") => {
      const version = (await q("select coalesce(max(version), 0)::int + 1 as n from iv.notices where tenant_id = $1", [tenant]))[0]!.n;
      const id = (await add("notices", { tenant_id: tenant, version, body, backup_days, contact_email })).id as string;
      await q("update iv.notices set published_at = now() where id = $1", [id]);
      return id;
    },
    link: async (tenant: string, id: string, notice: string) => {
      const token = randomBytes(24).toString("base64url");
      const invite = (await add("invites", { tenant_id: tenant, candidate_id: id, notice_id: notice, token_hash: sha(token) })).id as string;
      return { token, invite };
    },
    /** 沒有連結就沒有有效的同意：還沒有任何連結時先補一個，已作廢，所以畫面上不會多出有效的連結。 */
    consent: async (tenant: string, id: string, notice: string, item: Item | "call", granted = true) => {
      await q("insert into iv.invites (tenant_id, candidate_id, notice_id, token_hash, revoked_at) select $1, $2, $3, $4, now() where not exists (select 1 from iv.invites where candidate_id = $2)", [tenant, id, notice, sha(randomBytes(24).toString("base64url"))]);
      return add("consents", { tenant_id: tenant, candidate_id: id, item, granted, notice_id: notice, ...(item === "call" && granted && { wording: 1 }) });
    },
    /** 資料庫有沒有「線上會議要另外同意」（NNNN_call_consent.sql）；還沒放進 db/ 時，原本的檢查照舊跑。 */
    asksCall: async () => (await q("select 1 where to_regprocedure('iv.call_wording()') is not null"))[0] !== undefined,
    expire: (invite: string) => q("update iv.invites set created_at = now() - interval '31 days', expires_at = now() - interval '1 day' where id = $1", [invite]),
    revoke: (invite: string) => q("update iv.invites set revoked_at = now() where id = $1", [invite])
  };
}

let n = 0;
/** 一家公司、兩個職缺、各自的負責人。onJob 在職缺裡但沒被指派；iv 沒加入職缺，由各測試指派。 */
export async function shop(on: Db) {
  const tag = `c${++n}`;
  const { tenant, ids } = await firm(on, `${tag} 測試公司`, [
    { email: `admin@${tag}.test`, name: "管理員", admin: true }, { email: `lead@${tag}.test`, name: "負責人", hire: true },
    { email: `other@${tag}.test`, name: "別的負責人", hire: true }, { email: `on@${tag}.test`, name: "職缺成員" }, { email: `iv@${tag}.test`, name: "面試官" }
  ]);
  const [admin, lead, other, onJob, iv] = ids.map((me): Staff => ({ me, tenant })) as [Staff, Staff, Staff, Staff, Staff];
  const job = await as(lead, (q) => h.addJob(q, lead, "門市主管", "帶領門市團隊。"), on);
  const job2 = await as(other, (q) => h.addJob(q, other, "會計", ""), on);
  await as(lead, (q) => h.assign(q, tenant, job, onJob.me, false), on);
  return { tenant, admin, lead, other, onJob, iv, job, job2 };
}
export type Shop = Awaited<ReturnType<typeof shop>>;
