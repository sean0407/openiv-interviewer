// 人員變動通知的那一塊：首頁、職缺頁、成員頁共用。約定見 CONTRACT.md「人員變動通知」。
import { when } from "../app/candidates/words.ts";
import { seeRoles } from "../app/actions.ts";
import { change, ROLE, type Group } from "../core/roles.ts";
import { Said, SaidForm } from "./said.tsx";
import css from "./role-notices.module.css";

function One({ g }: { g: Group }) {
  // 最後看起來沒什麼、中間卻當過負責人或管理員的，一定要說
  const once = g.held && g.held !== g.last && g.count > 1 ? `，中間當過${ROLE[g.held]}` : "";
  return (
    <li>
      <p><strong>{g.actor.name}</strong>（{g.actor.email}）{g.count > 1 ? `對 ` : "把 "}<strong>{g.person.name}</strong>（{g.person.email}）{g.count > 1 ? `做了 ${g.count} 次變動，現在是「${ROLE[g.last]}」${once}` : change(g.steps[0]!)}。</p>
      <p className={css.when}>{g.job ? `職缺：${g.job.title}` : "公司"}・{when(g.steps.at(-1)!.at)}{g.alone && "・當時沒有別人可通知"}</p>
      {g.count > 1 && (
        <details>
          <summary>看每一步</summary>
          {g.count > g.steps.length && <p>只列出最近 {g.steps.length} 次。</p>}
          <ol>{g.steps.map((s) => <li key={s.id}>{when(s.at)}：{change(s)}</li>)}</ol>
        </details>
      )}
    </li>
  );
}
const SHOWN = 3;
/** 沒有任何通知就沒有這一塊。沒看過的在前面，太多就只攤開最新的幾則，才不會把頁面推到好幾個畫面以外；看過的收起來。 */
export function RoleNotices({ groups, id = "roles" }: { groups: Group[]; id?: string }) {
  if (!groups.length) return null;
  const fresh = groups.filter((g) => !g.seen), old = groups.filter((g) => g.seen);
  return (
    <section className={`card stack ${css.box}`} aria-labelledby={id}><Said>
      <h2 id={id}>人員變動{fresh.length > 0 && <span className="chip draft">{fresh.length} 則沒看過</span>}</h2>
      {fresh.length > 0 && <>
        <p>能看到應徵者和面試內容的人有變動。不知道這件事的話，請向公司的人確認。</p>
        <ul>{fresh.slice(0, SHOWN).map((g) => <One key={g.key} g={g} />)}</ul>
        {fresh.length > SHOWN && <details><summary>還有 {fresh.length - SHOWN} 則沒看過</summary><ul>{fresh.slice(SHOWN).map((g) => <One key={g.key} g={g} />)}</ul></details>}
        <SaidForm action={seeRoles}><input type="hidden" name="ids" value={fresh.map((g) => g.ids.at(-1)).join(",")} /><button>知道了{fresh.length > SHOWN && `，${fresh.length} 則都看過了`}</button></SaidForm>
      </>}
      {old.length > 0 && <details><summary>看過的 {old.length} 則</summary><ul>{old.map((g) => <One key={g.key} g={g} />)}</ul></details>}
    </Said></section>
  );
}
