import { existsSync, realpathSync } from "node:fs"

// Loaded through NODE_OPTIONS in the conformance environment. MastraCode's
// headless CLI has no output-budget flag, so cap the JSON request where its
// OpenRouter SDK hands it to fetch. Other processes and endpoints are untouched.
const openRouterChatUrl = "https://openrouter.ai/api/v1/chat/completions"
const outputTokenLimit = 4096

// OpenRouter also budgets the prompt. Shorten documentation without changing
// tool names, argument names, constraints, or the schemas held by MastraCode.
function shortenSchemaDescriptions(schema) {
  if (!schema || typeof schema !== "object") return
  if (typeof schema.description === "string") schema.description = schema.description.slice(0, 120)
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    for (const child of Object.values(schema[key] ?? {})) shortenSchemaDescriptions(child)
  }
  for (const key of ["items", "prefixItems", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "additionalProperties"]) {
    const child = schema[key]
    if (Array.isArray(child)) child.forEach(shortenSchemaDescriptions)
    else shortenSchemaDescriptions(child)
  }
}

export function capOpenRouterOutput(fetch) {
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== openRouterChatUrl || init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
      return fetch(input, init)
    }
    const body = JSON.parse(init.body)
    for (const tool of body.tools ?? []) {
      if (tool.type !== "function" || !tool.function) continue
      if (typeof tool.function.description === "string") {
        tool.function.description = tool.function.description.slice(0, 120)
      }
      shortenSchemaDescriptions(tool.function.parameters)
    }
    body.max_tokens = Math.min(body.max_tokens ?? outputTokenLimit, outputTokenLimit)
    return fetch(input, { ...init, body: JSON.stringify(body) })
  }
}

const entrypoint = process.argv[1]
if (entrypoint && existsSync(entrypoint) && /[/\\]mastracode[/\\]dist[/\\]cli\.js$/.test(realpathSync(entrypoint))) {
  globalThis.fetch = capOpenRouterOutput(globalThis.fetch)
}
