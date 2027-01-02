import { defineConfig } from "vite"
import { viteSingleFile } from "vite-plugin-singlefile"

// Single-file output, same rationale as work-board/ui/vite.config.ts: one HTML document with everything inlined, a classic script (`iife`).
// No MCP-Apps bridge is injected: this page calls no tool — it trades the opener's proof for a session and answers that one request.
export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    target: "es2022",
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    chunkSizeWarningLimit: 100_000_000,
    modulePreload: false,
    minify: false,
    rollupOptions: {
      output: {
        format: "iife",
      },
    },
  },
})
