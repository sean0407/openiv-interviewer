// 人員變動通知的那一塊：首頁、職缺頁、成員頁共用。約定見 CONTRACT.md「人員變動通知」。
import { when } from "../app/candidates/words.ts";
import { seeRoles } from "../app/actions.ts";
import { change, ROLE, type Group } from "../core/roles.ts";
import { Said, SaidForm } from "./said.tsx";
import css from "./role-notices.module.css";

/** 姓名是人填的：用 bdi 隔開，裡面的特殊字元不會把後面的 Email 倒過來顯示，認人要靠 Email。 */
const Name = ({ who }: { who: Group["actor"] }) => <><strong><bdi>{who.name}</bdi></strong>（<bdi>{who.email}</bdi>）</>;
function One({ g }: { g: Group }) {
  // 一則只有同一個人動的，之後別人可能又改過：寫「最後一次」，不寫「現在是」。最後看起來沒什麼、中間卻當過負責人或管理員的，一定要說
  const once = g.held && g.held !== g.last && g.count > 1 ? `，中間當過${ROLE[g.held]}` : "";
  return (
    <li>
      <p><Name who={g.actor} />{g.count > 1 ? `對 ` : "把 "}<Name who={g.person} />{g.count > 1 ? `做了 ${g.count} 次變動，最後一次${change(g.steps.at(-1)!)}${once}` : change(g.steps[0]!)}。</p>
      <p className={css.when}>{g.job ? <>職缺：<bdi>{g.job.title}</bdi></> : "公司"}・{when(g.steps.at(-1)!.at)}{g.alone && "・當時沒有別人可通知"}</p>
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
const SHOWN = 3, ONCE = 500; // 伺服器一次最多收 1,000 個編號；更多的分次看
/** 沒有任何通知就沒有這一塊。沒看過的在前面，太多就只攤開幾則，才不會把頁面推到好幾個畫面以外；動到負責人或管理員的一定攤開，後面再多小事也擠不掉；看過的收起來。 */
export function RoleNotices({ groups, id = "roles" }: { groups: Group[]; id?: string }) {
  if (!groups.length) return null;
  const fresh = groups.filter((g) => !g.seen), old = groups.filter((g) => g.seen);
  const big = fresh.filter((g) => g.held), now = [...big, ...fresh.filter((g) => !g.held)].slice(0, ONCE), open = now.slice(0, Math.max(SHOWN, big.length)), rest = now.slice(open.length), later = fresh.length - now.length;
  return (
    <section className={`card stack ${css.box}`} aria-labelledby={id}><Said>
      <h2 id={id}>人員變動{fresh.length > 0 && <span className="chip draft">{fresh.length} 則沒看過</span>}</h2>
      {fresh.length > 0 && <>
        <p>職缺成員或公司管理員有變動。不知道這件事的話，請向公司的人確認。</p>
        <ul>{open.map((g) => <One key={g.key} g={g} />)}</ul>
        {rest.length > 0 && <details><summary>還有 {rest.length} 則沒看過</summary><ul>{rest.map((g) => <One key={g.key} g={g} />)}</ul></details>}
        {later > 0 && <p>另外還有 {later} 則，這些看過之後會接著出現。</p>}
        <SaidForm action={seeRoles}><input type="hidden" name="ids" value={now.map((g) => g.ids.at(-1)).join(",")} /><button>知道了{(rest.length > 0 || later > 0) && `，${later > 0 ? "這 " : ""}${now.length} 則都看過了`}</button></SaidForm>
      </>}
      {old.length > 0 && <details><summary>看過的 {old.length} 則</summary><ul>{old.map((g) => <One key={g.key} g={g} />)}</ul></details>}
    </Said></section>
  );
}
