/**
 * `requires.agentproto` for an app's sessions: one that is started, resumed, restarted or continued after the host went back to an
 * older release gets the refusal `app_run` gives. Nothing is changed or removed: the same session starts again once the host is updated.
 */

import { unusableHarnessMessage } from "../../harness-slug-hint.js"
import { APP_AGENT_META_KEY } from "../../sessions/env.js"
import { boundaryFromMeta } from "../boundary.js"
import { hostProblemOfApp } from "./lookup.js"

type Meta = Readonly<Record<string, string>> | undefined

/** Refusal code of a spawn or a continuation whose app needs a newer agentproto. */
export const APP_HOST_TOO_OLD = "app_host_too_old"

/** Why the app of a recorded session needs a newer agentproto than this one, or undefined. */
export function recordedAppHostProblem(meta: Meta): string | undefined {
  return hostProblemOfApp(boundaryFromMeta(meta)?.appId) ?? hostProblemOfApp(meta?.[APP_AGENT_META_KEY])
}

/** Why a recorded session cannot be started again on this harness and this release, or undefined. */
export function recordedSessionProblem(slug: string, meta: Meta): string | undefined {
  return unusableHarnessMessage(slug, meta) ?? recordedAppHostProblem(meta)
}
