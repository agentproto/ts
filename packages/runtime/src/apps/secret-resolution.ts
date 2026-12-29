/**
 * Resolves the secrets a bundled app tool's driver asks for, from a stored
 * source instead of the daemon's environment.
 *
 * A name is resolved only when BOTH hold: the app lists it under
 * `requires.secrets` in APP.md, and a driver implementing the tool asks for it
 * through `auth.state.env` in DRIVER.md. The real value goes to the driver in
 * memory (the `secrets` handed to `runTool`); it is never written to a
 * manifest, a log, a tool output or an error. Each resolution leaves one audit
 * line carrying the app, the slug and a truncated hash of the value.
 *
 * A name the driver requests without the app declaring it is never read from the
 * store. Like a declared name with no stored value it may come from `process.env`
 * unless the fallback is off; every such read is audited with `source: env` and
 * warned about once per app and name, and the driver wrapper in `@agentproto/app`
 * then finds the value already resolved instead of reading the environment itself.
 *
 * Trust assumption: an installed app chooses the names it declares or its drivers
 * request, so with the fallback on it can name any variable of the daemon
 * environment and receive its value in its own driver. The audit line and
 * `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=0`, which turns every environment read
 * off, are the controls.
 */

import { createHash } from "node:crypto"
import { appendFile, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { isReservedHostEnv, RESERVED_HOST_ENV } from "@agentproto/driver"
import { KeychainStore, type CredentialStore, type StoreRef, sharedSlotNote, SHARED_SLOT_NOTE_MARKER } from "@agentproto/auth"
import { agentprotoHome } from "../agentproto-home.js"
import { APP_DATA_DIR_ENV, APP_ID_ENV, SESSION_ID_ENV } from "../sessions/contract.js"
import { APP_SERVICE_PUBLIC_URL_ENV } from "./service-expose.js"

/** Env var that controls every `process.env` read for app tool secrets. On
 *  unless set to `0`. Trust assumption: see the header of this file. */
export const APP_SECRETS_ENV_FALLBACK_ENV = "AGENTPROTO_APP_SECRETS_ENV_FALLBACK"

/** Keychain service under which app secrets live; the account is `<appId>/<slug>`. */
export const APP_SECRET_STORE_PATH = "agentproto.app-secret"

/** A declared secret with no value in the store or (while the fallback is on) the environment. */
export class AppSecretMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AppSecretMissingError"
  }
}

/** Names the host stamps or guards itself on a service child, and the ones it sets only for a call: a secret never takes them. */
const SERVICE_RESERVED_ENV: ReadonlySet<string> = new Set([SESSION_ID_ENV, APP_ID_ENV, APP_DATA_DIR_ENV, APP_SERVICE_PUBLIC_URL_ENV, ...RESERVED_HOST_ENV])

/** A secret that carries the name of a variable the daemon sets for one call: it is never resolved. */
export class AppSecretReservedError extends Error {
  constructor(appId: string, slug: string) {
    super(`app '${appId}': '${slug}' is a variable the daemon sets for a call and cannot be a secret (remove it from requires.secrets and auth.state.env).`)
    this.name = "AppSecretReservedError"
  }
}

export interface AppSecretAuditLine {
  readonly ts: string
  readonly event: "app-secret.resolve" | "app-secret.missing"
  readonly app: string
  readonly slug: string
  readonly tool: string
  /** `store` or `env`; absent on a miss. */
  readonly source?: "store" | "env"
  /** First 12 hex chars of the SHA-256 of the value. Absent on a miss. */
  readonly fingerprint?: string
}

export interface AppSecretSource {
  /** The stored value for `slug` of `appId`, or undefined when none is stored. */
  read(appId: string, slug: string): Promise<string | undefined>
  /** Receives one line per resolution. */
  audit(line: AppSecretAuditLine): void | Promise<void>
  /** Whether a declared secret with no stored value may come from `process.env`. */
  envFallback(): boolean
  /** A sentence for the missing-value error when the secret exists only in the
   *  shared slot of the default home (existence only). */
  sharedSlotNote?(appId: string, slug: string): Promise<string>
}

export function appSecretRef(appId: string, slug: string): StoreRef {
  return { path: APP_SECRET_STORE_PATH, account: `${appId}/${slug}` }
}

export function fingerprintSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12)
}

/** A source backed by a credential store, auditing to a JSONL file. */
export function createStoreAppSecretSource(opts: {
  store?: CredentialStore
  auditPath?: string
  envFallback?: () => boolean
} = {}): AppSecretSource {
  let store = opts.store
  let warnedStoreError = false
  return {
    async read(appId, slug) {
      store ??= new KeychainStore()
      try {
        return (await store.read(appSecretRef(appId, slug)))?.value
      } catch (err) {
        // A backend the platform does not support reads as "nothing stored",
        // so the environment fallback and the named error stay reachable.
        if (!warnedStoreError) {
          warnedStoreError = true
          console.warn(`[app-secrets] credential store unavailable: ${err instanceof Error ? err.message : String(err)}`)
        }
        return undefined
      }
    },
    async sharedSlotNote(appId, slug) {
      store ??= new KeychainStore()
      return sharedSlotNote(appSecretRef(appId, slug), `store it again with \`agentproto app secret set ${appId} ${slug}\`.`, store)
    },
    async audit(line) {
      const path = opts.auditPath ?? join(agentprotoHome(), "logs", "app-secrets-audit.jsonl")
      await mkdir(dirname(path), { recursive: true })
      await appendFile(path, `${JSON.stringify(line)}\n`, "utf8")
    },
    envFallback: opts.envFallback ?? (() => process.env[APP_SECRETS_ENV_FALLBACK_ENV] !== "0"),
  }
}

