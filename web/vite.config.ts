import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
    emptyOutDir: true,
    // Two pages: the workbench, and the app's screen-edge strip.
    rollupOptions: { input: { main: fileURLToPath(new URL("index.html", import.meta.url)), strip: fileURLToPath(new URL("strip.html", import.meta.url)) } },
  },
  // `npm run dev:web` serves the page with hot reload; the API comes from `npm run engine`. The proxy presents the
  // engine's own origin, which it requires of a signed-in page's changes (docs/stage-7-design.md §7.11); sign in
  // once with `npm run open`: a cookie doesn't depend on the port, so this page is signed in too.
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4321",
        changeOrigin: true,
        configure: (proxy) =>
          proxy.on("proxyReq", (req) => {
            if (req.getHeader("origin")) req.setHeader("origin", "http://127.0.0.1:4321");
          }),
      },
    },
  },
});
