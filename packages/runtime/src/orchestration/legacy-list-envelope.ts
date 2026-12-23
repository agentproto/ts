import type { ToolTransformer, McpTextResult, PageParams } from "@agentproto/tool"

/**
 * Companion to `paginated()`: the stock transformer always wraps
 * the NON-paginated branch in `{ [itemKey]: rows }`, but the legacy
 * list tools have two other default shapes — a bare top-level array
 * (`workflow_list`, `policy_list`) and rows wrapped alongside a sibling
 * `counts` field (`activities_list`). Declared BEFORE `paginated()` in each
 * tool's transformer list (first declared = outermost), it reshapes ONLY the
 * non-paginated branch back to the exact legacy envelope; the paginated
 * `{ items, nextCursor?, total }` envelope branch passes through untouched.
 */
export function legacyListEnvelope<TItem extends object>(
  unwrap: (rows: TItem[]) => unknown,
  indent?: number,
): ToolTransformer<unknown, unknown, McpTextResult> {
  return {
    name: "legacyListEnvelope",
    wrapHandler: handler => async input => {
      const params = (input ?? {}) as PageParams
      const result = (await handler(input)) as McpTextResult
      if (params.limit !== undefined || params.cursor !== undefined) return result
      const { items } = JSON.parse(result.content[0]!.text) as { items: TItem[] }
      return { content: [{ type: "text", text: JSON.stringify(unwrap(items), null, indent) }] }
    },
  }
}
