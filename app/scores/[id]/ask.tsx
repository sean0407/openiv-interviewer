"use client";
import { AskNote, useAsk } from "../../../components/ask.tsx";
import { messageOf } from "../../../core/errors.ts";

/** 結果由伺服器存好，useAsk 會重新整理這一頁，所以沒有東西要填。 */
export function AskAi({ id }: { id: string }) {
  const ask = useAsk("/scores/ask", { value: null, fill: () => {} });
  return (
    <>
      <p>AI 會照評分標準看逐字稿，每一項都附上應徵者的原話。每場只能評一次，評完不能重打。</p>
      <p>送出前會遮住姓名、電話、Email、地址這類資料，談到年齡、婚育、健康這類私事的句子也不會送，但程式可能會漏。</p>
      <div className="row"><button type="button" disabled={ask.busy || ask.result?.error === messageOf("ai_stopped")} onClick={() => void ask.go({ interview: id })}>請 AI 評分</button></div>
      <AskNote ask={ask} />
    </>
  );
}
