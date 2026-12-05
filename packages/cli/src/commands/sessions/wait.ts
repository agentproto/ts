/**
 * `agentproto sessions wait`: the scriptable blocking wait on one or more
 * sessions, or on a completion policy. Moved verbatim out of
 * `../sessions.ts`, which re-exports the public names.
 */
import { parseArgs } from "node:util"
import type { SessionDescriptor } from "@agentproto/runtime"
import {
  discoverDaemon,
  printNoDaemonError,
  httpGetJson,
  type DaemonEndpoint,
  describeDaemonError,
} from "../_daemon-helpers.js"
import { waitForPolicy } from "../_policy-wait.js"
import { parseDuration, formatDuration } from "../../util/duration.js"

/**
 * `agentproto sessions wait <id-or-name>...` - scriptable blocking wait.
 *
 * With several session ids it fans out concurrently and returns when all of
 * them match (default) or the first one does (`--any`); a single id keeps
 * the original path byte-identical.
 *
 * Blocks until the session fires a lifecycle event (default: any) or, when
 * `--policy <policyId>` is set, until the named policy resolves
 * (done/blocked/awaiting-ack/cancelled). Then exits with a code the caller
 * can branch on:
 *   0  condition met (session event) / policy `done`
 *   1  reserved for hard/unexpected CLI failures (the top-level catch in
 *      cli.ts) — this command's own code paths never return 1
 *   2  timeout (no resolution within `--timeout`) OR a usage error (bad
 *      arguments) OR policy `blocked`/`cancelled`
 *   3  session/policy not found or daemon unreachable
 *   4  matched turn-end was a silent no-op (`empty: true` — zero assistant
 *      output, zero tool calls) or ended with `reason: "error"` (the
 *      adapter reported a failed turn) — commonly a bad auth/model config.
 *      Distinct from a real timeout/not-found: the daemon DID resolve the
 *      wait, but the turn it resolved on produced nothing a caller should
 *      treat as progress. Mirrors the workflow runner's `waitTurnEnd`
 *      precedent (sessions-registry-agent-host.ts) so a caller can't
 *      mistake a bare "turn-end: success" for one that actually did
 *      something.
 *   5  the session is IDLE right now: at least one turn has completed (or
 *      the session is terminal), no turn is in flight, not awaiting input,
 *      nothing queued to run, for an `--until turn-end` / `awaiting-input`
 *      / `any` wait. A freshly spawned session with `turnsCompleted` still
 *      0 is NOT idle here: its opening turn may start after this pre-flight
 *      read, and that turn is exactly what the caller is waiting for.
 *      Distinct from a timeout: this is a pre-flight read of the session's
 *      current descriptor, decided BEFORE ever blocking, because the
 *      daemon's own already-finished-turn check (`monitorSessionWait`)
 *      requires a `since` cursor a fresh CLI process never has; without
 *      this short-circuit an idle session burns the whole `--timeout` budget
 *      waiting for a turn-end that will never come (nothing new is running)
 *      and then reports a lying "timed out... still running?" message.
 *      Exit 5 tells the caller the truth instead: there's nothing to wait
 *      for.
 *
 * `--since <seq>` passes an EventRing cursor to the daemon. A spawn-then-wait
 * caller that has no cursor of its own can pass `--since 0` so a turn-end
 * that fired between the spawn response and this process starting is replayed
 * instead of being reported as idle. With a cursor present the daemon's own
 * already-finished-turn check is authoritative, so the idle pre-flight is
 * skipped.
 *
 * Timeout used to share exit code 1 with hard CLI failures, so a caller
 * couldn't tell "just needs a bigger --timeout" from "something broke" —
 * it now gets its own code (2) and a message pointing at `--timeout`.
 *
 * Default `--timeout`: an explicit lifecycle wait (`--until <event>`) gets
 * 900000ms/15m, since a real agent turn commonly runs 5-20 minutes; a bare
 * `sessions wait` (no `--until`) keeps the original 60000ms/60s default.
 * An explicit `--timeout` always wins over either default.
 *
 * The daemon-side single-call timeout is capped (~55s, under typical HTTP
 * client timeouts). When the user's `--timeout` exceeds that, the CLI
 * loops, calling the endpoint again with an advancing `since` cursor until
 * the total budget is exhausted or the condition matches.
 */
