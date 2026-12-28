// 使用者看得懂的錯誤。資料庫用同樣的代碼 raise，這裡轉成文字；其他錯誤一律不外露。
export const MESSAGES: Record<string, string> = {
  forbidden: "你沒有這個權限。",
  self_grant: "不能替自己加權限或把自己加進職缺，請另一位管理員或該職缺的負責人處理。",
  other_company: "這次沒有儲存：你目前不在這個畫面所屬的公司，可能切換過公司或權限已變更。請先複製你的內容，再重新整理。",
  signed_out: "登入已過期，這次沒有儲存。請先複製你的內容，再重新登入。",
  not_found: "找不到，或你沒有權限看。",
  changed: "這份資料剛被別人改過。請先複製你的內容，重新整理後再改。",
  bad_email: "Email 格式不正確。",
  bad_name: "請填姓名，也不要太長。",
  bad_title: "請填職缺名稱，最多 120 字。",
  bad_description: "職缺內容最多 20,000 字。",
  bad_status: "狀態不正確。",
  bad_member: "這位成員已停用，或沒有招募權限所以不能當負責人。請選擇其他成員。",
  member_exists: "這個 Email 已經是成員。",
  last_admin: "公司至少要留一位管理員。",
  last_lead: "職缺至少要留一位在職、可招募的負責人。",
  no_consent: "應徵者沒有同意這一項，或已經撤回。請先請應徵者用他的連結同意，或改用手動方式面試與評分。",
  no_interviews_left: "剩餘場數不夠，這場還不能開始。請公司管理員購買場次，或先結束沒在用的面試；也可以改用手動方式，不扣場數。",
  not_started: "這場面試還沒開始，不能評分。請先開始面試。",
  not_live: "這場面試不在進行中，或是手動方式，不能記錄逐字稿。請確認面試已開始、還沒結束。",
  already_started: "面試已經開始，不能再改進行方式，也不能再加入負責人。",
  interview_ended: "這場面試已經結束，不能再開始。要再面試一次，請安排新的一場。",
  interview_not_ended: "這場面試還沒結束，逐字稿還不完整，不能請 AI 評分。請先結束面試再試。",
  bad_mode: "請選擇面試方式：面對面、通話或手動。",
  bad_interview: "找不到這場面試，沒有扣場數。請重新整理後再試。",
  standard_final: "這份評分標準已經定案，不能再改。要調整請開一個新版本。",
  standard_not_draft: "新的評分標準要先存成草稿，填好能力項目後再定案。",
  bad_skill_count: "評分標準要有 4 到 6 項能力才能定案。請增加或刪減後再試一次。",
  bad_standard: "面試要用這個職缺已定案的評分標準。請先把標準定案，再安排面試。",
  bad_skill: "這項能力不在這場面試的評分標準裡。請重新整理後再評分。",
  bad_quote: "AI 引用的句子不是應徵者在這場面試說的，所以沒有存這個分數。請自己評分。",
  already_submitted: "這個分數已經交出，不能再改。",
  notice_published: "這一版告知內容已經發布，不能再改。要調整請新增一個版本。",
  notice_not_published: "還沒有發布告知頁，不能產生應徵者連結。請先請公司管理員發布告知頁。",
  old_notice: "這是舊版的告知頁，不能用來產生連結或新增同意。應徵者請改用公司最後一次給你的連結；公司人員請改用最新版的告知頁，如果最新版沒有聯絡 Email，請先請公司管理員發布新版。",
  bad_invite: "這個連結已過期或失效。請聯絡邀請你的公司，重新取得連結。",
  company_suspended: "這家公司目前停用中，不能新增同意。你還是可以撤回同意或提出要求。",
  too_many_requests: "你還有 20 筆要求等公司處理，暫時不能再送。請等公司回覆後再提出。",
  candidate_closed: "這位應徵者已結案或停用，不能再產生連結、新增同意、開始面試、記錄逐字稿、評分或決定。撤回同意與提出要求仍然可以。",
  interview_used: "這場面試的編號已經用過，不能再用。請重新安排一場面試。",
  bad_item: "同意項目不正確，沒有撤回。請重新整理後再試。",
  temp_not_revoked: "資料庫更新沒有完成：請改用資料庫擁有者的身分重新執行。",
  old_follow_ups_too_long: "資料庫更新沒有完成：有履歷的追問超過 30 筆，或單筆超過 500 字。請先整理後再重新執行。",
  bad_speaker: "請選擇說話者：應徵者、面試官或不確定。",
  manual_no_ai: "手動面試沒有逐字稿，不能用 AI 評分。請自己評分。",
  resume_too_long: "履歷最多 40,000 字，這次沒有儲存。請刪掉不需要的部分再存。",
  no_resume: "這位應徵者還沒有履歷。請先貼上履歷內容並儲存。",
  bad_notice: "請填告知內容（最多 40,000 字）與備份保留天數（0 到 3,650 天）。",
  empty_request: "請寫下你的要求，最多 4,000 字。",
  empty_result: "請寫下處理結果，最多 4,000 字，應徵者會看到。",
  follow_up_too_long: "追問最多 30 筆，每筆最多 500 字，這次沒有儲存。請刪減後再存。",
  refused: "內容有問題，沒有完成。請檢查後再試一次。",
  ask_too_long: "內容太長，沒有送給 AI。請刪減後再試，或手動填寫。",
  ai_limit: "本月的 AI 用量已經到公司設定的上限，下個月才能再用。你可以繼續手動填寫。",
  ai_failed: "AI 這次沒有完成。你可以先手動填寫，或稍後再試一次。",
  follow_ups_unfair: "AI 這次沒有提出能用的追問。其中問到應徵者個人事項的，面試不該問，已經拿掉。你原本寫的還在，可以再試一次，或自己寫追問。",
  ai_no_consent: "應徵者沒有同意使用 AI，或已經撤回，所以沒有送出。請手動填寫。",
  "40P01": "剛好有人同時在改，這次沒有儲存。請再試一次。",
  append_only: "這類紀錄存了就不能修改或刪除。",
  audit_is_append_only: "操作紀錄、同意、決定與場次紀錄只能新增，不能修改或刪除。",
  browser_only: "這件事不能在桌面 App 裡做，沒有完成。請用電腦的瀏覽器登入後再操作。",
  other_device: "另一台電腦正在收這場面試的聲音，所以這台不能開始。請先在那台停止收音，等 2 分鐘再試；已經說的句子會照樣保存。",
  taken_over: "另一台電腦接手過這場面試，所以這台沒有在收音。要繼續請再按「開始收音」；已經說的句子會照樣保存。",
  rebind: "這個 Email 已綁定另一個 Google 帳號，請聯絡系統管理者。",
  not_allowed: "這個帳號還沒有被任何公司加入。",
  state: "登入逾時，請再試一次。",
  google: "Google 登入沒有完成，請再試一次。",
  unavailable: "暫時無法使用，請稍後再試。",
  bad_company: "請填公司名稱，最多 80 字。",
  bad_tax_id: "統一編號不正確，請再確認 8 位數字。",
  bad_signup_email: "請填公司 Email，不要加「+」標籤。中文網域請改用英文寫法。",
  free_email: "請用公司 Email，不能用 Gmail、Yahoo 這類個人信箱。",
  signup_wait: "驗證碼寄得太頻繁，請一小時後再試。",
  signup_wait_day: "這個 Email 今天寄太多次驗證碼了，請明天再試。",
  signup_busy: "現在申請的人太多，請明天再試。",
  signup_expired: "驗證碼已失效，請重新寄一次。",
  signup_tries: "輸入錯誤太多次，這組驗證碼已失效，請重新寄一次。",
  bad_code: "驗證碼不正確，請看信裡的 6 位數字。",
  no_candidate_words: "沒有可以送給 AI 的應徵者回答。請先看逐字稿的說話者有沒有標對，或直接由人評分。",
  signup_same_step: "這次沒有完成，請再按一次。",
  tax_id_taken: "這個統編已經註冊。如果是你剛剛開通的，直接登入就可以；不是的話，請聯絡你們公司的管理員。",
  own_scores_first: "請先交出你自己的評分，才能看決定或做決定。",
  bad_decision: "還沒選決定，這次沒有儲存。請先選一個。",
  bad_reason: "請寫下理由：空白和標點不算，至少 5 個字，最多 4,000 字。這次沒有儲存。",
  too_many_compared: "一次最多比較 10 位應徵者。請取消勾選幾位再試。",
  close_first: "這位應徵者還沒結案，不能刪除。請先結案，再刪除資料。",
  bad_confirm: "輸入的姓名和這位應徵者不一樣，沒有刪除。請照畫面上的姓名再輸入一次。",
  candidate_disabled: "這位應徵者已停用，公司不能再下載留存檔。你還是可以下載給應徵者本人的副本，或刪除資料。",
  too_many_closed: "一次最多結案 200 位應徵者。請分幾次處理。",
  pay_off: "現在還沒開放購買，請稍後再來。",
  bad_plan: "請選擇要購買的方案：20 場或 60 場。",
  bad_carrier: "請選擇發票要存到哪裡。選手機條碼的話，要填「/」開頭、共 8 碼的條碼。",
  too_many_orders: "沒付款的訂單太多了，一家公司一小時最多 5 筆、一天最多 20 筆，請稍後再試。這次沒有扣款。",
  sales_off: "現在暫停購買，沒有建立訂單，也沒有扣款。購買紀錄和退款照常。",
  barcode_unknown: "查不到這個手機條碼，沒有建立訂單，也沒有扣款。請確認後再填一次，或改選綠界載具。",
  tax_id_unknown: "統一編號沒有通過檢查，沒有建立訂單，也沒有扣款。請確認後再試；如果這是公司登記的統一編號，請聯絡我們。",
  check_limit: "你們公司這一小時確認發票資料的次數太多，請稍後再試。這次沒有建立訂單，也沒有扣款。",
  pay_stopped: "付款暫時不能使用，請稍後再試。",
  bad_buyer_name: "請填發票抬頭（公司名稱），最多 60 字。公司名稱超過 60 字時，請自行填寫適合的簡稱。",
  buyer_email_too_long: "你的 Email 超過 80 字，開不出電子發票。請由 Email 比較短的公司管理員購買。",
  pay_mismatch: "付款資料和訂單對不起來，沒有處理。請聯絡我們確認。",
  refund_late: "付款已經超過 7 天，不能退款。",
  refund_used: "這筆買的場次已經用過，或正在面試中使用，所以不能退款。",
  refund_state: "這筆訂單現在不能退款：可能還沒付款、正在退款，或已經退過了。",
  refund_busy: "這筆退款剛剛才送出，可能還在處理。請等 5 分鐘，再到綠界確認結果後結案。",
  auth_state: "這筆訂單的授權單號現在不能補或更改：可能還沒付款、已經退完、和原本一樣，或是綠界自己給的。",
  auth_taken: "這個授權單號已經是另一筆訂單的，請到綠界後台再確認一次。",
  invoice_state: "這張發票現在的狀態不能這樣處理，請先確認訂單與發票的狀態。",
  invoice_busy: "這張發票剛剛才送出，可能還在處理。請等 5 分鐘再試。",
  refund_failed: "這次退款沒有成功，場次已經加回來。請稍後再試一次。",
  ai_stopped: "AI 目前暫停使用。你可以繼續手動填寫，其他功能照常。",
  signup_stopped: "目前暫停註冊新公司，請晚一點再來。已經有帳號的可以照常登入。",
  member_stopped: "這位成員由系統管理者停用，公司不能自己恢復。請聯絡我們。",
  ops_run: "這個動作沒有先留下紀錄、已經用過，或超過 10 分鐘，所以沒有做。請重新執行指令。",
  ops_same: "現在已經是這個狀態，沒有更動。",
  bad_range: "日期範圍不正確：開始不能比結束晚，一次最多查 92 天。",
  reason_private: "理由裡不能有 Email、電話、統編或 8 碼以上的號碼，請改寫：金額寫成「2,490 元」，日期寫成「2027-03-03」。"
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
  if (e?.code === "40P01") return "40P01"; // 兩個交易互相等待，資料庫取消了其中一個
  // 只記代碼：資料庫的錯誤內容可能帶到應徵者資料
  console.error("[db]", e?.code ?? (error as Error)?.name);
  // 瀏覽器也會載入這個檔，不能引用 core/alert.ts；它在伺服器載入時自己登記
  (globalThis as { ivTell?: (code: string) => unknown }).ivTell?.(/^(08|57P|53300|ECONN|ENOTFOUND|ETIMEDOUT|CONNECT)/.test(String(e?.code)) ? "db_down" : "db_error");
  return "unavailable";
}

export function messageOf(code: string | undefined) {
  if (!code) return null;
  return Object.hasOwn(MESSAGES, code) ? MESSAGES[code]! : MESSAGES.unavailable!;
}
