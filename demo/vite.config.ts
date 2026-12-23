import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here("."),
  base: "./",
  publicDir: false,
  resolve: { alias: { "node:crypto": here("./crypto.ts") } },
  optimizeDeps: { exclude: ["@electric-sql/pglite"] },
  server: { port: 3030, fs: { allow: [here("..")] } },
  build: {
    outDir: here("../dist-demo"),
    emptyOutDir: true,
    target: "es2022",
    cssTarget: ["chrome123", "firefox120", "safari17.5"],
    rolldownOptions: { input: [here("./index.html"), here("./phone.html")] },
  },
});