/**
 * Default `--timeout` (ms) for `sessions wait` when the caller doesn't pass
 * one explicitly. An explicit `--until <event>` is a real lifecycle wait —
 * a single agent turn commonly runs 5-20 minutes — so it defaults to 15
 * minutes; a bare `sessions wait` keeps the original 60s default.
 */
export function resolveWaitDefaultTimeout(hasExplicitUntil: boolean): number {
  return hasExplicitUntil ? 900_000 : 60_000
}

export async function runWait(args: readonly string[]): Promise<number> {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...args],
        allowPositionals: true,
        strict: true,
        options: {
          until: { type: "string" },
          policy: { type: "string" },
          since: { type: "string" },
          timeout: { type: "string" },
          any: { type: "boolean" },
          json: { type: "boolean" },
        },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`agentproto sessions wait: ${describeDaemonError(msg)}\n`)
      return null
    }
  })()
  if (parsed === null) return 2
  const { values, positionals } = parsed

  const target = positionals[0]
  if (!target && !values.policy) {
    process.stderr.write(
      "agentproto sessions wait: missing session id or policy id.\n" +
        "  Try: agentproto sessions wait <id-or-name>\n" +
        "       agentproto sessions wait <id-or-name> --until turn-end --timeout 30000\n" +
        "       agentproto sessions wait <id1> <id2> [--any]\n" +
        "       agentproto sessions wait --policy <policyId> --timeout 60000\n",
    )
    return 2
  }
  // --policy mode takes no session positionals; a single one is documented
  // as ignored, but more than that is a usage error rather than a silent
  // no-op.
  if (values.policy && positionals.length > 1) {
    process.stderr.write(
      `agentproto sessions wait: unexpected extra positionals: ${positionals
        .slice(1)
        .join(" ")}\n`,
    )
    return 2
  }

  // Validate --until early so a typo fails fast instead of after daemon work.
  const rawUntil = values.until
  const untilEvent =
    rawUntil === "turn-end" ||
    rawUntil === "awaiting-input" ||
    rawUntil === "exited" ||
    rawUntil === "any" ||
    rawUntil === undefined
      ? ((rawUntil ?? "any") as "turn-end" | "awaiting-input" | "exited" | "any")
      : null
  if (untilEvent === null) {
    process.stderr.write(
      `agentproto sessions wait: invalid --until "${rawUntil}". ` +
        `Expected one of: turn-end, awaiting-input, exited, any.\n`,
    )
    return 2
  }

  let since: number | undefined
  if (values.since !== undefined) {
    if (!/^\d+$/.test(values.since)) {
      process.stderr.write(
        `agentproto sessions wait: invalid --since "${values.since}". ` +
          `Expected a non-negative event sequence number (e.g. --since 0).\n`,
      )
      return 2
    }
    since = Number.parseInt(values.since, 10)
  }

  const defaultTimeout = resolveWaitDefaultTimeout(rawUntil !== undefined)
  const totalTimeout = (() => {
    const raw = values.timeout
    if (!raw) return defaultTimeout
    const parsed = parseDuration(raw, "--timeout")
    if (!parsed.ok) {
      process.stderr.write(`agentproto sessions wait: ${parsed.error}\n`)
      return NaN
    }
    return parsed.ms
  })()
  if (Number.isNaN(totalTimeout)) return 2

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions wait")
    return 3
  }
  const endpoint = report.found

  // --policy wins: wait on the policy resolution endpoint instead of the
  // session-event endpoint. The positional (if any) is ignored in that mode.
  if (values.policy) {
    return runWaitPolicy({
      endpoint,
      policyId: values.policy,
      totalTimeout,
      json: values.json === true,
    })
  }

  // Reachable only with `target` set — the guard above already rejected
  // `!target && !values.policy`, and `values.policy` is falsy on this path.
  if (!target) {
    process.stderr.write("agentproto sessions wait: missing session id.\n")
    return 2
  }

  const shared = {
    endpoint,
    untilEvent,
    totalTimeout,
    json: values.json === true,
    ...(since !== undefined ? { since } : {}),
  }
  if (positionals.length === 1) {
    return runWaitSession({ ...shared, idOrName: target })
  }
  return runWaitMany({
    ...shared,
    idOrNames: positionals,
    any: values.any === true,
  })
}

