/**
 * The OS-confinement fields a session carries and echoes: the effective
 * `commandSandbox` mode and its `commandSandboxWrites` scope. Kept in one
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
} {
  return {
    ...(src.commandSandbox ? { commandSandbox: src.commandSandbox } : {}),
    ...(src.commandSandboxWrites ? { commandSandboxWrites: src.commandSandboxWrites } : {}),
  }
}

/**
 * `opts` for a lazy resume's `startSession`, plus the mode and write scope of
 * the descriptor it resumes (the mode is carried even alone). The scope rides with the mode it was granted under;
 * a resume that cannot honor it fails (the resume returns null) rather than
 * coming back with a wider boundary.
 */
export function withSandboxEcho<T extends object>(
  src: { commandSandbox?: SandboxMode } & CommandSandboxEcho,
  opts: T,
): T & { commandSandbox?: SandboxMode; commandSandboxWrites?: "workspace" } {
  return { ...opts, ...sandboxEcho(src) }
}