let defaultSource: AppSecretSource | undefined
const warnedEnvFallback = new WeakMap<AppSecretSource, Set<string>>()

export function defaultAppSecretSource(): AppSecretSource {
  defaultSource ??= createStoreAppSecretSource()
  return defaultSource
}

/** `requires.secrets` of the app's APP.md (empty for an app without the object form). */
export async function readDeclaredAppSecrets(appDir: string): Promise<readonly string[]> {
  let source: string
  try {
    source = await readFile(join(appDir, ".agentproto", "APP.md"), "utf8")
  } catch {
    return []
  }
  const requires = (readFrontMatter(source).data as { requires?: unknown }).requires
  if (typeof requires !== "object" || requires === null || Array.isArray(requires)) return []
  const secrets = (requires as { secrets?: unknown }).secrets
  return Array.isArray(secrets) ? secrets.filter((s): s is string => typeof s === "string") : []
}

/**
 * Environment for an app service process: the value of every name the app
 * declares under `requires.secrets`, resolved exactly like a declared name for
 * an embedded driver (`resolveAppToolSecrets`): the audited store first, then
 * the daemon environment while the fallback is on, each with its audit line
 * (a truncated hash, never the value) and the once-per-name warning for an
 * environment read. A declared name with no value anywhere is skipped after
 * its `app-secret.missing` line: the service starts without it and decides
 * whether it can run. `containsCredentials` is true when at least one value
 * was found, so the caller keeps the child's output out of host logs.
 *
 * Unlike a driver, a service child inherits the daemon environment, except
 * the names only the host sets for a call (that is how every service gets its
 * `PATH`), so turning the fallback off stops this resolution from reading,
 * auditing and passing an environment value, but it does not remove an
 * inherited variable from the child.
 */
export async function serviceSecretEnvironment(input: {
  source?: AppSecretSource | undefined
  appId: string
  appDir: string
  serviceName: string
  /** Names the host sets itself for this service (plus the reserved ones): a secret never replaces them. */
  hostEnv?: Readonly<Record<string, string>> | undefined
}): Promise<{ env: Record<string, string>; containsCredentials: boolean; notes?: string[] }> {
  const declared = [...new Set(await readDeclaredAppSecrets(input.appDir))].filter(slug => input.hostEnv?.[slug] === undefined && !SERVICE_RESERVED_ENV.has(slug))
  const source = input.source ?? defaultAppSecretSource()
  const env: Record<string, string> = {}
  const notes: string[] = []
  for (const slug of declared) {
    const found = await resolveAppToolSecrets({
      source,
      appId: input.appId,
      toolId: `service:${input.serviceName}`,
      declared: [slug],
      requested: [slug],
    }).catch((err: unknown) => {
      // Only "no value anywhere" (already audited) is skipped; a failing store or audit surfaces.
      if (err instanceof AppSecretMissingError) {
        // The service starts without it; if it is only in the shared slot of the
        // default home, say so where the operator will see it.
        if (err.message.includes(SHARED_SLOT_NOTE_MARKER)) {
          notes.push(err.message)
          console.warn(`[app-secrets] ${err.message}`)
        }
        return undefined
      }
      throw err
    })
    const value = found?.[slug]
    if (value) env[slug] = value
  }
  return { env, containsCredentials: Object.keys(env).length > 0, ...(notes.length > 0 ? { notes } : {}) }
}

/** Names the drivers implementing `toolId` ask for through `auth.state.env`. */
export function driverRequestedSecrets(
  drivers: readonly { implements: readonly { tool: string }[]; auth?: { state?: { env?: readonly string[] } } }[],
  toolId: string,
): string[] {
  const names = new Set<string>()
  for (const driver of drivers) {
    if (!driver.implements.some(i => i.tool === toolId)) continue
    for (const name of driver.auth?.state?.env ?? []) names.add(name)
  }
  return [...names]
}

/**
 * Secrets for a driver of an app, or none when the app declares none or the
 * driver asks for none. Reads APP.md only when the driver asks for something.
 */
export async function resolveDeclaredSecretsForDriver(input: {
  source?: AppSecretSource | undefined
  appId?: string | undefined
  appDir: string
  toolId: string
  requested: readonly string[]
  supplied?: Readonly<Record<string, string>> | undefined
}): Promise<Record<string, string>> {
  if (input.appId === undefined || input.requested.length === 0) return {}
  const declared = await readDeclaredAppSecrets(input.appDir)
  return resolveAppToolSecrets({
    source: input.source ?? defaultAppSecretSource(),
    appId: input.appId,
    toolId: input.toolId,
    declared,
    requested: input.requested,
    ...(input.supplied ? { supplied: input.supplied } : {}),
  })
}

