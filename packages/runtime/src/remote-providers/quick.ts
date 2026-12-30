/**
 * Quick Cloudflare Tunnel provider — zero-credential variant.
 *
 * Spawns `cloudflared tunnel --config <ours>` against an isolated
 * config file we write per-tunnel into the workspace, parses the
 * assigned `*.trycloudflare.com` URL out of cloudflared's stderr.
 * No CF account, no API token, no DNS records. Trade-off: URL is
 * ephemeral (different each run) and there's no Cloudflare Access
 * gating — auth happens at the upstream (gateway bearer token, or
 * whatever the tunneled service does for itself).
 *
 * ## Why we don't use `--url`
 *
 * `cloudflared --url http://...` synthesises an inline ingress block
 * but ALSO merges anything from `~/.cloudflared/config.yml`. If a user
 * has prior named-tunnel config there, hostname-specific rules can
 * shadow the inline rule and every request falls through to the
 * built-in `http_status:404` catch-all (the symptom: cloudflared logs
 * `ingressRule=2 originService=http_status:404` for every request,
 * origin never sees traffic). Writing our own config and passing it
 * via `--config` is hermetic — `~/.cloudflared/config.yml` is ignored
 * entirely, so the URL-forward rule always wins.
 *
 * Use this for: ad-hoc demos, "let me try this from another machine
 * for 10 minutes", iterating on the remote-MCP UX before committing
 * to a domain.
 *
 * For: persistent URLs / SSO gating, use the named-CF provider (TBD).
 *
 * ## When `start()` resolves
 *
 * cloudflared prints the URL before the name is published: tens of seconds
 * before, sometimes minutes, and sometimes it never is. `start()` waits briefly
 * for an HTTP response on the public URL (see `public-response.ts`). Without
 * one it returns `unanswered` and keeps checking: `onHealth` then says `active`
 * when the URL answers, or `error`, with cloudflared stopped, when it gives up.
 *
 * ## cloudflared discovery
 *
 * Detected on PATH at start time. Missing → throw with a pointer to
 * the install instructions. We deliberately don't bundle binaries —
 * keeps the OSS package free of platform-specific blobs and defers the
 * "which version" maintenance tax.
 */

