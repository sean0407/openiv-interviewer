"use server";
// 職缺頁的動作。每個都回傳新的 rev 或版本號：畫面只在自己存好之後才更新它，不從重新整理拿別人的。
import { act, type Result } from "../../core/act.ts";
import type { Query } from "../../core/db.ts";
import * as h from "../../core/hiring.ts";
import * as s from "../../core/standards.ts";

export const editJob = async (f: FormData): Promise<Result<{ version: number }>> => act("已儲存。", f, async (q) => {
  await h.editJob(q, f.get("job"), f.get("version"), f.get("title"), f.get("description"));
  return { ok: true as const, data: { version: (await h.job(q, f.get("job"))).version } };
});

type Out = Result<s.Board, s.Problem>;
const change = (ok: string, f: FormData, run: (q: Query, who: s.Staff) => Promise<s.Saved>): Promise<Out> => act(ok, f, async (q, who) => {
  const r = await run(q, who);
  return r.ok ? { ok: true as const, data: r.board } : r;
});
const parsed = (v: FormDataEntryValue | null): unknown => {
  try {
    return JSON.parse(String(v));
  } catch {
    return null;
  }
};
export const saveStandard = async (f: FormData): Promise<Out> => change("已儲存草稿。", f, (q, who) => s.save(q, who, f.get("job"), f.get("rev"), parsed(f.get("skills"))));
export const settleStandard = async (f: FormData): Promise<Out> => change("已定案。", f, (q, who) => s.finalize(q, who, f.get("job"), f.get("rev")));
export const nextStandard = async (f: FormData): Promise<Out> => change("已開新版本，可以開始修改。", f, async (q, who) => ({ ok: true, board: await s.openVersion(q, who, f.get("job"), f.get("rev")) }));
