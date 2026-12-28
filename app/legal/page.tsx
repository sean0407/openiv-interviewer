import type { Metadata } from "next";
import { legal } from "../../core/legal.ts";
import { Doc } from "./doc.tsx";

// 每次重新看：本機的假文字隨時會換
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "說明與條款" };

/** 不用登入就能重看現在這一版。 */
export default function Legal() {
  const now = legal();
  return (
    <main>
      <div>
        <h1>OpenSaid 的說明與條款</h1>
        <p><a href="/">回到首頁</a></p>
      </div>
      {now.state === "ready" ? <>
        <Doc id="privacy" title="隱私說明" version={now.user.version} text={now.user.privacy} />
        <Doc id="terms" title="服務條款" version={now.user.version} text={now.user.terms} />
        <Doc id="dpa" title="資料處理約定（由管理員代表公司同意）" version={now.company.version} text={now.company.dpa} />
      </> : <p className="note bad">說明與條款還沒準備好，請晚一點再來看。</p>}
    </main>
  );
}
