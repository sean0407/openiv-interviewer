"use server";
// 同意說明與條款。只記現在這一版、本人在這家公司的；規則在 db/0018_agree.sql，約定見 CONTRACT.md「使用者的說明與條款」。
import { redirect } from "next/navigation";
import { act, actInBrowser, isForm, NOT_FORM, type Result } from "../../core/act.ts";
import { UserError } from "../../core/errors.ts";
import { standing } from "../../core/legal.ts";

export async function agree(f: FormData): Promise<Result> {
  if (!isForm(f)) return NOT_FORM;
  // 勾選框的值是畫面上那一版；沒勾或空的是 null
  const user = f.get("user") || null, company = f.get("company") || null;
  let done = false;
  // 代表公司的那一份，App 裡不能同意
  const r = await (company ? actInBrowser : act)("已經記下你的同意。", f, async (q) => {
    const { now, admin } = await standing(q);
    if (now.state === "missing") throw new UserError("legal_missing");
    if (now.state === "ready") {
      if (!user && !company) throw new UserError("agree_tick");
      if (company && !admin) throw new UserError("forbidden");
      // 有一個不對就兩個都不記
      if ((user && user !== now.user.version) || (company && company !== now.company.version)) throw new UserError("agree_changed");
      if (user) await q("select iv.agree('user', $1)", [user]);
      if (company) await q("select iv.agree('company', $1)", [company]);
    }
    done = (await standing(q)).stop === null;
  }, true);
  if (r.error || !done) return r;
  redirect("/");
}
