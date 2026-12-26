// 開通一家新公司：只有腳本會用，網站沒有這條路。
import type { Db } from "./db.ts";

export type NewPerson = { email: string; name: string; admin?: boolean; hire?: boolean };

export async function openCompany(on: Db, name: string, staff: NewPerson[]) {
  if (!staff.some((p) => p.admin)) throw new Error("至少要有一位管理員");
  return on.tx(async (q) => {
    const tenant = (await q("insert into iv.tenants (name) values ($1) returning id", [name]))[0]!.id as string;
    const ids: string[] = [];
    for (const p of staff) {
      const email = p.email.trim().toLowerCase();
      await q("insert into iv.accounts (email) values ($1) on conflict (email) do nothing", [email]);
      const account = (await q("select id from iv.accounts where email = $1", [email]))[0]!.id as string;
      await q("insert into iv.memberships (tenant_id, account_id, email, name, is_admin, can_hire) values ($1, $2, $3, $4, $5, $6)", [
        tenant, account, email, p.name, !!p.admin, !!p.hire
      ]);
      ids.push(account);
    }
    return { tenant, ids };
  });
}
