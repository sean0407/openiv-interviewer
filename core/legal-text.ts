// OpenSaid 給公司使用者看的說明與條款。只有資料，規則在 core/legal.ts，約定見 CONTRACT.md「使用者的說明與條款」。
// 這個 repo 是公開的：沒經律師看過的文字不能放進來。現在是占位，正式網站會說還沒準備好，誰都不能用。
// 放進核准的文字時四欄都要填；之後改一個字就換 version，大家會再同意一次。version 與 approved 都是 YYYY-MM-DD。段落之間空一行。
export const TEXTS = {
  user: { version: "【待填】", approved: "【待填】", privacy: "【待填：隱私說明】", terms: "【待填：服務條款】" },
  company: { version: "【待填】", approved: "【待填】", dpa: "【待填：資料處理約定】" }
};