import type { ChildProcess } from "node:child_process"
import { promisify } from "node:util"
import { execFile } from "node:child_process"
import { mkdir, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

import { authoritativeFirst } from "./authoritative-dns.js"
import { spawnCloudflaredUntil } from "./cloudflared-spawn.js"
import { defaultPublicDns, type PublicDns } from "./dns-resolver.js"
import { waitForPublicResponse } from "./public-response.js"
import type {
  ProviderStartOptions,
  ProviderStartResult,
  RemoteProvider,
  TunnelProviderHandle,
} from "./types.js"
import { TunnelStartAbortedError } from "./types.js"

const execFileAsync = promisify(execFile)

const URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i

const STARTUP_TIMEOUT_MS = 30_000
/** How long `start()` waits for an answer: under a 60 s client timeout. */
const PROBE_TIMEOUT_MS = 40_000
/** How long the background check goes on before giving up. */
const GIVE_UP_MS = 10 * 60_000
const PROBE_DELAY_MS = 500

/** Adapter-kit slug for the quick provider (catalog key). */
export const CLOUDFLARE_QUICK_SLUG = "cloudflare-quick"

/** Quick tunnels need no credentials and offer no stability guarantees. */
export const QUICK_CAPABILITIES = {
  stableUrl: false,
  autostart: false,
  customDomain: false,
  requiresAuth: false,
  hasApi: false,
} as const

export interface QuickTunnelDeps {
  /** Public DNS + HTTPS used to check the announced URL (tests). */
  publicDns?: PublicDns
  /** How long `start()` waits for a public response. Default 40 s. */
  probeTimeoutMs?: number
  /** First delay between probes. Default 500 ms. */
  probeDelayMs?: number
  /** How long the check goes on after `start()` returned. Default 10 min. */
  giveUpMs?: number
}

export function quickTunnelProvider(deps: QuickTunnelDeps = {}): RemoteProvider & TunnelProviderHandle {
  let child: ChildProcess | null = null
  let configPath: string | null = null
  let logFilePath: string | null = null
  let stopLogTail: (() => void) | null = null
  // Set by `stop()` while `start()` is still awaiting `spawnCloudflaredUntil`.
  // When the spawn resolves, a stopped start kills its own child instead of
  // leaking it.
  let stopped = false

  /** Kill the child and remove its per-run files. Safe to call twice. */
  async function teardown(): Promise<void> {
    const proc = child
    const cfg = configPath
    const log = logFilePath
    const stopTail = stopLogTail
    child = null
    configPath = null
    logFilePath = null
    stopLogTail = null
    // Stop the background log-forwarder before killing cloudflared.
    stopTail?.()
    // Best-effort cleanup of the sentinel config + log file — losing them
    // means stale `.agentproto/cloudflared-<id>.{yml,log}` files, no
    // functional impact. We do this even if the proc never started.
    if (cfg) {
      try {
        await rm(cfg, { force: true })
      } catch {
        /* noop */
      }
    }
    if (log) {
      try {
        await rm(log, { force: true })
      } catch {
        /* noop */
      }
    }
    // A child killed by a signal keeps `exitCode` null and will not emit
    // `exit` again, so waiting for it would never end.
    if (!proc || proc.exitCode !== null || (proc.signalCode ?? null) !== null) return
    proc.kill("SIGTERM")
    // Hard-kill backstop after 3s if cloudflared ignores SIGTERM.
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL")
      } catch {
        /* noop */
      }
    }, 3_000)
    timer.unref()
    await new Promise<void>(resolve => {
      if (proc.exitCode !== null) {
        clearTimeout(timer)
        resolve()
        return
      }
      proc.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  return {
    id: "quick",
    // ── adapter-kit handle surface ──────────────────────────────────
    slug: CLOUDFLARE_QUICK_SLUG,
    name: "Cloudflare Quick Tunnel",
    // In-process provider — no npm package version to report.
    version: "builtin",
    description:
      "Zero-credential Cloudflare tunnel. Ephemeral *.trycloudflare.com URL, fresh each run.",
    requiresSetup: false,
    capabilities: { ...QUICK_CAPABILITIES },
    async check(): Promise<boolean> {
      return cloudflaredOnPath()
    },
    async start(opts: ProviderStartOptions): Promise<ProviderStartResult> {
      stopped = false
      await assertCloudflaredOnPath()
      const targetUrl = `http://${opts.target.host}:${opts.target.port}`

      // Per-tunnel sentinel config — the only reason it exists is to
      // override `~/.cloudflared/config.yml` so its ingress rules can't
      // shadow our inline `--url` rule. We deliberately do NOT include
      // an `ingress:` block here: quick-tunnel mode treats `--url` as
      // the routing source of truth, and a stray top-level `ingress:`
      // would fight it. Random suffix avoids collisions when dev
      // restarts overlap.
      const id = randomBytes(4).toString("hex")
      const dir = join(opts.workspace, ".agentproto")
      await mkdir(dir, { recursive: true })
      configPath = join(dir, `cloudflared-${id}.yml`)
      const configBody = [
        `# generated by agentproto-runtime — sentinel only`,
        `# overrides ~/.cloudflared/config.yml so its ingress rules`,
        `# don't shadow the inline --url rule. Safe to delete when the`,
        `# tunnel is down.`,
        `no-autoupdate: true`,
        // Not `debug`: at debug level cloudflared logs every proxied
        // request's headers — the gateway bearer (`Authorization`) and
        // `?token=` query included — into the workspace log file.
        `loglevel: info`,
        ``,
      ].join("\n")
      await writeFile(configPath, configBody, { encoding: "utf8", mode: 0o600 })

      // cloudflared's stdout+stderr are redirected to this file rather than
      // a pipe — see cloudflared-spawn.ts for why (stdio back-pressure
      // wedges the tunnel when spawned under a busy host event loop).
      const logPath = join(dir, `cloudflared-${id}.log`)
      logFilePath = logPath

      const { proc, match, stopTail } = await spawnCloudflaredUntil(
        ["tunnel", "--config", configPath, "--url", targetUrl],
        {
          logPath,
          readyRegex: URL_REGEX,
          timeoutMs: STARTUP_TIMEOUT_MS,
          timeoutMessage: `cloudflared did not emit a public URL within ${STARTUP_TIMEOUT_MS / 1000}s`,
          onLog: opts.onLog,
        },
      )
      if (stopped) {
        // `stop()` ran while the spawn was still pending — kill the child
        // here or it leaks. Same SIGTERM → 3 s → SIGKILL escalation as
        // `stop()` below.
        stopTail()
        await rm(configPath, { force: true }).catch(() => {})
        await rm(logPath, { force: true }).catch(() => {})
        proc.kill("SIGTERM")
        const killed = setTimeout(() => {
          try {
            proc.kill("SIGKILL")
          } catch {
            /* noop */
          }
        }, 3_000)
        killed.unref()
        proc.once("exit", () => clearTimeout(killed))
        throw new TunnelStartAbortedError()
      }
      child = proc
      stopLogTail = stopTail

      proc.once("exit", (code, signal) => {
        opts.onLog?.(
          `[cloudflared] exited (code=${code ?? "?"} signal=${signal ?? "-"})`,
        )
      })

      const exited = () => proc.exitCode !== null || (proc.signalCode ?? null) !== null
      const probe = (timeoutMs: number) =>
        waitForPublicResponse(match, {
          publicDns: deps.publicDns ?? authoritativeFirst(defaultPublicDns()),
          timeoutMs,
          initialDelayMs: deps.probeDelayMs ?? PROBE_DELAY_MS,
          isAborted: () => stopped || exited(),
        })

      const answered = await probe(deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS)
      // `stop()` during the probe already killed the child and cleaned up.
      if (stopped) throw new TunnelStartAbortedError()
      if (exited()) {
        await teardown()
        throw new Error(`quick tunnel ${match} never answered publicly: cloudflared exited`)
      }
      if (answered.ok) return { publicUrl: match, pid: proc.pid ?? null }

      opts.onLog?.(`[cloudflared] ${match} is not answering yet (${answered.reason}); still checking`)
      void probe(deps.giveUpMs ?? GIVE_UP_MS).then(async late => {
        if (stopped) return
        const checkedAt = new Date().toISOString()
        if (late.ok && !exited()) return opts.onHealth?.({ state: "active", checkedAt })
        const why = late.ok || exited() ? "cloudflared exited" : late.reason
        await teardown()
        opts.onHealth?.({ state: "error", checkedAt, reason: `quick tunnel ${match} never answered publicly: ${why}` })
      })

      return { publicUrl: match, pid: proc.pid ?? null, unanswered: true }
    },

    async stop(): Promise<void> {
      stopped = true
      await teardown()
    },
  }
}

/**
 * Non-throwing variant for the adapter-kit `check()` health probe — true
 * when `cloudflared` is reachable on PATH. NOT called during listing (the
 * kit derives status from resolvability + creds, per OQ-5); reserved for
 * on-demand health checks.
 */
async function cloudflaredOnPath(): Promise<boolean> {
  try {
    await execFileAsync("cloudflared", ["--version"], { timeout: 3_000 })
    return true
  } catch {
    return false
  }
}

async function assertCloudflaredOnPath(): Promise<void> {
  try {
    await execFileAsync("cloudflared", ["--version"], { timeout: 3_000 })
  } catch {
    throw new Error(
      "cloudflared not found on PATH. Install it first:\n" +
        "  macOS:    brew install cloudflared\n" +
        "  Linux:    https://pkg.cloudflare.com/index.html\n" +
        "  Windows:  winget install --id Cloudflare.cloudflared\n" +
        "Or download a prebuilt binary from https://github.com/cloudflare/cloudflared/releases.",
    )
  }
}
