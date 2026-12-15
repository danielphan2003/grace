import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [tailwindcss(), react({ compiler: true })],
  server: {
    port: 5180,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3880",
        ws: true,
      },
      "/rest": "http://127.0.0.1:3880",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
