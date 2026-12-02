# @agentproto/sdk

One package to build on agentproto: tools, drivers, apps, agents, workflows,
harnesses, plugins and app UIs. Each concern has its own subpath, so an import
only loads what it names.

```sh
npm i @agentproto/sdk
```

> Status: not published yet (`"private": true`). It becomes the one library
> package agentproto publishes, next to `@agentproto/cli`, the harnesses
> (`@agentproto/harness-<slug>`) and the skill packs. The packages it is built
> from (`@agentproto/tool`, `@agentproto/driver`, ...) become internal and are
> bundled into it.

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
| `@agentproto/sdk/ai-sdk` | Vercel AI SDK users | agentproto tool to AI SDK `tool` |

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
copy of. Optional peers, needed only by the subpath that uses them:

- `react`, `@tanstack/react-query`: `/client/react`
- `@mastra/core`: `/mastra`
- `ai`: `/ai-sdk`

## How it is built

`tsup` bundles every `@agentproto/*` module into `dist/` with shared chunks (two
subpaths that both use the tool core share one copy of it, so `instanceof`
and module state stay consistent across them). Type declarations inline the
`@agentproto/*` types. `scripts/check-bundle-externals.mjs` fails the build if
`dist/` still imports an internal package.
