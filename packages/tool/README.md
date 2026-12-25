# @agentproto/tool

Reference implementation of
[**AIP-14 TOOL.md**](https://agentik.net/docs/aip-14) `defineTool` contract.

A vendor-neutral tool registration primitive: an author writes a single
`defineTool({...})` module + an optional sidecar `TOOL.md` manifest, and any
framework-specific adapter (`@agentproto/adapter-mastra`, `@agencies/tool-langchain`,
`@agencies/tool-a2a`, …) can wrap the resulting `ToolHandle` into its native
tool API.

```sh
npm i @agentproto/tool @agentproto/driver zod
```

`@agentproto/sdk` carries both in one package (`@agentproto/sdk/tool` and
`@agentproto/sdk/driver`).

```js
import { defineTool, ToolError } from "@agentproto/tool"
import { defineDriver, implementTool, runTool } from "@agentproto/driver"
import { z } from "zod"

// The contract: schemas and policy only. `defineTool` carries no body; passing
// an `execute` property throws.
const echo = defineTool({
  id: "echo",
  description: "Returns its input verbatim.",
  inputSchema: z.object({ message: z.string() }),
  outputSchema: z.object({ echo: z.string() }),
})

// The body lives on a driver (AIP-30) that implements the contract.
const driver = defineDriver({
  id: "echo-builtin",
  name: "Echo",
  description: "Runs the echo tool in-process.",
  kind: "builtin",
  implements: [{ tool: "echo", version: "1.0.0" }],
  implementations: [
    implementTool(echo, async ({ input }) => {
      if (input.message.length > 10_000) {
        throw new ToolError({
          code: "input_invalid",
          message: "message too long",
        })
      }
      return { echo: input.message }
    }),
  ],
})

const result = await runTool({
  tool: echo,
  candidates: [driver],
  input: { message: "hello" },
})
console.log(result) // { echo: "hello" }
```

A `ToolHandle` has no `execute` method. `runTool` (from `@agentproto/driver`)
does the dispatch: it picks a driver that implements the tool through the
AIP-30 resolver, validates `input` and `context` against `inputSchema` and
`contextSchema`, runs the driver's body under the tool's timeout, then
validates the body's return against `outputSchema`. A bad input or context
rejects with `ToolError({ code: "input_invalid" })`, a body result that does
not match `outputSchema` rejects with `ToolError({ code: "output_invalid" })`, and a tool no driver
implements rejects with a `ToolError` (`no_route`). Errors travel out-of-band:
success returns the value; failures throw a `ToolError` that adapters MUST wrap
into the standard `ToolResult<T>` envelope.

## Spec

See [AIP-14](https://agentik.net/docs/aip-14) for the canonical `defineTool`
contract and conformance rules. This package is the TypeScript reference
implementation.

## Adapter packages

- `@agentproto/adapter-mastra` — `toMastraTool(handle, ctx)` (planned)
- `@agencies/tool-langchain` — (planned)
- `@agencies/tool-a2a` — (planned)
