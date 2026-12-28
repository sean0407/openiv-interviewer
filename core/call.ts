// 線上面試轉成文字：應徵者看到的說明與開關。約定見 CONTRACT.md「線上會議」的「同意」。
/** 草稿，負責人核定前不開放。文字改了，version 要加 1，資料庫的 iv.call_wording() 也要一起改，之前的同意就不算數。 */
export const CALL_NOTICE = { version: 1, text: "線上面試時，會把電腦播放的聲音和面試官的麥克風轉成文字；不錄影，也不存聲音檔。" };
/** 每個要求都重新看，不在建置時寫死。只有剛好是 on 才算開放；沒開放就等於沒有人同意。 */
export const callOpen = () => process.env.OPENSAID_CALL === "on";
