"use server";
// 只給頁面測試（page.dev.tsx 才會用到，正式版沒有）。
import { actPublic, type Result } from "../../../core/act.ts";

export async function send(): Promise<Result> {
  let nobody = false;
  const r = await actPublic("", async (q) => { nobody = (await q("select iv.me() is null and iv.tenant() is null as yes"))[0]!.yes; });
  return r.error ? r : { ok: nobody ? "已送出，沒有身分" : "已送出，有身分" };
}
