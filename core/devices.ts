// 登入中的電腦：看自己的、管理員看公司其他人的、登出其中一台。約定見 CONTRACT.md「登入的電腦」，規則在 db/0013_devices.sql。
import type { Query } from "./db.ts";
import { id as uuid } from "./hiring.ts";

export type Device = { id: string; system: "mac" | "windows" | "unknown"; created_at: Date; seen_at: Date };
export type Theirs = Device & { account_id: string; name: string; email: string };

/** 自己的：資料列規則只給看自己的。最近用的在前面。 */
export const mine = async (q: Query) =>
  (await q("select id, system, created_at, seen_at from iv.devices where account_id = iv.me() and revoked_at is null and expires_at > now() order by seen_at desc, id")) as Device[];
/** 公司其他人的。不是管理員丟 forbidden。 */
export const others = async (q: Query) => (await q("select id, account_id, name, email, system, created_at, seen_at from iv.company_devices()")) as Theirs[];
/** 不是自己的、別家公司的、猜的編號都丟一樣的 not_found。 */
export const signOut = async (q: Query, device: unknown) => void (await q("select iv.sign_out_device($1)", [uuid(device)]));
