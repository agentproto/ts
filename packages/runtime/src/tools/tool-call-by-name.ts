/**
 * `tool_call`: reach a tool that deferred loading left out of `tools/list`.
 *
 * Every hidden tool already answers `tools/call` under its own name, but many
 * clients refuse to send a name they were not given. `tool_call` is one name
 * they do have. It is not a tool with a handler: the request is REWRITTEN into
 * the call it stands for before anything looks at the tool name, so the deny
 * lists, the human gate, argument validation and detach see the real tool and
 * there is no second path around them.
 */

export const TOOL_CALL_NAME = "tool_call"

/** The `tools/list` entry. */
export const TOOL_CALL_LISTING = {
  name: TOOL_CALL_NAME,
  description:
    "Call a tool that is not in your tool list, by its name. Get the name and " +
    "its input schema from `tool_search` first. The result is the tool's own.",
  inputSchema: {
    type: "object" as const,
    properties: {
      name: { type: "string", description: "Tool name, as returned by `tool_search`." },
      arguments: {
        type: "object",
        description: "Arguments for that tool, matching its input schema.",
        additionalProperties: true,
      },
    },
    required: ["name"],
  },
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

type Params = Record<string, unknown>

/**
 * `tools/call` params with a `tool_call` replaced by the call it names. Any
 * other call comes back untouched. `error` says what is wrong with a
 * `tool_call` that names nothing callable; its params are then unchanged.
 */
export function unwrapToolCall<T extends Params>(params: T): { params: T; error?: string } {
  if (params.name !== TOOL_CALL_NAME) return { params }
  const input = isRecord(params.arguments) ? params.arguments : {}
  const { name } = input
  if (typeof name !== "string" || name === "" || name === TOOL_CALL_NAME) {
    return { params, error: "`name` must be a tool name returned by `tool_search`." }
  }
  let args: unknown = input.arguments ?? {}
  // Some models send a nested object as its JSON text.
  if (typeof args === "string") {
    try {
      args = args.trim() === "" ? {} : JSON.parse(args)
    } catch {
      return { params, error: "`arguments` is not valid JSON." }
    }
  }
  if (!isRecord(args)) return { params, error: "`arguments` must be an object." }
  return { params: { ...params, name, arguments: args } }
}
