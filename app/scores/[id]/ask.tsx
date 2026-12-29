"use client";
import { AskNote, useAsk } from "../../../components/ask.tsx";
import { messageOf } from "../../../core/errors.ts";

/** 結果由伺服器存好，useAsk 會重新整理這一頁，所以沒有東西要填。 */
export function AskAi({ id }: { id: string }) {
  const ask = useAsk("/scores/ask", { value: null, fill: () => {} });
  return (
    <>
      <p>AI 會照評分標準看逐字稿，每一項都附上應徵者的原話。每場只能評一次，評完不能重打。</p>
      <p>送出前，程式會先遮住姓名、電話、Email、地址這類資料，也會先拿掉認得出來的私事，例如年齡、婚育、健康。兩種都可能漏：羅馬拼音的姓名、說得含蓄的私事，可能照樣送出。按下後會直接送出，不會先讓你看過。</p>
      <div className="row"><button type="button" disabled={ask.busy || ask.result?.error === messageOf("ai_stopped")} onClick={() => void ask.go({ interview: id })}>請 AI 評分</button></div>
      <AskNote ask={ask} />
    </>
  );
}
