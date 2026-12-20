import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react({ jsxImportSource: "@ui" })],
  resolve: {
    alias: { "@ui": fileURLToPath(new URL("./src/ui", import.meta.url)) },
  },
  server: {
    proxy: { "/api": { target: "http://127.0.0.1:8765", ws: true } },
  },
});
