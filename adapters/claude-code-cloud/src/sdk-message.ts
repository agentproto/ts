/**
 * Boundary parsing for vendor session events. A cloud session event payload
 * is untrusted JSON; it is validated here (zod) before it reaches the shared
 * SDK message mapper, instead of being cast to the SDK type.
 *
 * The envelope is checked (an object whose `type` is a string, with the
 * fields the mapper dereferences having the right shape); the inner content
 * blocks are tolerated as-is, because the mapper already ignores block types
 * it does not know.
 */
import { z } from "zod"
import type { sdkMessageToUpdates } from "@agentproto/adapter-claude-sdk"

export type SDKMessage = Parameters<typeof sdkMessageToUpdates>[0]

const messageBody = z.looseObject({
  content: z.union([z.string(), z.array(z.unknown())]),
})

const envelope = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("assistant"), message: messageBody }),
  z.looseObject({ type: z.literal("user"), message: messageBody }),
  z.looseObject({
    type: z.literal("result"),
    usage: z.looseObject({}),
    modelUsage: z.looseObject({}),
  }),
])

/** Narrow an unknown payload to an SDK message the mapper can read. */
const sdkMessageSchema = z.custom<SDKMessage>(
  (value) => envelope.safeParse(value).success,
)

/** Parse a payload; `null` when it does not have the SDK message shape. */
export function parseSdkMessage(payload: unknown): SDKMessage | null {
  const parsed = sdkMessageSchema.safeParse(payload)
  return parsed.success ? parsed.data : null
}
