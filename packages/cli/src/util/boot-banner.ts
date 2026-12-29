import { describeNodePtyLoadFailure, type NodePtyStatus } from "./pty-factory.js"

/**
 * Boot banner for `agentproto serve`.
 *
 * Extracted from `serve.ts` so the auth-exposure, resolved session-identity
 * and tunnel lines can be rendered and tested without booting a gateway.
 */

import { isLoopbackHost } from "../app-serve-auth.js"

export type SessionTokenMode = "off" | "shadow" | "enforce"

export const DEFAULT_SESSION_TOKEN_MODE: SessionTokenMode = "shadow"

/** Resolve `defaults.identity.sessionTokens` to the effective mode. */
export function resolveSessionTokenMode(value: unknown): SessionTokenMode {
  return value === "off" || value === "shadow" || value === "enforce"
    ? value
    : DEFAULT_SESSION_TOKEN_MODE
}

export interface BootBannerColors {
  reset: string
  bold: string
  dim: string
  green: string
  amber: string
  cyan: string
  red: string
}

const PLAIN_COLORS: BootBannerColors = {
  reset: "",
  bold: "",
  dim: "",
  green: "",
  amber: "",
  cyan: "",
  red: "",
}

const ANSI_COLORS: BootBannerColors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  amber: "\x1b[33m",
  cyan: "\x1b[36m",
  red: "\x1b[31m",
}

/** Palette for a TTY (`true`) or a piped/logged stderr (`false`). */
export function bootBannerColors(color: boolean): BootBannerColors {
  return color ? ANSI_COLORS : PLAIN_COLORS
}

/**
 * Tiny ANSI palette gated on stderr being a TTY. Writing colors into a logfile
 * (launchd `StandardOutPath`) would litter the file with `\x1b[…m` noise; this
 * strips when piped.
 */
const _isTty = !!(process.stderr as NodeJS.WriteStream).isTTY
export const color: BootBannerColors = bootBannerColors(_isTty)

export interface BootBannerOptions {
  url: string
  /** Real resolved bind address (not inferred from the URL). */
  bind: string
  workspace: string
  ptyStatus: NodePtyStatus
  allowedOrigins?: readonly string[]
  strictOrigins?: boolean
  connect?: string
  authGated?: boolean
  /** Resolved `defaults.identity.sessionTokens` mode. */
  sessionTokens?: SessionTokenMode
  e2e?: boolean
}

export interface BootBannerIO {
  write?: (chunk: string) => void
  colors?: BootBannerColors
}

export function printBootBanner(
  opts: BootBannerOptions,
  io: BootBannerIO = {},
): void {
  const c = io.colors ?? color
  const write = io.write ?? ((chunk: string) => process.stderr.write(chunk))
  const version =
    typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev"
  const home = process.env.HOME ?? ""
  const workspace =
    home && opts.workspace.startsWith(home)
      ? "~" + opts.workspace.slice(home.length)
      : opts.workspace
  const ptyState = opts.ptyStatus.state === "ok"
    ? `${c.green}enabled${c.reset} ${c.dim}(node-pty)${c.reset}`
    : `${c.amber}disabled${c.reset} ${c.dim}(${describeNodePtyLoadFailure(opts.ptyStatus)})${c.reset}`
  let origins: string
  if (opts.strictOrigins) {
    origins =
      opts.allowedOrigins && opts.allowedOrigins.length > 0
        ? `${c.amber}STRICT${c.reset} ${opts.allowedOrigins.join(" · ")} ${c.dim}(localhost defaults disabled)${c.reset}`
        : `${c.red}STRICT · empty allowlist${c.reset} ${c.dim}(every Origin will 401 — only Bearer-token works)${c.reset}`
  } else {
    origins =
      opts.allowedOrigins && opts.allowedOrigins.length > 0
        ? opts.allowedOrigins.join(" · ") +
          ` ${c.dim}+ localhost (default)${c.reset}`
        : `${c.dim}localhost:* only (default)${c.reset}`
  }
  const e2eTag =
    opts.connect && opts.e2e
      ? ` ${c.green}· e2e${c.reset} ${c.dim}(negotiated per-connect)${c.reset}`
      : ""
  const mode = opts.connect
    ? `${c.cyan}tunnel${c.reset} ${c.dim}→ ${opts.connect}${c.reset}${e2eTag}`
    : `${c.dim}local-only${c.reset}`
  const loopbackBind = isLoopbackHost(opts.bind)
  const auth = opts.authGated
    ? `${c.amber}bearer${c.reset} ${c.dim}(daemon.authToken)${c.reset}`
    : loopbackBind
      ? `${c.dim}open — loopback only${c.reset}`
      : `${c.red}EXPOSED${c.reset} ${c.dim}(no token set, bind is not loopback)${c.reset}`
  const sessionTokens = resolveSessionTokenMode(opts.sessionTokens)
  const identity =
    sessionTokens === "shadow"
      ? `${c.amber}shadow${c.reset} ${c.dim}(observe only · no refusals)${c.reset}`
      : sessionTokens === "enforce"
        ? `${c.amber}enforce${c.reset} ${c.dim}(refuse per AIP-46)${c.reset}`
        : `${c.dim}off${c.reset} ${c.dim}(no token, no observation)${c.reset}`
  const line = `${c.dim}─${c.reset}`
  const entry = process.argv[1] ?? "?"
  const bin =
    home && entry.startsWith(home) ? "~" + entry.slice(home.length) : entry
  write(
    `\n${line} ${c.bold}agentproto${c.reset} ${c.dim}·${c.reset} gateway up ${c.dim}·${c.reset} ${c.cyan}${opts.url}${c.reset} ${line}\n` +
      `  ${c.dim}version${c.reset}      ${version} ${c.dim}· pid ${process.pid} · node ${process.version}${c.reset}\n` +
      `  ${c.dim}bin${c.reset}          ${bin}\n` +
      `  ${c.dim}workspace${c.reset}    ${workspace}\n` +
      `  ${c.dim}bind${c.reset}         ${opts.bind}\n` +
      `  ${c.dim}pty${c.reset}          ${ptyState}\n` +
      `  ${c.dim}origins${c.reset}      ${origins}\n` +
      `  ${c.dim}auth${c.reset}         ${auth}\n` +
      `  ${c.dim}identity${c.reset}     ${identity}\n` +
      `  ${c.dim}endpoints${c.reset}    /mcp · /sessions · /events · /sessions/:id/pty ${c.dim}(WS)${c.reset}\n` +
      `  ${c.dim}mode${c.reset}         ${mode}\n` +
      `\n`,
  )
}
