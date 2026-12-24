import { defineConfig } from "vite"
import { viteSingleFile } from "vite-plugin-singlefile"

// One self-contained HTML document: the host serves it as `ui.path`, so no
// external asset can be fetched. `format: "iife"` keeps the bundle runnable by
// hosts that only execute classic scripts (jsdom, used by the DOM tests).
export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    target: "es2022",
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    chunkSizeWarningLimit: 100_000_000,
    modulePreload: false,
    minify: false,
    rollupOptions: { output: { format: "iife" } },
  },
})
