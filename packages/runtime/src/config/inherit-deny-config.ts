/**
 * The `tools.inheritDeny` setting: whether the explicit tool refusals of the sessions that launched a session apply to it.
 * Its own key list (it is not a detach setting); the `tools` section schema in `tools-detach-schema.ts` only reuses the value schema.
 * Operator-only: see `OPERATOR_ONLY_KEYS` in `config-tools.ts`.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const inheritDenySettingSchema = z.enum(["report", "on"])

export const INHERIT_DENY_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "tools.inheritDeny",
    schema: inheritDenySettingSchema,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Tool refusals inherited from the launching session",
    help: "Whether a session started by another session is refused the tools its launchers are explicitly refused. report (default): nothing is blocked, one line per session and tool says what would have been refused. on: the refusal applies. Only the operator can change it.",
    default: "report",
  },
]
