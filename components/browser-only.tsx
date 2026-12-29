import type { Open } from "../core/session.ts";
import { Shell } from "./shell.tsx";

/** 桌面 App 裡不能做的管理頁：成員、告知頁、購買與退款、登入的電腦。動作自己也要用 core/act.ts 的 actInBrowser 擋。 */
export const BrowserOnly = ({ title, open }: { title: string; open?: Open }) => (
  <Shell open={open}><h1>{title}</h1><p className="card">請在瀏覽器操作。為了安全，這一頁在 OpenSaid App 裡不能用；請打開電腦的瀏覽器，登入同一個網站。</p></Shell>
);
