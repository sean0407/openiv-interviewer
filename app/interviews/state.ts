// 桌面 App 的狀態與通知，形狀見 CONTRACT.md「網頁叫得動的指令」。純函式，不碰畫面。
import type { Line, Speaker } from "../../core/contract.ts";

/** saved：公司已經存好。 */
export type Said = Line & { saved: boolean };
export type Lang = "zh-TW" | "en-US";
/** 收音方式：面對面、線上會議 */
export type Way = "room" | "call";
/** 線上會議的兩路：電腦的聲音、麥克風 */
export type Side = "candidate" | "interviewer";
export type Live = {
  seq: number;
  /** App 現在或最後一次開的那一場 */
  interview: string | null;
  phase: "idle" | "starting" | "listening" | "stopping" | "ended";
  problem: string | null;
  /** 撤回同意時刪掉幾句還沒存的 */
  dropped: number;
  sending: "ok" | "offline" | "signed_out";
  waiting: number;
  downloading: boolean;
  speaking: Speaker;
  lang: Lang;
  partial: string;
  lines: Said[];
  /** 通知裡作廢的句子；完整狀態裡是空的 */
  gone: string[];
  /** 以下是整台電腦的，不分哪一場。別的帳號或公司還沒送出的句數、「結束面試」場數 */
  others: number;
  others_ending: number;
  /** 24 小時內會因為滿 7 天被刪的句數、已經因此刪掉的句數 */
  expiring: number;
  expired: number;
  /** 這台電腦存不了未送出的字 */
  unkept: boolean;
  /** 這台電腦被登出了，重新登入後才變回 false。舊版 App 沒有這個欄位，就照 problem 看 */
  revoked?: boolean;
  /** 以下三個舊版 App 沒有，就是面對面 */
  way?: Way;
  /** 線上會議正在說的，一路一筆；面對面看 partial */
  partials?: { speaker: Speaker; text: string }[];
  /** 線上會議收音中，兩路各是 ok、quiet 或停掉的原因；其他時候是 null */
  sides?: Record<Side, string> | null;
};

/** 套用一則通知，不改原本的物件。漏了一則回 null，要重新要完整狀態；舊的通知不理。 */
export function apply(now: Live, change: Live): Live | null {
  if (change.seq <= now.seq) return now;
  if (change.seq !== now.seq + 1) return null;
  const lines = new Map((change.interview === now.interview ? now.lines : []).map((l) => [l.client_id, l]));
  for (const id of change.gone) lines.delete(id);
  for (const l of change.lines) lines.set(l.client_id, l);
  return { ...change, lines: [...lines.values()], gone: [] };
}

/** 公司存的加上 App 裡的，照時間排。同一句以 App 的為準：剛改的說話者還沒存回公司。 */
export function together(interview: string, stored: Line[], live: Live | null): Said[] {
  const all = new Map(stored.map((l): [string, Said] => [l.client_id, { ...l, saved: true }]));
  if (live?.interview === interview) for (const l of live.lines) all.set(l.client_id, l);
  return [...all.values()].sort((a, b) => a.start_ms - b.start_ms || (a.client_id < b.client_id ? -1 : 1));
}