type WaitJsonWriter = (value: Record<string, unknown>) => void
type WaitTextWriter = (text: string) => void

const writeWaitJson: WaitJsonWriter = value => {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n")
}
const writeWaitText: WaitTextWriter = text => {
  process.stdout.write(text)
}

/**
 * Loop GET /sessions/:id/wait with an advancing `since` cursor until the
 * total timeout budget is exhausted or a matching event fires. Mirrors how
 * a client would chain multiple `session_monitor` calls.
 *
 * `deadline` lets a fan-out pass ONE precomputed group deadline down to
 * every sibling, so pre-flight latency is charged against the documented
 * single `--timeout` budget instead of being added on top per session.
 * `jsonWriter`/`textWriter` let a multi-id caller capture per-session
 * output and emit one aggregate document; the defaults write straight to
 * stdout, which is the single-id path.
 */
async function runWaitSession(opts: {
  endpoint: DaemonEndpoint
  idOrName: string
  untilEvent: "turn-end" | "awaiting-input" | "exited" | "any"
  totalTimeout: number
  json: boolean
  since?: number
  signal?: AbortSignal
  deadline?: number
  jsonWriter?: WaitJsonWriter
  textWriter?: WaitTextWriter
}): Promise<number> {
  const { endpoint, idOrName, untilEvent, totalTimeout, json, since, signal } = opts
  const jsonWriter = opts.jsonWriter ?? writeWaitJson
  const textWriter = opts.textWriter ?? writeWaitText

  // Pre-flight: read the session's current descriptor before blocking at
  // all. `monitorSessionWait`'s already-finished-turn check deliberately
  // requires a `since` cursor to fire (see its doc) — a fresh CLI process
  // never has one, so a session that is simply idle (turn already ended,
  // nothing new coming) falls through to the real long-poll, which then has
  // nothing to ever resolve on and burns the entire --timeout budget before
  // reporting a timeout that lies about why. `--until exited` is exempt:
  // the daemon's terminal-status check already fires without `since`, so
  // there's nothing to pre-empt here.
  if (signal?.aborted) return -1
  const getJson = <T,>(url: string): Promise<T> =>
    signal ? httpGetJson<T>(url, { signal }) : httpGetJson<T>(url)
  if (untilEvent !== "exited") {
    let desc: SessionDescriptor
    try {
      desc = await getJson<SessionDescriptor>(
        `${endpoint.url}/sessions/${encodeURIComponent(idOrName)}`,
      )
    } catch (err) {
      if (signal?.aborted) return -1
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 404/.test(msg)) {
        process.stderr.write(`agentproto sessions wait: no session "${idOrName}".\n`)
        return 3
      }
      process.stderr.write(`agentproto sessions wait: ${describeDaemonError(msg)}\n`)
      return 3
    }
    // Nothing this wait could ever resolve on by blocking: no turn in
    // flight, not awaiting input (that would be a real match, not idleness —
    // left to the loop below), nothing queued to run next, not still
    // spinning up.
    //
    // The `turnsCompleted` gate is load-bearing for a prompted spawn of a
    // turn-capable session: the spawn response can land, and this pre-flight
    // read can see the session, before its opening turn has started (busy
    // false, nothing queued, turnsCompleted 0). That snapshot is not "idle
    // with nothing to wait for": the first turn is exactly what the caller is
    // waiting on. Only kinds that can actually run turns get that grace;
    // terminal/external/command/browser sessions that will never emit a
    // turn-end must keep the honest exit 5 short-circuit.
    const terminalStatus =
      desc.status === "exited" || desc.status === "killed" || desc.status === "error"
    const kind = (desc as { kind?: string }).kind
    const turnCapable = kind === undefined ? true : kind === "agent-cli"
    const active =
      desc.busy === true ||
      desc.awaitingInput === true ||
      Boolean(desc.queuedPrompts) ||
      desc.status === "starting"
    // For turn-capable sessions, a snapshot with turnsCompleted==0 and nothing
    // in-flight may be waiting for the first turn (prompted spawn race). For
    // non-turn-capable sessions (terminal/external/...), they never produce
    // turn-end events, so if nothing is active they are idle for --until turn-end.
    const idle =
      !active &&
      (terminalStatus ||
        (turnCapable && (desc.turnsCompleted ?? 0) > 0) ||
        !turnCapable)
    // A caller-supplied cursor moves the "already finished?" decision to the
    // daemon (`monitorSessionWait`), which can distinguish a turn-end after
    // that cursor from stale history — but a terminal/exited session has
    // no turn to replay for `--until turn-end`, so keep that short-circuit
    // cursor-independent (and also avoid skipping terminal short-circuit when
    // --since is passed).
    if (idle && (since === undefined || terminalStatus)) {
      return emitWaitIdle(
        json,
        {
          sessionId: desc.id,
          idOrName,
          status: desc.status,
          busy: desc.busy === true,
          awaitingInput: desc.awaitingInput === true,
          turnsCompleted: desc.turnsCompleted,
          lastTurnReason: desc.lastTurnReason,
          lastTurnErrorMessage: desc.lastTurnErrorMessage,
          lastTurnEmpty: desc.lastTurnEmpty === true,
        },
        jsonWriter,
        textWriter,
      )
    }
  }

  const deadline = opts.deadline ?? Date.now() + totalTimeout
  // Per-call server cap is 55s; pick a slice that leaves headroom.
  const sliceMs = 50_000
  let cursor: number | undefined = since

  // Stated BEFORE blocking, not just on timeout: the incident this whole
  // module exists for was a wrong unit that looked exactly like a stuck
  // session — a caller who reads "waiting up to 3s (3000ms)" catches a
  // 1000x units slip immediately instead of after it's already blocked.
  // Suppressed under --json: a JSON caller gets the same numbers back as
  // fields (see emitWaitTimeout / the matched-result branch below) instead
  // of a stray prose line on stderr.
  if (!json) {
    process.stderr.write(
      `agentproto sessions wait: waiting up to ${formatDuration(totalTimeout)} ` +
        `(${totalTimeout}ms) for ${untilEvent} on ${idOrName}…\n`,
    )
  }

  for (;;) {
    if (signal?.aborted) return -1
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return emitWaitTimeout(json, { idOrName, timeoutMs: totalTimeout }, jsonWriter, textWriter)
    }
    const callTimeout = Math.min(sliceMs, remaining)
    const qs = new URLSearchParams({
      event: untilEvent,
      timeoutMs: String(callTimeout),
    })
    if (cursor !== undefined) qs.set("since", String(cursor))
    const url = `${endpoint.url}/sessions/${encodeURIComponent(idOrName)}/wait?${qs.toString()}`
    let result: Record<string, unknown>
    try {
      result = await getJson<Record<string, unknown>>(url)
    } catch (err) {
      if (signal?.aborted) return -1
      const msg = err instanceof Error ? err.message : String(err)
      if (/HTTP 404/.test(msg)) {
        process.stderr.write(
          `agentproto sessions wait: no session "${idOrName}".\n`,
        )
        return 3
      }
      if (/HTTP 501/.test(msg)) {
        process.stderr.write(
          `agentproto sessions wait: daemon does not expose the wait endpoint (${msg}).\n`,
        )
        return 3
      }
      process.stderr.write(`agentproto sessions wait: ${describeDaemonError(msg)}\n`)
      return 3
    }
    if (signal?.aborted) return -1
    if (result.timedOut === true) {
      // Advance the cursor from the server's response when available so the
      // next call doesn't replay the same window.
      if (typeof result.nextCursor === "number") cursor = result.nextCursor
      continue
    }
    // Matched.
    const sid = typeof result.sessionId === "string" ? result.sessionId : idOrName
    // Fail loud on a silent no-op turn instead of reporting a bare
    // "matched" — same precedent as sessions-registry-agent-host.ts's
    // `waitTurnEnd` (used by the workflow runner against the same bus
    // event). A caller branching only on exit-code-0-vs-nonzero must not
    // read this as success: the wait DID resolve, but the turn it resolved
    // on produced nothing.
    const empty = result.empty === true
    const erroredReason = result.reason === "error"
    if (json) {
      jsonWriter({
        ...result,
        timeoutMs: totalTimeout,
        timeout: formatDuration(totalTimeout),
      })
    } else {
      const ev = typeof result.event === "string" ? result.event : "event"
      const status = typeof result.status === "string" ? result.status : ""
      textWriter(
        `agentproto sessions wait: ${sid} → ${ev}` +
          (status ? ` (${status})` : "") +
          "\n",
      )
    }
    if (empty) {
      process.stderr.write(
        `agentproto sessions wait: session ${sid} produced an empty turn — no assistant ` +
          `output or tool call (commonly an auth failure or an invalid model id).\n`,
      )
      return 4
    }
    if (erroredReason) {
      const errText = typeof result.error === "string" ? result.error : undefined
      process.stderr.write(
        `agentproto sessions wait: session ${sid} ended its turn with reason 'error'` +
          (errText
            ? `: ${errText}\n`
            : ` — the adapter reported a failed turn (commonly an auth failure).\n`),
      )
      return 4
    }
    return 0
  }
}

