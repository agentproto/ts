# Workflow engines and projections

The default way to run an AIP-15 workflow is the TypeScript engine,
[`@agentproto/workflow-runtime`](https://github.com/agentproto/ts/blob/main/packages/workflow-runtime/README.md).
Two optional adapters project the same compiled `RuntimeWorkflow` onto another
runtime: Mastra and the Vercel AI SDK. This page says when to use which one.

All three consume the same value. You author a workflow with `defineWorkflow`
(TypeScript) or compile a `WORKFLOW.md` with `compileWorkflowManifest`, which
gives a `RuntimeWorkflow`; the default engine runs it directly, while an
adapter translates it for its host.

## Choose the default engine (`workflow-runtime`)

Use `workflow-runtime` unless you specifically need one of the two projections
below. It is the default for the daemon's `workflow_start` /
`workflow_run_file` path and for embedded apps: `packages/runtime/src/orchestration/workflow-runner.ts`
calls `runWorkflow` and nothing routes execution through an adapter.

It supports every step kind (`tool`, `agent`, `artifact`, `transform`, `map`,
`pipeline`, `parallel`, `branch`, `loop`, `approval`, `suspend`, `group`,
`subworkflow`), AIP-58 run workspaces and artifacts, the resume cache, per-item
failure tolerance and the aggregate cost ceiling. Pick it when you want the
full step algebra, no third-party runtime dependency, or the exact semantics
the daemon itself runs.

```ts
import { runWorkflow, type RuntimeWorkflow } from "@agentproto/workflow-runtime"

const result = await runWorkflow({ workflow, input, agents: mySessionHost })
```

## Choose the Mastra projection (`@agentproto/workflow-mastra`)

Use `toMastraWorkflow` when the workflow has to run inside a Mastra app, so it
appears in Mastra's own run/step introspection and can reuse Mastra's native
control-flow combinators.

The projection maps `tool`, `agent`, `transform`, `group`, `branch`,
`parallel`, `map`, `loop` and `subworkflow` onto Mastra primitives, and maps a
top-level `suspend` or `approval` onto native Mastra suspend/resume. It refuses
a `gate`, a `pipeline`, or a `suspend`/`approval` nested inside a composite,
each with the exported `WorkflowProjectionError`.

```ts
import { toMastraWorkflow } from "@agentproto/workflow-mastra"

const mastraWorkflow = toMastraWorkflow(compiled, { agents: mySessionHost })
```

See the [package README](https://github.com/agentproto/ts/blob/main/packages/workflow-mastra/README.md)
for the full kind table and the documented fidelity limits.

## Choose the AI SDK projection (`@agentproto/workflow-ai-sdk`)

Use `toAiSdkWorkflowTool` when the workflow should be offered to a model as a
single tool in an AI SDK tool-calling loop. AI SDK has no step-graph primitive,
so the whole compiled workflow runs through `workflow-runtime`'s own
`runWorkflow` behind one `dynamicTool` call. Every step kind the engine can run
(gate included) works this way.

It refuses `suspend`, `approval` and `pipeline`, each eagerly with the exported
`WorkflowProjectionError`: a single opaque tool call has no way back in for a
mid-run resume or approval decision.

```ts
import { toAiSdkWorkflowTool } from "@agentproto/workflow-ai-sdk"

const workflowTool = toAiSdkWorkflowTool(compiled, { agents: mySessionHost })
```

See the [package README](https://github.com/agentproto/ts/blob/main/packages/workflow-ai-sdk/README.md)
for the refusal list and usage.

## At a glance

| Goal | Use |
|---|---|
| Default, full step algebra, daemon path, embedded app | `workflow-runtime` |
| Run inside Mastra, native Mastra combinators and suspend/resume | `@agentproto/workflow-mastra` |
| Expose the workflow as one tool to an AI SDK model loop | `@agentproto/workflow-ai-sdk` |

Adding a projection never changes the default: the daemon and embedded paths
keep calling `runWorkflow` directly. The adapters are pure projections you opt
into at the call site.
