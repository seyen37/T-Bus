import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * T-Bus Vite 設定
 *   - port 3721：跟 mini-taiwan-pulse 同 port（同時只能跑一個）
 *   - /commuter-api proxy：轉發到 cloudflare-worker (127.0.0.1:8787)
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 3721,
    strictPort: false,
    proxy: {
      "/commuter-api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/commuter-api/, "/commuter-api"),
      },
    },
  },
  build: {
    target: "es2022",
    sourcemap: false,
  },
});
