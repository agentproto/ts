/**
 * Zod schema and documented config keys of `tools.detach` and
 * `tools.detachDefault` (docs/design/tool-call-detach.md, section 2.2).
 *
 * `tools.detach` is keyed by target id (`agentproto/<name>`, `<alias>/<tool>`,
 * `app:<id>/<tool>`, trailing `*` for a namespace). The object is passthrough:
 * `tools.modes` shares the `tools` section and must survive a round trip.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"
import { AFTER_MS_MAX, AFTER_MS_MIN } from "../tool-jobs/types.js"

export const detachSettingSchema = z
  .object({
    mode: z.enum(["auto", "never", "always"]),
    afterMs: z.number().int().min(AFTER_MS_MIN).max(AFTER_MS_MAX).optional(),
  })
  .strict()

export const toolsDetachSchema = z
  .object({
    detach: z.record(z.string().min(1), detachSettingSchema).optional(),
    detachDefault: detachSettingSchema.optional(),
    inheritDeny: z.enum(["report", "on"]).optional(),
  })
  .passthrough()

export const TOOLS_DETACH_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "tools.inheritDeny",
    schema: z.enum(["report", "on"]),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Tool refusals inherited from the launching session",
    help: "Whether a session started by another session is refused the tools its launchers are explicitly refused. report (default): nothing is blocked, one line per session and tool says what would have been refused. on: the refusal applies. Only the operator can change it.",
    default: "report",
  },
  {
    path: "tools.detachDefault",
    schema: detachSettingSchema,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Tool-call detach: host default",
    help: "Host-wide default for detaching a long tool call: { mode: auto|never|always, afterMs: 1000 to 45000 }. Lowest priority: a per-call argument, the session, tools.detach and the built-in long-work list all win. Default never: nothing detaches unless a more specific layer says so. A call with no caller session never detaches.",
    default: { mode: "never", afterMs: 15000 },
  },
  {
    path: "tools.detach.*",
    schema: detachSettingSchema,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Tool-call detach: per tool",
    help: "Detach setting of one tool, keyed by target id (agentproto/<name>, <alias>/<tool>, app:<id>/<tool>), a trailing * for a whole namespace; an exact id beats a prefix. { mode: auto|never|always, afterMs: 1000 to 45000 }. Cannot detach a tool that must stay synchronous (tool_job_*, approval_consume, permissions_respond, a tool with an outputSchema).",
    default: "",
  },
]
