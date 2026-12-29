import { Sandbox, SandboxNotFoundError } from "e2b"
import type { BackCheck, BoxDriver, BoxState, Probe, RecoveryReport, RecoveryStep } from "./types.js"

export interface E2bDriverConfig {
  /** In-box command; exit 0 = the service is healthy. */
  healthCommand: string
  /** In-box command; exit 0 = the history is present (sessions / conversation still there). */
  historyCommand: string
  /** In-box command run after a cold boot to bring everything back up (idempotent). */
  startupCommand?: string
  /** In-box command printing the newest write time of the history (epoch seconds, last line). Optional: with it the
   *  watchdog can say exactly which period a restored disk lost; without it, only that the disk may be older. */
  stampCommand?: string
  /** A file the activation/restore tooling touches inside the box; fresh (< holdMaxAgeMin) = hold. */
  boxHoldPath?: string
  holdMaxAgeMin?: number
  /** Deadline given to the box when it is resumed. */
  resumeTimeoutMs: number
  probeTimeoutMs?: number
  /** Attempts to pause a frozen box before giving up on this restart (default 3). */
  pauseAttempts?: number
  /** Wait between two pause attempts (default 20 s). */
  pauseRetryDelayMs?: number
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    p.then(v => (clearTimeout(t), resolve(v)), e => (clearTimeout(t), reject(e)))
  })

