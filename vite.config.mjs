import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(ROOT_DIR, "ui");

export default defineConfig({
  root: UI_DIR,
  base: "./",
  publicDir: false,
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../extension",
    emptyOutDir: false,
    assetsDir: "assets",
    sourcemap: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: path.join(UI_DIR, "popup.html"),
    },
  },
});
