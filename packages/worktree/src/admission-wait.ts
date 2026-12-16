import { renameSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"

/** Shared result file the guard shim appends its refusal record to. */
export const WORKTREE_ADMISSION_RESULT_ENV = "AGENTPROTO_WORKTREE_ADMISSION_RESULT"
/** Status journal the guard shim appends `{"state":"waiting"|"admitted","token":…}` lines to. */
export const WORKTREE_ADMISSION_STATUS_ENV = "AGENTPROTO_WORKTREE_ADMISSION_STATUS"
/** Prefix of the per-token gate file the guard shim waits for after admission. */
export const WORKTREE_ADMISSION_GATE_ENV = "AGENTPROTO_WORKTREE_ADMISSION_GATE"

export interface AdmissionWaitHooks {
  /** Called before a guarded command starts. Lets a caller re-take a slot it
   *  released during an earlier admission wait (e.g. a retry). */
  onBeforeRun?: () => void | Promise<void>
  /** Called when a guarded command starts waiting for admission. */
  onAdmissionWait?: () => void | Promise<void>
  /** Called when every waiting guard has been admitted, before they run the
   *  real binaries. */
  onAdmissionAdmitted?: () => void | Promise<void>
}

export interface AdmissionStatusWatcher {
  close(): void
}

interface StatusLine {
  state?: unknown
  token?: unknown
}

function safeToken(token: string): string {
  return token.replace(/[^A-Za-z0-9_.-]/g, "_")
}

/**
 * Poll the guard shim's admission status journal and translate its waiting /
 * admitted transitions into the caller's lease hooks. Each guard process uses
 * its own token and gate file, so a command running several heavy tools in a
 * row (or in parallel) releases the provisioning slot for every wait and only
 * starts each real binary once the slot has been re-taken.
 */
export function watchAdmissionStatus(args: {
  statusPath: string
  gatePath: string
  hooks: AdmissionWaitHooks
  pollMs?: number
}): AdmissionStatusWatcher {
  let offset = 0
  let carry = ""
  let closed = false
  let reading = false
  const waiting = new Set<string>()
  const pendingGates = new Set<string>()
  let chain: Promise<void> = Promise.resolve()
  let queuedReleases = 0
  let fallbackToken = 0

  // Write through a temp file + rename so the guard shim never observes an
  // empty or partial gate file (which it treats as "not open yet"). Sync so
  // the final waiting check and the gate writes cannot interleave with a
  // newly-observed waiting line.
  const writeGate = (token: string, content: "go" | "deny"): void => {
    const path = `${args.gatePath}.${safeToken(token)}`
    const tmp = `${path}.tmp`
    try {
      writeFileSync(tmp, content, { mode: 0o600 })
      renameSync(tmp, path)
    } catch {
      // A gate-write failure must never wedge the guarded command.
    }
  }

  const release = (): void => {
    queuedReleases += 1
    chain = chain.then(async () => {
      try {
        await args.hooks.onAdmissionWait?.()
      } catch {
        // A lease-hook failure must never wedge the guarded command.
      } finally {
        queuedReleases -= 1
      }
    })
  }

  const acquireAndOpenGates = (): void => {
    chain = chain.then(async () => {
      // A newer waiter/release is already queued behind this step (or arrived
      // before it ran): keep the slot released and every gate closed until
      // that release has run and a later acquire pass can open them.
      if (waiting.size > 0 || queuedReleases > 0) return
      if (pendingGates.size === 0) return
      let admitted = true
      try {
        await args.hooks.onAdmissionAdmitted?.()
      } catch {
        admitted = false
      }
      if (!admitted) {
        const gates = [...pendingGates]
        pendingGates.clear()
        for (const token of gates) writeGate(token, "deny")
        return
      }
      // A guard may have started waiting (or even completed its wait/admit
      // cycle) while we awaited the re-acquire: its release() is chained
      // after this step, so leaving pendingGates intact lets that release
      // drop the slot and the next queued acquire pass open every gate once
      // no release is pending.
      if (waiting.size > 0 || queuedReleases > 0) return
      const gates = [...pendingGates]
      pendingGates.clear()
      for (const token of gates) writeGate(token, "go")
    })
  }

  const handleLine = (line: string): void => {
    if (!line.trim()) return
    let parsed: StatusLine
    try {
      parsed = JSON.parse(line) as StatusLine
    } catch {
      return
    }
    const token =
      typeof parsed?.token === "string" && parsed.token.length > 0
        ? parsed.token
        : `default-${++fallbackToken}`
    if (parsed?.state === "waiting") {
      const wasEmpty = waiting.size === 0
      waiting.add(token)
      if (wasEmpty) release()
    } else if (parsed?.state === "admitted") {
      if (!waiting.delete(token) && waiting.size > 0) return
      pendingGates.add(token)
      if (waiting.size === 0) acquireAndOpenGates()
    } else if (parsed?.state === "done") {
      waiting.delete(token)
      if (waiting.size === 0 && pendingGates.size > 0) acquireAndOpenGates()
    }
  }

  // If a guard writes "admitted" for a token whose "waiting" line arrived in
  // the same chunk, handleLine needs the token to be known. The shim always
  // writes waiting first, so ordering above is enough; the fallback keeps a
  // bare admitted line from deadlocking an old shim/test.
  const handleLineSafe = (line: string): void => {
    try {
      const parsed = JSON.parse(line) as StatusLine
      if (parsed?.state === "admitted" && typeof parsed.token !== "string") {
        if (waiting.size === 0) {
          pendingGates.add("default")
          acquireAndOpenGates()
          return
        }
      }
    } catch {
      return
    }
    handleLine(line)
  }

  const tick = async (): Promise<void> => {
    if (closed || reading) return
    reading = true
    try {
      const raw = await readFile(args.statusPath, "utf8")
      if (raw.length <= offset) return
      const chunk = raw.slice(offset)
      offset = raw.length
      const lines = (carry + chunk).split("\n")
      carry = lines.pop() ?? ""
      for (const line of lines) handleLineSafe(line)
    } catch {
      // Missing/unreadable status file: nothing to translate yet.
    } finally {
      reading = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, args.pollMs ?? 25)
  timer.unref()

  return {
    close() {
      closed = true
      clearInterval(timer)
    },
  }
}
