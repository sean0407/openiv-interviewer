"use client";
import { useState, type ReactNode } from "react";
import { Form } from "../../../components/form.tsx";
import type { Choice, Choices as All, Item } from "../../../core/candidates.ts";
import { choose } from "./actions.ts";
import css from "./visit.module.css";

const ALL: { item: Item; label: string; about: ReactNode }[] = [
  {
    item: "transcript", label: "同意記錄逐字稿", about: <>
      <p>面試時把你和面試官說的話轉成文字，讓面試官之後可以回頭確認。</p>
      <p>不同意的話，面試照常進行，由面試官自己做筆記。</p>
    </>
  },
  {
    item: "ai_score", label: "同意 AI 輔助", about: <>
      <p>用外部的 AI 服務整理你的履歷和逐字稿，提出可以多問的地方和評分建議，只給面試官參考。送出前，程式會先遮住姓名、電話、Email、地址這類資料，但可能會有漏掉的。履歷裡的私事也可能沒有全部拿掉。</p>
      <p>不同意的話，全部由人來看，不會影響你參加面試和被評估的機會。</p>
    </>
  },
  {
    item: "keep", label: "同意結束後留用資料", about: <>
      <p>這次應徵結束後，公司可以留著你的資料，以後有適合的職缺再聯絡你。</p>
      <p>不同意的話，公司不會為了以後的職缺留用你的資料，這次應徵也不受影響。</p>
    </>
  }
];
const yes = (c: Choice) => c.granted && c.current;
const NOW = (c: Choice) => (c.id === null ? "還沒回答" : !c.granted ? "不同意" : c.current ? "同意" : "還沒重新選擇");

/** later：連結不能用之後要找誰。now 是這個畫面上寫的狀態，送出後才更新；別處改過而畫面沒寫到時，伺服器才認得出來。 */
export function Choices({ token, choices, later }: { token: string; choices: All; later: string }) {
  const [now, setNow] = useState(choices);
  const [picked, setPicked] = useState(() => Object.fromEntries(ALL.map(({ item }) => [item, yes(choices[item])])) as Record<Item, boolean>);
  const send = async (f: FormData) => {
    const seen = now, sent = picked, { data, ...said } = await choose(f);
    if (data) {
      setNow(data);
      // 狀態變過的項目，勾選跟著換成現在的，看過才會再送出；等待時又改過的不動
      setPicked((p) => Object.fromEntries(ALL.map(({ item }) => [item, data[item].id !== seen[item].id && p[item] === sent[item] ? yes(data[item]) : p[item]])) as Record<Item, boolean>);
    }
    return said.ok ? { ...said, ok: `${said.ok}${later}` } : said;
  };
  const waiting = ALL.some(({ item }) => now[item].id !== null) && ALL.some(({ item }) => picked[item] !== yes(now[item]));
  return (
    <Form action={send} className="stack">
      <input type="hidden" name="token" value={token} />
      {ALL.map(({ item, label, about }) => (
        <div key={item} className={css.choice}>
          <input type="hidden" name={`seen_${item}`} value={now[item].id ?? ""} />
          <label><input type="checkbox" name={item} checked={picked[item]} onChange={(e) => setPicked({ ...picked, [item]: e.target.checked })} autoComplete="off" aria-describedby={`about-${item}`} />{label}</label>
          <div id={`about-${item}`} className={css.about}>{about}{now[item].granted && !now[item].current && <p><strong>公司更新了說明，請重新選擇。</strong>你之前同意的是舊的說明，現在不算數。</p>}<p>目前的狀態：{NOW(now[item])}</p></div>
        </div>
      ))}
      <p>沒有勾選的項目，送出後會記成不同意。{waiting && "你改了選擇，還沒有送出。"}</p>
      <button className="main">送出我的選擇</button>
    </Form>
  );
}
