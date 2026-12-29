// 應徵者同意了什麼、有效的連結。應徵者頁與 /closing/<id> 共用：負責人還沒同意 OpenSaid 的說明與條款時，也要登記得了撤回、作廢得了連結。
import { Form } from "../../../components/form.tsx";
import { ITEMS, WITH_CALL, type AnyItem, type Candidate, type Invite } from "../../../core/candidates.ts";
import { revoke, withdraw } from "../actions.ts";
import css from "../candidates.module.css";
import { Sure } from "../confirm.tsx";
import { ITEM, when } from "../words.ts";

type Given = Pick<Candidate, "id" | "status" | "consents">;
const WITHOUT = {
  transcript: "沒有同意時，不能記錄逐字稿，請改用手動方式面試。",
  ai_score: "沒有同意時，不能把資料送給 AI，追問和評分都由人來做。",
  keep: "沒有同意時，結案後不能為了以後的職缺留用資料。",
  call: "這一項和逐字稿都同意，才能用線上會議收音。現在請改用面對面或手動記錄，不影響應徵。"
} as const;
export const said = ({ granted, at, current }: Candidate["consents"][AnyItem]) =>
  granted === null ? "還沒回答" : `${!granted ? "不同意或已撤回" : current ? "同意" : "同意過舊的說明，現在不算數"}${at ? `（${when(at)}）` : ""}`;
/** 這一項現在能不能用。先看應徵者的狀態，再看同意。 */
export function effect({ status, consents }: Given, i: AnyItem) {
  const { granted, current } = consents[i];
  if (status !== "active" && i !== "keep") return "這位應徵者已結案或停用，這一項現在不會再用到。";
  if (granted && current) return null;
  return granted ? `公司更新了告知，需要重新同意。${status === "active" ? "請本人用最新的連結重新選擇。" : ""}${WITHOUT[i]}` : WITHOUT[i];
}

/** call：網站開放線上會議了沒有。還沒開放就不出現；以前回答過的仍然看得到，也撤回得了。 */
export const Consents = ({ c, call }: { c: Given; call: boolean }) => (
  <section className="card stack" aria-labelledby="given">
    <h2 id="given" className={css.tight}>應徵者同意了什麼</h2>
    <p>只有應徵者本人能同意。本人用別的方式（例如電話）告訴你要撤回時，請在這裡登記。</p>
    {(call || c.consents.call.at ? WITH_CALL : ITEMS).map((i) => (
      <fieldset key={i} className={css.item}>
        <legend>{ITEM[i]}</legend>
        <p>{said(c.consents[i])}</p>
        {effect(c, i) && <p>{effect(c, i)}</p>}
        {c.consents[i].granted && (
          <Form action={withdraw} className="stack">
            <input type="hidden" name="candidate" value={c.id} /><input type="hidden" name="item" value={i} />
            <Sure ask={`登記後，「${ITEM[i]}」馬上停止。之後只有應徵者本人用連結才能再同意。確定本人要撤回？`}>登記撤回</Sure>
          </Form>
        )}
      </fieldset>
    ))}
  </section>
);

/** 只給有效的；沒有就什麼都不畫。 */
export const LiveLinks = ({ live }: { live: Invite[] }) => live.length > 0 && (
  <ul className={`people ${css.last}`} aria-label="有效的連結">
    {live.map((i) => (
      <li key={i.id}>
        <div className="who"><strong>有效</strong><span>{when(i.created_at)} 起</span><span>到 {when(i.expires_at, false)}</span></div>
        <Form action={revoke} className="end">
          <input type="hidden" name="invite" value={i.id} />
          <Sure ask="作廢後，拿到這個連結的人馬上就打不開，也不能復原。確定作廢？">作廢</Sure>
        </Form>
      </li>
    ))}
  </ul>
);
