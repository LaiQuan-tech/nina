/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // client router 對動態頁的快取秒數（Next 14 預設 30 秒）。後台是營運工具：同事剛改、掃描站剛回報，
    // 換頁就要看到最新資料，所以設 0 一律重抓；loading 骨架仍會被 Link 預取、點下去立刻顯示。
    // 注意：瀏覽器「上一頁／下一頁」依 Next 設計仍會直接還原當時畫面，不受這個設定影響。
    staleTimes: { dynamic: 0 },
    // @hyzyla/pdfium 被 webpack 打包後，ESM 版取 createRequire 的寫法會壞（init 丟 TypeError: e is not a function），
    // PDF／.ai 縮圖因此從未產成功。改成不打包、執行時直接 require node_modules，pdfium.wasm 也會被檔案追蹤帶進函式。
    // pdf-lib（檔案預檢）也不打包：伺服器端以 Node require 載入 cjs 版，lib/preflight/pdfLibGuard.ts 對它的
    // DecodeStream 原型裝的解碼上限才保證打在同一份模組實例上（守門本身也透過 pdf-lib 公開 API 取原型並自我驗證）。
    serverComponentsExternalPackages: ["@hyzyla/pdfium", "pdf-lib"],
  },
  // 防點擊劫持：後台（含 MCP 授權同意頁 /admin/mcp/connect）一律不准被任何網站嵌進 iframe。
  // 同意頁按一下「允許」就會把後台操作權交給 AI，被透明 iframe 疊在別的網站上誘導點擊就完了。
  async headers() {
    const noFrame = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
    ];
    return [
      { source: "/admin", headers: noFrame },
      { source: "/admin/:path*", headers: noFrame },
      { source: "/oauth/:path*", headers: noFrame },
    ];
  },
};

export default nextConfig;
