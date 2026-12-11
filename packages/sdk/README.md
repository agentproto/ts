# @agentproto/sdk

One package to build on agentproto: tools, drivers, apps, agents, workflows,
harnesses, plugins and app UIs. Each concern has its own subpath, so an import
only loads what it names.

```sh
npm i @agentproto/sdk zod
```

```ts
import { defineTool } from "@agentproto/sdk/tool"
import { z } from "zod"

export default defineTool({
  id: "echo",
  description: "Returns its input verbatim.",
  inputSchema: z.object({ message: z.string() }),
  outputSchema: z.object({ echo: z.string() }),
  mutates: [],
  approval: "auto",
  execute: async ({ input }) => ({ echo: input.message }),
})
```

Every subpath is ESM with bundled types; import only the subpath you need. It is
the one library package agentproto publishes, next to `@agentproto/cli`, the
harnesses (`@agentproto/harness-<slug>`) and the skill packs: the packages it is
built from (`@agentproto/tool`, `@agentproto/driver`, ...) are internal and
bundled into it.

## Subpaths

### Stable

| Import | For | Main exports |
|---|---|---|
| `@agentproto/sdk/tool` | AIP-14 tools | `defineTool`, `ToolError` |
| `@agentproto/sdk/driver` | AIP-30 drivers | `defineDriver`, `implementTool`, `DriverHandle` |
| `@agentproto/sdk/app` | AIP-42 app bundles | `defineApp` |
| `@agentproto/sdk/agent` | AIP-42 AGENT.md agents | `defineAgent` |
| `@agentproto/sdk/workflow` | AIP-15 workflows | `defineWorkflow` |
| `@agentproto/sdk/adapter` | harnesses and provider packages | `defineHarness`, `AgentCliHandle`, `makeProviderFamily` |
| `@agentproto/sdk/plugin` | `agentproto/plugin/v1` packages (PLUGINS.md) | factory and runtime types (types only) |
| `@agentproto/sdk/client` | app UIs (`window.McpApp` bridge) | the bridge client |
| `@agentproto/sdk/client/react` | app UIs in React | TanStack Query hooks |
| `@agentproto/sdk/mastra` | Mastra users | agentproto tool to Mastra `createTool` |

### Experimental: embedding (`/embed/*`)

For first-party products that embed parts of agentproto (Bureau). These may
change in a minor release.

| Import | Main exports |
|---|---|
| `@agentproto/sdk/embed/browser` | `defineBrowser`, browser registry and capabilities, `ensureBrowserProcess`, browser-profile consent and session stores |
| `@agentproto/sdk/embed/workflow` | in-process AIP-15 workflow runs |
| `@agentproto/sdk/embed/pairing` | AIP-59 pairing host, device identity, tunnel frame types |

## Peer dependencies

The SDK never bundles a third-party library a user is likely to have their own
copy of.

- `zod` (v4, required): the schemas you pass to `defineTool` and friends are
  built with your own `zod`, so the SDK must run against the same copy.

Optional peers, needed only by the subpath that uses them:

- `react`, `@tanstack/react-query`: `/client/react`
- `@mastra/core`: `/mastra`

## How it is built

`tsup` bundles every `@agentproto/*` module into `dist/` with shared chunks (two
subpaths that both use the tool core share one copy of it, so `instanceof`
and module state stay consistent across them). Type declarations inline the
`@agentproto/*` types. `scripts/check-dist.mjs` (which wraps the repo-wide
`scripts/check-bundle-externals.mjs`) fails the build if `dist/` still imports
an internal package or an undeclared library.
