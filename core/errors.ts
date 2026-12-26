// 使用者看得懂的錯誤。資料庫用同樣的代碼 raise，這裡轉成文字；其他錯誤一律不外露。
export const MESSAGES: Record<string, string> = {
  forbidden: "你沒有這個權限。",
  self_grant: "不能替自己加權限或把自己加進職缺，請另一位管理員或該職缺的負責人處理。",
  other_company: "這次沒有儲存：你目前不在這個畫面所屬的公司，可能切換過公司或權限已變更。請先複製你的內容，再重新整理。",
  signed_out: "登入已過期，這次沒有儲存。請先複製你的內容，再重新登入。",
  not_found: "找不到，或你沒有權限看。",
  changed: "這份資料剛被別人改過。請先複製你的內容，重新整理後再改。",
  bad_email: "Email 格式不正確。",
  bad_name: "請填姓名，最多 60 字。",
  bad_title: "請填職缺名稱，最多 120 字。",
  bad_description: "職缺內容最多 20,000 字。",
  bad_status: "狀態不正確。",
  bad_member: "這位成員已停用，或沒有招募權限，不能當負責人。",
  member_exists: "這個 Email 已經是成員。",
  last_admin: "公司至少要留一位管理員。",
  last_lead: "職缺至少要留一位在職、可招募的負責人。",
  rebind: "這個 Email 已綁定另一個 Google 帳號，請聯絡系統管理者。",
  not_allowed: "這個帳號還沒有被任何公司加入。",
  state: "登入逾時，請再試一次。",
  google: "Google 登入沒有完成，請再試一次。",
  unavailable: "暫時無法使用，請稍後再試。"
};

export class UserError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function codeOf(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown };
  if (error instanceof UserError) return error.code;
  if (typeof e?.message === "string" && Object.hasOwn(MESSAGES, e.message)) return e.message;
  if (e?.code === "42501") return "forbidden";
  // 只記代碼：資料庫的錯誤內容可能帶到應徵者資料
  console.error("[db]", e?.code ?? (error as Error)?.name);
  return "unavailable";
}

export function messageOf(code: string | undefined) {
  if (!code) return null;
  return Object.hasOwn(MESSAGES, code) ? MESSAGES[code]! : MESSAGES.unavailable!;
}
