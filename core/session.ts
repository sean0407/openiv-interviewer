// 每個頁面與動作都從 context() 取身分。帳號、公司是否還有效，每次都重新查，停用立刻生效。
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { as, type Query } from "./db.ts";
import { devAllowed, open, seal, type Session } from "./token.ts";

const HOURS = 12;
const COOKIE = "iv_session";
export const devLogin = async () => devAllowed(process.env, (await headers()).get("host"));

export function secret() {
  const s = process.env.AUTH_SECRET ?? "";
  if (s.length < 32) throw new Error("AUTH_SECRET is missing or too short");
  return s;
}
export async function begin(s: Omit<Session, "exp">, exp = Date.now() + HOURS * 3600_000) {
  (await cookies()).set(COOKIE, seal({ ...s, exp }, secret()), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", expires: new Date(exp)
  });
}
export const finish = async () => void (await cookies()).delete(COOKIE);

export type Company = { tenant_id: string; tenant_name: string; name: string; email: string; is_admin: boolean; can_hire: boolean };
export const signedIn = cache(async () => {
  const s = open((await cookies()).get(COOKIE)?.value, secret());
  if (!s) redirect("/login");
  const all = (await as({ me: s.me, tenant: null }, (q) => q("select * from iv.my_tenants()"))) as Company[];
  if (!all[0]) redirect("/login?error=not_allowed");
  return { ...s, all };
});
export const context = cache(async () => {
  const { me, tenant, all } = await signedIn();
  // 不替使用者猜公司：有好幾家或原本那家已經不能用，就請他自己選
  const here = tenant ? all.find((c) => c.tenant_id === tenant) : all.length === 1 ? all[0] : undefined;
  if (!here) redirect("/choose");
  const who = { me, tenant: here.tenant_id };
  return { who, here, all, run: <T,>(f: (q: Query) => Promise<T>) => as(who, f) };
});
