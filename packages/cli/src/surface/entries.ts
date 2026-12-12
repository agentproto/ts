/**
 * Build entries of the public cli subpaths that re-export runtime entry
 * points and the decision primitive: dist name -> source. Read by
 * tsup.surface.config.ts; each key also needs a `./<key>` package.json export.
 */
export const SURFACE_ENTRIES = {
  "daemon-tool-names": "src/surface/daemon-tool-names.ts",
  "cloudflare-tunnel-engine": "src/surface/cloudflare-tunnel-engine.ts",
  "app-install-offline": "src/surface/app-install-offline.ts",
  "app-data-plan": "src/surface/app-data-plan.ts",
  decision: "src/surface/decision.ts",
} as const
