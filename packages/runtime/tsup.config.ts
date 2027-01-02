import { copyFile } from "node:fs/promises"
import { createTsupConfig } from "@agentproto/tooling/tsup/base"

// Standalone program run with `node <path>` by a local-file action: shipped as
// `.js`, a copy of its `.mjs` output (it imports Node built-ins only).
const COMPANION = "mcp/modern/drive-upload-companion"

// `tool-surface` loads the runtime lazily (HOME must be swapped first); keep
// that import external so its bundle does not inline a second copy of index.
const externalizeRuntimeIndex = {
  name: "externalize-runtime-index",
  setup(build: { onResolve: (o: { filter: RegExp }, cb: (a: { importer: string }) => unknown) => void }) {
    build.onResolve({ filter: /^\.{1,2}\/index\.js$/ }, args =>
      /tool-surface\.ts$/.test(args.importer) ? { path: "./index.mjs", external: true } : undefined,
    )
  },
}

export default createTsupConfig({
  esbuildPlugins: [externalizeRuntimeIndex],
  banner: `/**
 * @agentproto/runtime v0.1.0-alpha
 * Long-running gateway: MCP server + HTTP transport + HEARTBEAT autonomy + conversation persistence over a workspace dir.
 */`,
  onSuccess: () => copyFile(`dist/${COMPANION}.mjs`, `dist/${COMPANION}.js`),
  entry: {
    [COMPANION]: `src/${COMPANION}.ts`,
    index: "src/index.ts",
    "browser-screencast": "src/browser/screencast.ts",
    "catalog-models": "src/catalog-models.ts",
    "command-allowlist": "src/command-allowlist.ts",
    "command-guard-env": "src/command-guard/env.ts",
    conversations: "src/conversations/conversations.ts",
    heartbeat: "src/automation/heartbeat.ts",
    "workspace-fs": "src/workspace-fs.ts",
    "workspaces-config": "src/config/workspaces-config.ts",
    "agentproto-home": "src/agentproto-home.ts",
    "operator-credential": "src/operator-proof/client.ts",
    access: "src/access/index.ts",
    config: "src/config/config.ts",
    "config-schema": "src/config/config-schema.ts",
    "link-policy-config": "src/links/settings.ts",
    "maintain-repos": "src/git/maintain-repos.ts",
    bundles: "src/bundles.ts",
    "mcp-imports": "src/mcp/imports.ts",
    "mcp-import-resolve": "src/mcp/import-resolve.ts",
    "mcp-library": "src/mcp/library/index.ts",
    "mcp-oauth": "src/mcp/oauth.ts",
    "mcp-client-pool": "src/mcp/client-pool.ts",
    "mcp-credential-deps": "src/mcp/credential-deps.ts",
    "default-agent-model": "src/agent-defaults/default-model.ts",
    "skill-imports": "src/skill-imports.ts",
    "resume-strategies": "src/lifecycle/resume-strategies.ts",
    "session-presence": "src/sessions/presence.ts",
    "session-status": "src/sessions/status.ts",
    "providers-store": "src/accounts/providers-store.ts",
    "credential-discovery": "src/accounts/credential-discovery.ts",
    "release-check": "src/release-check.ts",
    "session-story": "src/sessions/story.ts",
    "user-presets": "src/user-presets.ts",
    "pr-provenance": "src/git/provenance.ts",
    "telegram-proxy": "src/messaging/telegram-proxy.ts",
    "tool-envelope": "src/tools/tool-envelope.ts",
    "app-ui-delivery": "src/apps/ui-delivery.ts",
    "app-ui-build": "src/apps/ui-build.ts",
    "app-ui-placeholder": "src/apps/ui-placeholder.ts",
    "app-catalog": "src/apps/catalog.ts",
    "daemon-tool-names": "src/tools/daemon-tool-names.generated.ts",
    "cloudflare-tunnel-engine": "src/tunnels/cloudflare-engine.ts",
    "first-party-catalog-gen": "src/first-party-catalog-gen.ts",
    "app-remote-install": "src/apps/remote-install.ts",
    "app-install-offline": "src/apps/install-offline.ts",
    "app-license": "src/apps/entitled/license-client.ts",
    "app-setup-input": "src/apps/setup/input.ts",
    "app-secrets": "src/apps/secret-resolution.ts",
    "app-data-plan": "src/apps/data-plan.ts",
    "app-data-location": "src/apps/data-location.ts",
    "app-data-markers": "src/apps/data-markers.ts",
    "app-mcp-server": "src/apps/mcp-server.ts",
    "tool-surface": "src/tools/tool-surface.ts",
    "tool-docs": "src/tool-docs/index.ts",
    "tool-call-dedupe": "src/http/tool-call-dedupe/store.ts",
  },
  format: ["esm"],
  splitting: false,
  // esbuild already tree-shakes. tsup's `treeshake` re-parses every output with
  // Rollup on top, all at once, and here many of the outputs bundle most of the
  // runtime: that pass took the JS build from under 0.2 GB to over 1 GB of heap.
  treeshake: false,
  dts: true,
  external: [
    "zod",
    "gray-matter",
    "@agentproto/agent",
    "@agentproto/sentinel",
    "@agentproto/clerk",
    "@agentproto/cloud-agent",
    "@agentproto/decision",
    "@agentproto/manifest",
    "@agentproto/mcp-server",
    "@agentproto/model-catalog",
    "@agentproto/model-catalog/llm",
    "@agentproto/run",
    "@agentproto/model-catalog/lists",
    "@agentproto/providers-store",
    // Optional, loaded with import() only when a route has a chat-sdk entry:
    // never bundled, so the Chat SDK stays out of the runtime's own dist.
    "@agentproto/reach-chat-sdk",
    "@modelcontextprotocol/sdk",
    "@modelcontextprotocol/sdk/server/mcp.js",
    "@modelcontextprotocol/sdk/server/streamableHttp.js",
    "node:fs",
    "node:fs/promises",
    "node:path",
    "node:http",
    "node:crypto",
    "node:events",
  ],
  // Private embedded package: bundled into the runtime, never installed.
  noExternal: ["@agentproto/pr-provenance-core"],
})