/** Single-quote for a POSIX shell (nothing inside is expanded). */
const posixQuote = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`

/** Last epoch-seconds number in a command's output, as ms. */
const parseStamp = (out: string): number | undefined => {
  const m = [...out.matchAll(/(?:^|\s|write=)(\d{9,12})\s*$/gm)].pop()
  return m ? Number(m[1]) * 1000 : undefined
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 160)

export function e2bDriver(cfg: E2bDriverConfig): BoxDriver {
  const probeMs = cfg.probeTimeoutMs ?? 20_000

  // Connecting sets the box's timeout, so it is done once and the handle is reused: a probe then never touches
  // the deadline. The handle is dropped when a command fails (frozen box, new envd after a reboot) and re-made once.
  const handles = new Map<string, Sandbox>()
  async function attach(id: string, endAt: Date): Promise<Sandbox> {
    const cached = handles.get(id)
    if (cached) return cached
    const remaining = Math.max(10_000, endAt.getTime() - Date.now()) // keep the deadline where it is
    const box = await withTimeout(Sandbox.connect(id, { timeoutMs: remaining }), probeMs, "connect")
    handles.set(id, box)
    return box
  }
  /** Run on the cached handle; on failure retry once on a fresh connection before calling the box unresponsive. */
  async function runWithRetry(id: string, endAt: Date, command: string, timeoutMs: number): Promise<{ ok: boolean; out: string }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let box: Sandbox
      try {
        box = await attach(id, endAt)
      } catch (e) {
        handles.delete(id)
        return { ok: false, out: `box did not answer: ${msg(e)}` }
      }
      const r = await runIn(box, command, timeoutMs)
      if (r.ok) return r
      handles.delete(id)
      if (attempt === 1) return r
    }
    return { ok: false, out: "unreachable" }
  }

  async function runIn(box: Sandbox, command: string, timeoutMs: number): Promise<{ ok: boolean; out: string }> {
    try {
      const r = await box.commands.run(command, { timeoutMs, requestTimeoutMs: timeoutMs + 5_000 })
      return { ok: true, out: r.stdout }
    } catch (e) {
      return { ok: false, out: msg(e) }
    }
  }

  return {
    async probe(id): Promise<Probe> {
      const at = Date.now()
      let info
      try {
        info = await withTimeout(Sandbox.getInfo(id), probeMs, "getInfo")
      } catch (e) {
        if (e instanceof SandboxNotFoundError) return { at, control: "ok", state: "missing" }
        return { at, control: "unreachable", detail: msg(e) } // no route to the provider: says nothing about the box
      }
      const state: BoxState = info.state === "paused" ? "paused" : "running"
      if (state === "paused") return { at, control: "ok", state, reason: "paused", detail: "paused at the provider" }
      const holdPath = cfg.boxHoldPath?.startsWith("-") ? `./${cfg.boxHoldPath}` : cfg.boxHoldPath
      const holdCmd = holdPath
        ? `; test -n "$(find ${posixQuote(holdPath)} -maxdepth 0 -mmin -${Math.floor(cfg.holdMaxAgeMin ?? 120)} 2>/dev/null)"; echo hold=$?`
        : ""
      const stampCmd = cfg.stampCommand ? `; echo write=$( ( ${cfg.stampCommand} ) 2>/dev/null | tail -n 1 )` : ""
      const r = await runWithRetry(id, info.endAt, `( ${cfg.healthCommand} ) >/dev/null 2>&1; echo health=$?${holdCmd}${stampCmd}`, 15_000)
      const health = r.ok && /health=0/.test(r.out)
      const lastWriteAt = health && cfg.stampCommand ? parseStamp(r.out.split("\n").filter(l => l.startsWith("write=")).join("\n")) : undefined
      return {
        at,
        control: "ok",
        state,
        health,
        boxHold: r.ok && /hold=0/.test(r.out),
        ...(lastWriteAt !== undefined ? { lastWriteAt } : {}),
        ...(health ? {} : r.ok ? { reason: "health-failing" as const, detail: "health command failing" } : { reason: "no-answer" as const, detail: r.out.replace(/^box did not answer: /, "") }),
      }
    },

    async recover(id, state): Promise<RecoveryReport> {
      handles.delete(id)
      const steps: RecoveryStep[] = []
      // Touched = the provider really paused or resumed the box (a refused pause, or a failed startup script alone, is not).
      const touched = (): boolean => steps.some(st => st.ok && (st.name === "pause" || st.name === "cold resume"))
      const fail = (): RecoveryReport => ({ ok: false, steps, touched: touched() })
      let pausedByUs = false
      if (state === "running") {
        // A frozen guest can refuse the first pause (provider 500). Retry a bounded number of times: a successful
        // pause is the only thing that makes the disk we resume the disk the box had when it froze.
        const attempts = Math.max(1, cfg.pauseAttempts ?? 3)
        for (let n = 1; n <= attempts && !pausedByUs; n++) {
          try {
            await withTimeout(Sandbox.pause(id), 90_000, "pause")
            pausedByUs = true
            steps.push({ name: "pause", ok: true })
          } catch (e) {
            steps.push({ name: "pause", ok: false, detail: msg(e) })
            // The provider may have paused the box by itself meanwhile: then resume it (the disk is then NOT ours to vouch for).
            const info = await withTimeout(Sandbox.getInfo(id), probeMs, "getInfo").catch(() => undefined)
            if (info?.state === "paused") break
            if (n === attempts) return fail()
            await new Promise(r => setTimeout(r, cfg.pauseRetryDelayMs ?? 20_000))
          }
        }
      }
      let box: Sandbox
      try {
        box = await withTimeout(Sandbox.connect(id, { timeoutMs: cfg.resumeTimeoutMs, onResume: "reboot" }), 180_000, "cold resume")
        handles.set(id, box)
        steps.push({ name: "cold resume", ok: true })
      } catch (e) {
        steps.push({ name: "cold resume", ok: false, detail: msg(e) })
        return fail()
      }
      if (cfg.startupCommand) {
        const r = await runIn(box, cfg.startupCommand, 120_000)
        steps.push({ name: "startup script", ok: r.ok, ...(r.ok ? {} : { detail: r.out }) })
        if (!r.ok) return fail()
      }
      return { ok: true, steps, pausedByUs, touched: true }
    },

    async verifyBack(id): Promise<BackCheck> {
      const deadline = Date.now() + 90_000
      let last: BackCheck = { health: false, history: false }
      while (Date.now() < deadline) {
        try {
          const info = await withTimeout(Sandbox.getInfo(id), probeMs, "getInfo")
          if (info.state === "running") {
            const h = await runWithRetry(id, info.endAt, cfg.healthCommand, 10_000)
            const hist = h.ok ? await runWithRetry(id, info.endAt, cfg.historyCommand, 15_000) : { ok: false, out: "" }
            const stamp = hist.ok && cfg.stampCommand ? await runWithRetry(id, info.endAt, cfg.stampCommand, 15_000) : undefined
            const lastWriteAt = stamp?.ok ? parseStamp(stamp.out) : undefined
            last = { health: h.ok, history: hist.ok, ...(lastWriteAt !== undefined ? { lastWriteAt } : {}), ...(hist.ok || !h.ok ? {} : { historyFailing: true }) }
            if (last.health && last.history) return last
          }
        } catch (e) {
          last = { health: false, history: false, detail: msg(e) }
        }
        await new Promise(r => setTimeout(r, 5_000))
      }
      return last
    },
  }
}
