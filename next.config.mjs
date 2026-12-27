const dev = process.env.NODE_ENV === "development";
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
      // 頁面與 API 的由 proxy.ts 換成每次不同的那一份；這一份只剩程式與樣式檔會用到，最嚴就好
      { key: "Content-Security-Policy", value: "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" },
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
  }]
};
