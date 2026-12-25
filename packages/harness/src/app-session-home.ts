/**
 * The directories a CLI owns in an app's session.
 *
 * An app's session (`fsZones`) cannot see the user's home. A CLI that creates
 * its cache, settings and data there at startup (opencode) then only starts if
 * they already exist, and the ones it finds are the user's: their settings and
 * their login. Here it gets its own, inside the session's directory. The user's
 * are neither read nor copied, so the session needs a key of its own, and one
 * that has none is refused before anything starts.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import { RuntimeConfigError } from "./manifest/compose.js"
import { recordSessionCachePaths } from "./session-cache-manifest.js"
import { userConfigFiles } from "./small-model.js"
import type { AgentCliDefinition, ResolvedAuthSpec } from "./types.js"

export interface AppSessionHome {
  /** Holds every directory below; writable for the session. */
  dir: string
  /** No host-given directory: remove it with the session. */
  temporary: boolean
  /** The variables that point the CLI at them. */
  env: Record<string, string>
}

/** Create the directories declared by `appSessionHome`. */
export function prepareAppSessionHome(
  decl: NonNullable<AgentCliDefinition["appSessionHome"]>,
  configDir: string | undefined,
): AppSessionHome {
  if (configDir) mkdirSync(configDir, { recursive: true })
  const dir = configDir ?? mkdtempSync(join(tmpdir(), "agentproto-app-session-"))
  const env: Record<string, string> = {}
  for (const [name, sub] of Object.entries(decl.dirs)) {
    env[name] = join(dir, sub)
    mkdirSync(env[name], { recursive: true, mode: 0o700 })
  }
  if (configDir && decl.disposable) recordSessionCachePaths(configDir, decl.disposable)
  return { dir, temporary: configDir === undefined, env }
}

/** Is a file in one of `roots`, links resolved? A file that does not exist is not. */
export function insideRoots(roots: readonly string[]): (file: string) => boolean {
  const real = (p: string): string | undefined => {
    try {
      return realpathSync(p)
    } catch {
      return undefined
    }
  }
  const reals = roots.map(real).filter(r => r !== undefined)
  return file => {
    const target = real(file)
    return target !== undefined && reals.some(root => {
      const rel = relative(root, target)
      return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    })
  }
}

/**
 * Refuse a session that could only run on the CLI's own login. That login is in
 * the user's directories, which the session does not have: it would start, then
 * fail on its first turn, or run on a model nobody chose.
 *
 * Passes when a credential is injected, when the key of the model's provider is
 * in the env, when the model is free, or when the session's or the app's own
 * config declares a provider (a local model needs no key).
 */
export function assertAppSessionCredential(
  definition: AgentCliDefinition,
  input: {
    auth: ResolvedAuthSpec | undefined
    model: unknown
    env: Record<string, string>
    cwd: string
    mayRead: (file: string) => boolean
  },
): void {
  const { auth, env } = input
  // `externalCredential` alone says nothing: it is also set on the fallback the
  // host resolves when no account was chosen, or when none could be found.
  const ownLogin =
    auth?.loginFile === true ||
    (auth?.externalCredential === true && auth.explicit && auth.neitherConfigured !== true)
  if (!ownLogin) {
    if (auth?.credential !== undefined) return
    const model = typeof input.model === "string" ? input.model : ""
    const keys = definition.models?.env ?? {}
    const provider = model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined
    if (provider !== undefined) {
      const key = keys[provider]
      if (key === undefined || env[key] || (provider === "opencode" && model.endsWith("-free"))) return
    } else if (Object.values(keys).some(key => env[key])) return
    if (declaresProvider(definition, input)) return
  }
  const id = definition.id
  const provider = providerOf(input.model, definition)
  throw new RuntimeConfigError(
    "missing_auth_credential",
    "opts.auth",
    `agent-cli '${id}': an app's session does not use the login made in ${id} itself, and no API key is set for this one. ` +
      `Add a key with \`agentproto auth provider set ${provider} <api-key> --harness ${id}\`` +
      (ownLogin ? `, turn it on with \`agentproto config set defaults.harnesses.${id}.auth.mode api-key\`` : "") +
      `, or choose another agent for this app. Then start the app again.`,
  )
}

function providerOf(model: unknown, definition: AgentCliDefinition): string {
  const prefix = (id: unknown): string | undefined =>
    typeof id === "string" && id.includes("/") ? id.slice(0, id.indexOf("/")) : undefined
  return prefix(model) ?? definition.provider ?? prefix(definition.models?.default) ?? "<provider>"
}

/** Text match: the files are JSONC. A false hit leaves the CLI to say what is wrong. */
function declaresProvider(
  definition: AgentCliDefinition,
  { env, cwd, mayRead }: { env: Record<string, string>; cwd: string; mayRead: (file: string) => boolean },
): boolean {
  const decl = definition.smallModel
  if (!decl) return false
  if (env[decl.env]?.includes(`"provider"`)) return true
  // Project files count even when they are switched off: opencode 2.6.7 reads
  // them all the same, and its default context profile sets that switch.
  const { projectDisableEnv: _, ...files } = decl.userConfig ?? {}
  return userConfigFiles(files, cwd, env)
    .filter(f => existsSync(f) && mayRead(f))
    .some(f => {
      try {
        return readFileSync(f, "utf8").includes(`"provider"`)
      } catch {
        // Unreadable (a directory, no permission): it declares nothing.
        return false
      }
    })
}
