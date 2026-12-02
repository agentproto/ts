/**
 * The SDK's subpaths: `exports` key (without "./") → source file. One list,
 * read by tsup.config.ts (JS) and scripts/build-dts.mjs (declarations);
 * package.json `exports` must name the same keys (checked by the test suite).
 */
export const ENTRIES = {
  tool: "src/tool.ts",
  driver: "src/driver.ts",
  app: "src/app.ts",
  agent: "src/agent.ts",
  workflow: "src/workflow.ts",
  adapter: "src/adapter.ts",
  plugin: "src/plugin.ts",
  client: "src/client.ts",
  "client/react": "src/client-react.ts",
  mastra: "src/mastra.ts",
  "ai-sdk": "src/ai-sdk.ts",
  "embed/browser": "src/embed/browser.ts",
  "embed/workflow": "src/embed/workflow.ts",
  "embed/pairing": "src/embed/pairing.ts",
}

/** A bare import of anything but @agentproto/*: stays an import (declared in package.json). */
export const isThirdParty = id =>
  !id.startsWith("@agentproto/") && !id.startsWith(".") && !id.startsWith("/") && !id.startsWith("\0")
