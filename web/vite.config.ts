import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  // The diagram worker loads each kind of diagram when it is first drawn, so it is a module of its own.
  worker: { format: "es" },
  build: {
    outDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
    emptyOutDir: true,
    // The API setup page needs its own isolated desktop preload.
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("index.html", import.meta.url)),
        strip: fileURLToPath(new URL("strip.html", import.meta.url)),
        setup: fileURLToPath(new URL("api-setup.html", import.meta.url)),
      },
    },
  },
  // `npm run dev:web` serves the page with hot reload at http://127.0.0.1:5173; the API comes from `npm run engine`.
  // Sign this page in with `npm run open -- --dev` (docs/stage-7-design.md §7.11). The proxy presents the engine's
  // own origin for this page only (the engine requires it of a signed-in page's changes); any other origin passes
  // through unchanged, so the engine refuses it.
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4321",
        changeOrigin: true,
        configure: (proxy) =>
          proxy.on("proxyReq", (req) => {
            if (req.getHeader("origin") === "http://127.0.0.1:5173") req.setHeader("origin", "http://127.0.0.1:4321");
          }),
      },
    },
  },
});
