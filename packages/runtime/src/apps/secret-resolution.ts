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
 * Names a driver requests that the app does not declare are not resolved here;
 * the driver wrapper in `@agentproto/app` still reads those from `process.env`.
 */

import { createHash } from "node:crypto"
import { appendFile, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import matter from "gray-matter"
import { KeychainStore, type CredentialStore, type StoreRef } from "@agentproto/auth"
import { agentprotoHome } from "../agentproto-home.js"

/** Env var that controls the `process.env` fallback for declared secrets with
 *  no stored value. On unless set to `0`. */
export const APP_SECRETS_ENV_FALLBACK_ENV = "AGENTPROTO_APP_SECRETS_ENV_FALLBACK"

/** Keychain service under which app secrets live; the account is `<appId>/<slug>`. */
export const APP_SECRET_STORE_PATH = "agentproto.app-secret"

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
    async audit(line) {
      const path = opts.auditPath ?? join(agentprotoHome(), "logs", "app-secrets-audit.jsonl")
      await mkdir(dirname(path), { recursive: true })
      await appendFile(path, `${JSON.stringify(line)}\n`, "utf8")
    },
    envFallback: opts.envFallback ?? (() => process.env[APP_SECRETS_ENV_FALLBACK_ENV] !== "0"),
  }
}

let defaultSource: AppSecretSource | undefined
let warnedStoreError = false
const warnedEnvFallback = new Set<string>()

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
  const requires = (matter(source).data as { requires?: unknown }).requires
  if (typeof requires !== "object" || requires === null || Array.isArray(requires)) return []
  const secrets = (requires as { secrets?: unknown }).secrets
  return Array.isArray(secrets) ? secrets.filter((s): s is string => typeof s === "string") : []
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
  source?: AppSecretSource
  appId: string
  appDir: string
  toolId: string
  requested: readonly string[]
  supplied?: Readonly<Record<string, string>>
}): Promise<Record<string, string>> {
  if (input.requested.length === 0) return {}
  const declared = await readDeclaredAppSecrets(input.appDir)
  if (declared.length === 0) return {}
  return resolveAppToolSecrets({
    source: input.source ?? defaultAppSecretSource(),
    appId: input.appId,
    toolId: input.toolId,
    declared,
    requested: input.requested,
    ...(input.supplied ? { supplied: input.supplied } : {}),
  })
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
  for (const slug of input.requested) {
    if (!declared.has(slug)) continue
    if (input.supplied?.[slug]) continue
    let value = await input.source.read(input.appId, slug)
    let origin: "store" | "env" = "store"
    if (!value && input.source.envFallback()) {
      value = process.env[slug]
      origin = "env"
      const key = `${input.appId}\u0000${slug}`
      if (value && !warnedEnvFallback.has(key)) {
        warnedEnvFallback.add(key)
        console.warn(
          `[app-secrets] app '${input.appId}': secret '${slug}' was read from the daemon environment; ` +
            `store it under '${APP_SECRET_STORE_PATH}' account '${input.appId}/${slug}'. ` +
            `The environment fallback is deprecated (set ${APP_SECRETS_ENV_FALLBACK_ENV}=0 to disable it).`,
        )
      }
    }
    if (!value) {
      await input.source.audit({
        ts: new Date().toISOString(),
        event: "app-secret.missing",
        app: input.appId,
        slug,
        tool: input.toolId,
      })
      throw new Error(
        `app '${input.appId}': required secret '${slug}' has no stored value ` +
          `(store it under '${APP_SECRET_STORE_PATH}' account '${input.appId}/${slug}', ` +
          `or define it in the daemon environment while ${APP_SECRETS_ENV_FALLBACK_ENV} is not 0).`,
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