/** Runs a driver's `execute` with the declared secrets added to its `driverCtx.secrets`. */
export async function executeWithSecrets<A extends { driverCtx: object }, R>(
  execute: (args: A) => R,
  args: A,
  input: Omit<Parameters<typeof resolveDeclaredSecretsForDriver>[0], "supplied">,
): Promise<Awaited<R>> {
  const prior = (args.driverCtx as { secrets?: Record<string, string> }).secrets
  const secrets = await mergeDeclaredSecrets({ ...input, supplied: prior })
  return execute(secrets === prior ? args : ({ ...args, driverCtx: { ...args.driverCtx, secrets } } as A)) as Awaited<R>
}

/** `supplied` without the names only the host sets for a call (a template `${secrets.NAME}` never reads one); the same object when it holds none. */
function withoutReservedNames(supplied: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (supplied === undefined || !Object.keys(supplied).some(isReservedHostEnv)) return supplied as Record<string, string> | undefined
  return Object.fromEntries(Object.entries(supplied).filter(([name]) => !isReservedHostEnv(name)))
}

/** `supplied` (without the reserved names) with the stored (or audited env) values for the names the app
 *  declares and the driver asks for added underneath it. */
export async function mergeDeclaredSecrets(
  input: Parameters<typeof resolveDeclaredSecretsForDriver>[0],
): Promise<Record<string, string> | undefined> {
  const supplied = withoutReservedNames(input.supplied)
  const stored = await resolveDeclaredSecretsForDriver({ ...input, supplied })
  return Object.keys(stored).length > 0 ? { ...stored, ...(supplied ?? {}) } : supplied
}

/**
 * Values for the names both declared by the app and requested by the driver,
 * skipping names the caller already supplied. A declared name with no value
 * throws an error naming the app and the slug.
 */
export async function resolveAppToolSecrets(input: {
  source: AppSecretSource
  appId: string
  toolId: string
  declared: readonly string[]
  requested: readonly string[]
  supplied?: Readonly<Record<string, string>>
}): Promise<Record<string, string>> {
  const declared = new Set(input.declared)
  const out: Record<string, string> = {}
  const warnEnv = (slug: string) => {
    const key = `${input.appId}\u0000${slug}`
    const warned = warnedEnvFallback.get(input.source) ?? new Set<string>()
    warnedEnvFallback.set(input.source, warned)
    if (warned.has(key)) return
    warned.add(key)
    console.warn(
      `[app-secrets] app '${input.appId}': secret '${slug}' was read from the daemon environment; ` +
        `declare it in requires.secrets and store it with \`agentproto app secret set ${input.appId} ${slug}\`. ` +
        `The environment fallback is deprecated (set ${APP_SECRETS_ENV_FALLBACK_ENV}=0 to disable it).`,
    )
  }
  for (const slug of input.requested) {
    // Never from the store, never from the daemon's environment: a declared one is an error that names it, an undeclared one is skipped.
    if (isReservedHostEnv(slug)) {
      if (declared.has(slug)) throw new AppSecretReservedError(input.appId, slug)
      continue
    }
    if (input.supplied?.[slug]) continue
    if (!declared.has(slug)) {
      const fromEnv = input.source.envFallback() ? process.env[slug] : undefined
      if (!fromEnv) continue
      warnEnv(slug)
      await input.source.audit({
        ts: new Date().toISOString(),
        event: "app-secret.resolve",
        app: input.appId,
        slug,
        tool: input.toolId,
        source: "env",
        fingerprint: fingerprintSecret(fromEnv),
      })
      out[slug] = fromEnv
      continue
    }
    let value = await input.source.read(input.appId, slug)
    let origin: "store" | "env" = "store"
    if (!value && input.source.envFallback()) {
      value = process.env[slug]
      origin = "env"
      if (value) warnEnv(slug)
    }
    if (!value) {
      await input.source.audit({
        ts: new Date().toISOString(),
        event: "app-secret.missing",
        app: input.appId,
        slug,
        tool: input.toolId,
      })
      throw new AppSecretMissingError(
        `app '${input.appId}': required secret '${slug}' has no stored value ` +
          `(store it with \`agentproto app secret set ${input.appId} ${slug}\`, ` +
          `or define it in the daemon environment while ${APP_SECRETS_ENV_FALLBACK_ENV} is not 0).` +
          ((await input.source.sharedSlotNote?.(input.appId, slug)) ?? ""),
      )
    }
    await input.source.audit({
      ts: new Date().toISOString(),
      event: "app-secret.resolve",
      app: input.appId,
      slug,
      tool: input.toolId,
      source: origin,
      fingerprint: fingerprintSecret(value),
    })
    out[slug] = value
  }
  return out
}
