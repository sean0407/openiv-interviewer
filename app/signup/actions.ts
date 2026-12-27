"use server";
// 公司註冊的動作。讀寫 cookie、取 IP、轉頁在這裡，其他都在 core/signup.ts。
import type { Result } from "../../core/act.ts";

/** 填表送出。成功（包括信沒寄出）就轉到 /signup/code。 */
export async function apply(_f: FormData): Promise<Result> { throw new Error("todo"); }
/** 輸入驗證碼。 */
export async function confirm(_f: FormData): Promise<Result> { throw new Error("todo"); }
/** 用原本填的內容再寄一次。 */
export async function resend(_f: FormData): Promise<Result> { throw new Error("todo"); }