/**
 * Wait on several sessions at once. Default: resolve when ALL of them
 * reached the target event; `--any`: settle only on a real MATCH (exit 0),
 * aborting the rest only once that match lands. A sibling's non-zero
 * outcome (timeout 2, not-found 3, empty/errored turn 4, idle 5) is
 * remembered, not treated as the win condition: it is surfaced only if
 * every sibling also fails or the shared budget runs out.
 *
 * One group deadline is computed here and passed to every sibling, so the
 * documented single `--timeout` budget is literal across the fan-out.
 *
 * Under `--json`, multi-id waits emit ONE document
 * (`{ results: [...], mode: "all"|"any" }`) with one entry per id instead
 * of concatenated per-session documents. The single-id path still writes
 * its own document byte-for-byte as before.
 */
async function runWaitMany(opts: {
  endpoint: DaemonEndpoint
  idOrNames: string[]
  untilEvent: "turn-end" | "awaiting-input" | "exited" | "any"
  totalTimeout: number
  json: boolean
  since?: number
  any: boolean
}): Promise<number> {
  const { endpoint, idOrNames, untilEvent, totalTimeout, json, since, any } = opts
  const deadline = Date.now() + totalTimeout
  const shared = {
    endpoint,
    untilEvent,
    totalTimeout,
    json,
    deadline,
    ...(since !== undefined ? { since } : {}),
  }
  const mode = any ? "any" : "all"

  if (!any) {
    const entries: Array<Record<string, unknown> | undefined> = new Array(idOrNames.length)
    const codes = await Promise.all(
      idOrNames.map((idOrName, i) =>
        runWaitSession({
          ...shared,
          idOrName,
          ...(json
            ? {
                jsonWriter: (value: Record<string, unknown>) => {
                  entries[i] = { idOrName, ...value }
                },
              }
            : {}),
        }),
      ),
    )
    if (json) {
      writeWaitJson({
        results: idOrNames.map(
          (idOrName, i) => entries[i] ?? { idOrName, exitCode: codes[i] },
        ),
        mode,
      })
    }
    const failure = codes.find(code => code !== 0)
    if (failure === undefined) return 0
    return failure === -1 ? 2 : failure
  }

  const controller = new AbortController()
  const codes: Array<number | undefined> = new Array(idOrNames.length)
  const entries: Array<Record<string, unknown> | undefined> = new Array(idOrNames.length)
  const texts: string[][] = idOrNames.map(() => [])

  return new Promise<number>(resolve => {
    let settled = false
    let remaining = idOrNames.length

    const firstFailure = (): number => {
      const failure = codes.find(code => code !== undefined && code !== 0 && code !== -1)
      return failure ?? 2
    }

    const finish = (code: number) => {
      if (settled) return
      settled = true
      const exitCode = code === -1 ? 2 : code
      if (json) {
        writeWaitJson({
          results: idOrNames.map(
            (idOrName, i) => entries[i] ?? { idOrName, aborted: true },
          ),
          mode,
        })
      } else if (exitCode === 0) {
        // Only the real match is surfaced; a sibling's remembered failure
        // stays silent because it did not decide the group.
        idOrNames.forEach((_, i) => {
          if (codes[i] === 0) process.stdout.write(texts[i]?.join("") ?? "")
        })
      } else {
        // Every sibling failed (or the shared budget ran out): surface
        // their buffered messages together with the failure code.
        idOrNames.forEach((_, i) => process.stdout.write(texts[i]?.join("") ?? ""))
      }
      resolve(exitCode)
    }

    idOrNames.forEach((idOrName, i) => {
      runWaitSession({
        ...shared,
        idOrName,
        signal: controller.signal,
        ...(json
          ? {
              jsonWriter: (value: Record<string, unknown>) => {
                entries[i] = { idOrName, ...value }
              },
            }
          : {}),
        textWriter: text => {
          texts[i]?.push(text)
        },
      }).then(
        code => {
          codes[i] = code
          if (code === 0) {
            // A real match settles the group; only now are siblings aborted.
            controller.abort()
            finish(0)
            return
          }
          if (json && entries[i] === undefined) entries[i] = { idOrName, exitCode: code }
          remaining -= 1
          if (remaining === 0) finish(firstFailure())
        },
        () => {
          codes[i] = 3
          if (json && entries[i] === undefined) entries[i] = { idOrName, exitCode: 3 }
          remaining -= 1
          if (remaining === 0) finish(firstFailure())
        },
      )
    })
  })
}

