import type { ReactNode } from "react";
import { BrowserOnly } from "../../components/browser-only.tsx";
import { Form } from "../../components/form.tsx";
import { Shell } from "../../components/shell.tsx";
import { mine, others, type Device, type Theirs } from "../../core/devices.ts";
import { context } from "../../core/session.ts";
import { Sure } from "../candidates/confirm.tsx";
import { when } from "../candidates/words.ts";
import { signOutDevice } from "./actions.ts";
import css from "./devices.module.css";

const TITLE = "登入的電腦";
const SYSTEM = { mac: "Mac", windows: "Windows 電腦", unknown: "不知道是哪一種電腦" } as const;

function One({ device: d, who }: { device: Device; who?: Pick<Theirs, "name" | "email"> }) {
  const kind = d.system === "unknown" ? "電腦" : SYSTEM[d.system], since = when(d.created_at);
  return (
    <li className={css.one}>
      <div className={`who ${css.what}`}>
        <strong>{who ? who.name : SYSTEM[d.system]}</strong>
        {who && <><span>{who.email}</span><span>{SYSTEM[d.system]}</span></>}
        <span>登入時間：{since}</span>
        <span>最後使用時間：{when(d.seen_at)}</span>
      </div>
      <Form action={signOutDevice} label={`登出${who ? `${who.name}的` : ""}${kind}，${since}登入`}>
        <input type="hidden" name="device" value={d.id} />
        <Sure ask={`確定登出${who ? `${who.name}的` : "你的"}這台${kind}（${since}登入）？如果正在收音，會停止收音；那台電腦沒連上網路的話，要等連上之後才會停。還沒存到公司的字會留在那台電腦，同一個人重新登入才會送出，放滿 7 天就會刪掉。`}>登出這台</Sure>
      </Form>
    </li>
  );
}

function List({ id, title, children }: { id: string; title: string; children: ReactNode[] }) {
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children[0] ? <ul className={css.list}>{children}</ul> : <p>沒有登入中的電腦。</p>}
    </section>
  );
}

export default async function Devices() {
  const { run, here, inApp } = await context(true);
  if (inApp) return <BrowserOnly title={TITLE} open />;
  const [own, rest] = await run(async (q) => [await mine(q), here.is_admin ? await others(q) : null] as const);
  return (
    <Shell open>
      <h1>{TITLE}</h1>
      <p>這裡是登入 OpenSaid App 的電腦。電腦不見了或不再使用，就把那一台登出，之後要重新登入才能用。瀏覽器的登入不在這裡，最晚 12 小時到期。</p>
      <p>同一台電腦重新登入過，可能會有好幾筆。電腦不見了，請把那台的每一筆都登出。</p>
      <List id="mine" title="我的電腦">{own.map((d) => <One key={d.id} device={d} />)}</List>
      {rest && <List id="others" title="公司其他人的電腦">{rest.map((d) => <One key={d.id} device={d} who={d} />)}</List>}
    </Shell>
  );
}
