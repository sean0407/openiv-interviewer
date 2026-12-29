"use server";
// 下單與退款。退款不用先同意說明與條款，下單要。身分在這裡核對，規則在 core/pay.ts 與資料庫。不能用 act()、actInBrowser()：等綠界的時候不能開著交易；桌面 App 的登入由 forForm 的第二個參數擋。
import { revalidatePath } from "next/cache";
import { isForm, NOT_FORM, type Result } from "../../core/act.ts";
import { codeOf, messageOf } from "../../core/errors.ts";
import * as pay from "../../core/pay.ts";
import { forForm } from "../../core/session.ts";

export type Checkout = { action: string; fields: Record<string, string> };

export async function buy(f: FormData): Promise<Result<Checkout>> {
  if (!isForm(f)) return NOT_FORM;
  try {
    const { who } = await forForm(f.get("tenant"), true);
    const r = await pay.buy(pay.site(), who, { plan: f.get("plan"), carrier: f.get("carrier"), barcode: f.get("barcode"), tax: f.get("tax"), buyer: f.get("buyer") });
    return r.ok ? { ok: "訂單已建立，正在打開綠界的付款頁。沒有打開的話，請重新整理後再試一次。", data: { action: r.action, fields: r.fields } } : { error: pay.say(r.code) };
  } catch (e) {
    return { error: messageOf(codeOf(e))! };
  }
}
export async function refund(f: FormData): Promise<Result> {
  if (!isForm(f)) return NOT_FORM;
  try {
    const { who } = await forForm(f.get("tenant"), true, true);
    const r = await pay.refund(pay.site(), who, f.get("order"));
    revalidatePath("/", "layout");
    if (!r.ok) return { error: pay.say(r.code) };
    return { ok: r.status === "refunded" ? "退款完成。" : "已收到你的退款申請，場次已經先收回。系統會接著處理，不用再送一次。超過一天還沒完成，請聯絡我們。" };
  } catch (e) {
    return { error: messageOf(codeOf(e))! };
  }
}
