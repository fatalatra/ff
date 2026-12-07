import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const corePort = process.env.FF_PORT || "45991";
const coreTarget = (process.env.FF_CORE_URL || `http://127.0.0.1:${corePort}`).replace(/\/$/u, "");
const webPort = Number.parseInt(process.env.FF_WEB_PORT || "45992", 10);
const wsTarget = coreTarget.replace(/^http:/u, "ws:").replace(/^https:/u, "wss:");

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // Keep React and its renderer together; app edits need not invalidate
        // this stable runtime cache. This is not a total-download reduction.
        manualChunks(id) {
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//u.test(id.replace(/\\/gu, "/"))) return "react-vendor";
        },
      },
    },
  },
  server: {
    port: webPort,
    strictPort: true,
    // Local-only development UI. No hosted IDE or tunnel domain is trusted.
    allowedHosts: ["localhost"],
    proxy: {
      "/api": {
        target: coreTarget,
        changeOrigin: true,
        headers: { origin: coreTarget },
      },
      "/ws": {
        target: wsTarget,
        ws: true,
        changeOrigin: true,
        rewriteWsOrigin: true,
      },
    },
  },
});
