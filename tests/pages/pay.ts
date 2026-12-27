// 付款頁，沒有收款設定時的樣子（npm run test:pages 不設定綠界）。有設定的整個流程在 node tests/pay-verify.ts。畫面的約定見 tests/pay-pages.ts。
import type { Pages } from "../../scripts/pages-kit.ts";
import { strict } from "../pages-strict.ts";
import { closed } from "../pay-pages.ts";

export default strict((t: Pages) => closed(t));
