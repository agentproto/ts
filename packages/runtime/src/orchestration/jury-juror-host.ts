/**
 * The daemon's juror host: one {@link JurorPort} per jury run, each juror a
 * CHILD SESSION of the daemon. Since the conversation package, this is a thin
 * case of the seat host (`conversation-seat-host.ts`): a juror is a seat run
 * in `juror` mode, working in the subject's `root` (or one scratch directory
 * shared by the run), answering structured ballots. The session lifecycle, the
 * fixed launch values (read-only, no daemon tool, no skill, workspace RULES.md
 * NOT injected, lean context), the OpenRouter guard and the per-profile
 * ceiling all live in the seat host.
 *
 * A juror's session lives for the whole jury: the blind ballot is its first
 * turn, the reveal and every debate round are follow-up prompts in the SAME
 * session. A session that died (killed, crashed) is replaced by a fresh one
 * that is sent the full context again, which the core always supplies.
 */

import type { JurorCall, JurorPort, JurorReply, JurorSpec } from "@agentproto/jury"
import type { PresetSpawnFields } from "../sessions/host-shared.js"
import type { AuthProfile } from "@agentproto/auth"
import type { JuriesFile } from "../config/jury-config.js"
import {
  createSeatHost,
  type SeatHost,
  isClaudeSeat,
  KeyedSemaphore,
  seatOpenRouterViolation,
  type SeatHostDeps,
} from "../conversations/conversation-seat-host.js"

export { KeyedSemaphore }

/** True for a juror that runs a Claude model or the Claude Code adapter. */
export function isClaudeJuror(spec: Pick<JurorSpec, "harness" | "model" | "family">, fields: PresetSpawnFields): boolean {
  return isClaudeSeat(spec, fields)
}

/** Why a juror may not run, or `undefined`: a Claude juror whose launch would
 *  bill OpenRouter (model id, preset, auth profile or its billing endpoint). */
export function jurorOpenRouterViolation(
  spec: JurorSpec,
  fields: PresetSpawnFields,
  lookup?: (id: string) => Promise<AuthProfile | undefined>,
): Promise<string | undefined> {
  return seatOpenRouterViolation(spec, fields, lookup, "juror")
}

export interface JurorHostDeps extends Omit<SeatHostDeps, "getLimits"> {
  /** The daemon-wide seat host, so juries and conversations share one per-profile ceiling. Built from the deps when absent. */
  seatHost?: SeatHost
  /** The host's limits, read per call so a file edit applies without a restart. */
  getLimits: () => Promise<Pick<JuriesFile, "maxConcurrentPerProfile" | "profileLimits">>
}

export interface RunJurorPort extends JurorPort {
  /** Every session this run started, in start order. */
  sessionIds(): string[]
  /** Kill every live juror session of the run and remove the scratch dir. */
  close(): Promise<void>
  /** Profiles of the jurors that were launched. */
  readonly usedProfiles: ReadonlySet<string>
}

export interface JurorHost {
  forRun(opts: {
    runId: string
    /** Working directory of the sessions; a scratch dir is made when absent. */
    cwd?: string
    parentSessionId?: string
    /** Cancelled run: stops queued and running turns. */
    signal?: AbortSignal
  }): RunJurorPort
  /** Jurors currently holding a slot of `profile`. */
  inUse(profile: string): number
}

export function createJurorHost(deps: JurorHostDeps): JurorHost {
  const seats = deps.seatHost ?? createSeatHost(deps)
  return {
    inUse: (profile) => seats.inUse(profile),
    forRun(run) {
      const port = seats.forRun({ ...run, mode: "juror" })
      return {
        call(c: JurorCall): Promise<JurorReply> {
          return port.call({
            seatId: c.jurorId,
            spec: c.spec,
            prompt: c.prompt,
            context: c.context,
            freshSession: c.freshSession,
            ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
            ...(c.signal ? { signal: c.signal } : {}),
          })
        },
        sessionIds: () => port.sessionIds(),
        usedProfiles: port.usedProfiles,
        close: () => port.close(),
      }
    },
  }
}
