import { existsSync, realpathSync } from "node:fs"

// Loaded through NODE_OPTIONS in the conformance environment. MastraCode's
// headless CLI has no output-budget flag, so cap the JSON request where its
// OpenRouter SDK hands it to fetch. Other processes and endpoints are untouched.
const openRouterChatUrl = "https://openrouter.ai/api/v1/chat/completions"
const outputTokenLimit = 4096

export function capOpenRouterOutput(fetch) {
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== openRouterChatUrl || init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
      return fetch(input, init)
    }
    const body = JSON.parse(init.body)
    // The implemented MastraCode scenarios exercise text turns. MCP mounting
    // and posture tool use are inapplicable to its print adapter. Sending its
    // unused tool declarations would otherwise consume the lane's input budget.
    delete body.tools
    delete body.tool_choice
    delete body.parallel_tool_calls
    body.max_tokens = Math.min(body.max_tokens ?? outputTokenLimit, outputTokenLimit)
    return fetch(input, { ...init, body: JSON.stringify(body) })
  }
}

const entrypoint = process.argv[1]
if (entrypoint && existsSync(entrypoint) && /[/\\]mastracode[/\\]dist[/\\]cli\.js$/.test(realpathSync(entrypoint))) {
  globalThis.fetch = capOpenRouterOutput(globalThis.fetch)
}
