/**
 * `resources/read` on an imported server. It stays outside the confirmation
 * relay: a server that answers a read with a question is refused, explicitly.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { ReadResourceResultSchema, ResultSchema, type ReadResourceResult } from "@modelcontextprotocol/sdk/types.js"

export async function readResourceRefusingQuestions(client: Client, uri: string): Promise<ReadResourceResult> {
  const result = await client.request({ method: "resources/read", params: { uri } }, ResultSchema)
  if ((result as { resultType?: unknown }).resultType === "input_required") {
    throw new Error("resources/read was answered with input_required, which is not relayed; nothing was confirmed.")
  }
  return ReadResourceResultSchema.parse(result)
}
