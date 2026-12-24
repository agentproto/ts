/**
 * The `tools.appCallDeclared` setting: whether `app_call` accepts an app that only declares who it is, without the call token of a
 * call the daemon started. Its own key list; the `tools` section schema in `tools-detach-schema.ts` only reuses the value schema.
 * Operator-only: see `OPERATOR_ONLY_KEYS` in `config-tools.ts`.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const appCallDeclaredSettingSchema = z.enum(["report", "on"])

export const APP_CALL_DECLARED_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "tools.appCallDeclared",
    schema: appCallDeclaredSettingSchema,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "app_call: callers that only declare their app",
    help: "Whether app_call refuses an app that names itself (callerAppId) without the call token of a call the daemon started. report (default): the call goes on, and one line per pair (declared app, target app) says it was only declared. on: such a call is refused; a call carrying a valid token is always accepted. Operator only.",
    default: "report",
  },
]