/**
 * Loop GET /policies/:id/wait until the total timeout budget is exhausted
 * or the policy resolves. Exit codes: 0 done, 2 blocked, 1 timeout, 3 not
 * found / unreachable. Thin wrapper — the loop itself lives in
 * `_policy-wait.ts` so `agentproto policy wait` shares the exact same
 * semantics against the exact same route.
 */
async function runWaitPolicy(opts: {
  endpoint: DaemonEndpoint
  policyId: string
  totalTimeout: number
  json: boolean
}): Promise<number> {
  return waitForPolicy({
    endpoint: opts.endpoint,
    policyId: opts.policyId,
    totalTimeoutMs: opts.totalTimeout,
    json: opts.json,
    verb: "agentproto sessions wait",
  })
}

/**
 * Reports exit code 5 (see `runWait`'s doc) — the session is idle right now
 * (no turn in flight, not awaiting input, nothing queued) so there is
 * nothing for this wait to ever resolve on. Distinct shape from
 * `emitWaitTimeout`: no `timedOut`, and the prose deliberately does NOT
 * suggest a longer `--timeout` — that suggestion is the exact lie this exit
 * code exists to avoid.
 */
function emitWaitIdle(
  json: boolean,
  ctx: {
    sessionId: string
    idOrName: string
    status: string
    busy: boolean
    awaitingInput: boolean
    turnsCompleted?: number
    lastTurnReason?: string
    lastTurnErrorMessage?: string
    lastTurnEmpty?: boolean
  },
  jsonWriter: WaitJsonWriter = writeWaitJson,
  textWriter: WaitTextWriter = writeWaitText,
): number {
  if (json) {
    jsonWriter({
      idle: true,
      sessionId: ctx.sessionId,
      status: ctx.status,
      busy: ctx.busy,
      awaitingInput: ctx.awaitingInput,
      ...(ctx.turnsCompleted !== undefined ? { turnsCompleted: ctx.turnsCompleted } : {}),
      ...(ctx.lastTurnReason !== undefined ? { reason: ctx.lastTurnReason } : {}),
      ...(ctx.lastTurnErrorMessage !== undefined ? { error: ctx.lastTurnErrorMessage } : {}),
      ...(ctx.lastTurnEmpty === true ? { empty: true } : {}),
    })
  } else {
    textWriter(
      `agentproto sessions wait: session "${ctx.idOrName}" is idle right now — no turn is ` +
        `in flight and nothing is queued to run (status: ${ctx.status}). There is nothing to ` +
        `wait for.\n`,
    )
  }
  return 5
}

function emitWaitTimeout(
  json: boolean,
  ctx: { idOrName: string; timeoutMs: number },
  jsonWriter: WaitJsonWriter = writeWaitJson,
  textWriter: WaitTextWriter = writeWaitText,
): number {
  if (json) {
    jsonWriter({
      timedOut: true,
      ...ctx,
      timeout: formatDuration(ctx.timeoutMs),
    })
  } else {
    textWriter(
      `agentproto sessions wait: session "${ctx.idOrName}" timed out after ` +
        `${formatDuration(ctx.timeoutMs)}. Pass a longer --timeout ` +
        `(e.g. --timeout 30s) if the task is still running.\n`,
    )
  }
  return 2
}
