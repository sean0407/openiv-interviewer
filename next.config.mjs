const dev = process.env.NODE_ENV === "development";
// ipc: 是桌面 App 的網頁叫外殼用的，一般瀏覽器用不到
const rules = (forms) => ["default-src 'self'", `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "connect-src 'self' ipc: http://ipc.localhost", "object-src 'none'", "base-uri 'none'", `form-action ${forms}`, "frame-ancestors 'none'"].join("; ");
// 付款頁要把表單送到綠界。只看模式，不能自己填網址；沒設定或打錯就不放行。建置時就決定，換模式要重新建置
const ecpay = new Map([["test", "https://payment-stage.ecpay.com.tw"], ["live", "https://payment.ecpay.com.tw"]]).get(process.env.ECPAY_MODE);
/** @type {import('next').NextConfig} */
export default {
  poweredByHeader: false,
  // page.dev.tsx、route.dev.ts 是頁面測試用的，只有開發時算頁面；正式版裡沒有這些網址
  pageExtensions: [...(dev ? ["dev.tsx", "dev.ts"] : []), "tsx", "ts"],
  devIndicators: false,
  serverExternalPackages: ["@electric-sql/pglite", "postgres"],
  headers: async () => [{
    source: "/(.*)",
    headers: [
      { key: "Content-Security-Policy", value: rules("'self'") },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
      { key: "Cross-Origin-Opener-Policy", value: "same-origin" }
    ]
  }, {
    // 應徵者的連結：網址本身就是憑證，不能讓別的網站、搜尋引擎或快取拿到。要排在後面才蓋得過上面的
    source: "/c/:path*",
    headers: [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Cache-Control", value: "no-store" }
    ]
  }, ...(ecpay ? [{
    // 只有 /pay 放行。這條規則是整頁載入時決定的，所以進 /pay 的連結要用一般的 <a>，不能用 <Link>
    source: "/pay",
    headers: [{ key: "Content-Security-Policy", value: rules(`'self' ${ecpay}`) }]
  }] : [])]
};
