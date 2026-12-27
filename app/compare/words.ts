// 比較與決定共用的字。只放純文字的東西，瀏覽器也能用。
import type { Choice } from "../../core/decisions.ts";

export const CHOICE: Record<Choice, string> = { hire: "錄取", again: "再面試一次", no: "不錄取" };
export const FIRST = "先交出你自己的評分";
