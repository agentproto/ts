/**
 * The OS-confinement fields a session carries and echoes: the effective
 * `commandSandbox` mode, its `commandSandboxWrites` scope and its
 * `commandSandboxUnreadable` closures. Kept in one
 * place so every site that copies them between a spawn request, a descriptor,
 * a restart, a continuation and a lazy resume copies BOTH, and a new field
 * cannot be dropped by a forgotten one-by-one spread.
 */
import type { CommandSandboxEcho } from "./types.js"

type SandboxMode = "off" | "workspace" | "strict"

/** The confinement fields of `src` that are set, ready to spread. */
export function sandboxEcho(src: { commandSandbox?: SandboxMode } & CommandSandboxEcho): {
  commandSandbox?: SandboxMode
  commandSandboxWrites?: "workspace"
  commandSandboxUnreadable?: string[]
} {
  return {
    ...(src.commandSandbox ? { commandSandbox: src.commandSandbox } : {}),
    ...(src.commandSandboxWrites ? { commandSandboxWrites: src.commandSandboxWrites } : {}),
    ...(src.commandSandboxUnreadable?.length ? { commandSandboxUnreadable: [...src.commandSandboxUnreadable] } : {}),
  }
}

/**
 * `opts` for a lazy resume's `startSession`, plus the mode, write scope and
 * closed paths of the descriptor it resumes (the mode is carried even alone). They ride with the mode they were
 * granted under; a resume that cannot honor them fails (the resume returns
 * null) rather than coming back with a wider boundary.
 */
export function withSandboxEcho<T extends object>(
  src: { commandSandbox?: SandboxMode } & CommandSandboxEcho,
  opts: T,
): T & ReturnType<typeof sandboxEcho> {
  return { ...opts, ...sandboxEcho(src) }
}
