import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  resolve: {
    alias: {
      // Refractor's entity decoder must also work without a DOM in the syntax worker.
      "decode-named-character-reference": fileURLToPath(
        import.meta.resolve("decode-named-character-reference"),
      ),
    },
  },
  optimizeDeps: {
    include: ["refractor", "refractor/docker", "refractor/toml", "refractor/tsx"],
  },
  server: { host: "127.0.0.1", port: 42967, strictPort: true },
  build: { target: ["es2022", "safari16"] },
});
