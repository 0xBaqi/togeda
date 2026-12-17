import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };
export default defineConfig({
  plugins: [react()],
  server: { headers: isolation, proxy: { "/api": "http://127.0.0.1:8080" } },
  preview: { headers: isolation },
  build: { target: "es2022", chunkSizeWarningLimit: 20000 },
});
