import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash } from "node:crypto"
import { realpath, stat, statfs } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import type { AppDataBind } from "@agentproto/app"
import { configuredAppBinds } from "./data-plan.js"
import { appDataDir } from "./data.js"
import type { InstalledApp } from "./registry.js"
import { AppSecretReservedError, defaultAppSecretSource, resolveAppToolSecrets, serviceSecretEnvironment, type AppSecretSource } from "./secret-resolution.js"

export type AppBindPlacement =
  | { readonly kind: "files" | "sqlite"; readonly path: string }
  | { readonly kind: "postgres"; readonly secret: string }

export type AppBindContext = Readonly<Record<string, AppBindPlacement>>

export interface AppBindPolicy {
  readonly bindings: Readonly<Record<string, AppBindPlacement>>
  readonly tools?: Readonly<Record<string, readonly string[]>>
}

const run = promisify(execFile)

async function isLocalSqlitePath(path: string): Promise<boolean> {
  if (process.platform === "darwin") {
    const { stdout } = await run("/sbin/mount", [])
    const mount = stdout.split("\n").flatMap(line => {
      const match = / on (.+) \((.+)\)$/.exec(line)
      if (!match) return []
      const [, point = "", options = ""] = match
      return point === "/" || path === point || path.startsWith(`${point}/`) ? [{ point, options }] : []
    }).sort((a, b) => b.point.length - a.point.length)[0]
    return mount?.options.split(", ").includes("local") === true
  }
  const filesystem = await statfs(path)
  // Linux NFS, SMB, CIFS, Ceph, 9p and FUSE superblock magic values.
  return ![0x6969, 0x517b, 0xff534d42, 0x00c36400, 0x01021997, 0x65735546].includes(filesystem.type >>> 0)
}

export async function resolveAppBindings(input: {
  appId: string
  dataDir: string
  declarations?: readonly AppDataBind[]
  policy?: AppBindPolicy
  previous?: Readonly<Record<string, string>>
}): Promise<{ bindings: AppBindContext; fingerprints: Record<string, string> }> {
  const bindings: Record<string, AppBindPlacement> = Object.create(null)
  const fingerprints: Record<string, string> = {}
  for (const binding of input.declarations ?? []) {
    const label = `app '${input.appId}' bind '${binding.name}'`
    const configured = input.policy?.bindings
    const placement = configured && Object.hasOwn(configured, binding.name) ? configured[binding.name] : undefined
    if (!placement) throw new Error(`BIND_MISSING: ${label} has no host mapping.`)
    if (placement.kind !== binding.kind) throw new Error(`BIND_INCOMPATIBLE: ${label} has a different storage kind.`)
    let identity: string
    if (placement.kind === "postgres") {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(placement.secret)) {
        throw new Error(`BIND_INCOMPATIBLE: ${label} requires an opaque secret name.`)
      }
      bindings[binding.name] = { kind: "postgres", secret: placement.secret }
      identity = placement.secret
    } else {
      try {
        if (isAbsolute(placement.path) || placement.path.includes("\\") || placement.path.split("/").includes("..")) {
          throw new Error()
        }
        const root = await realpath(input.dataDir)
        const path = await realpath(resolve(root, placement.path))
        const location = relative(root, path)
        if (location === "" || isAbsolute(location) || location === ".." || location.startsWith(`..${sep}`)) {
          throw new Error()
        }
        const info = await stat(path)
        if (placement.kind === "sqlite") {
          if (!info.isFile() || !await isLocalSqlitePath(path)) throw new Error()
        } else if (!info.isDirectory()) {
          throw new Error()
        }
        bindings[binding.name] = { kind: placement.kind, path }
        identity = location
      } catch {
        throw new Error(`BIND_INCOMPATIBLE: ${label} requires an existing compatible path under its data directory.`)
      }
    }
    const fingerprint = createHash("sha256").update(placement.kind).update("\0").update(identity).digest("hex")
    const known = input.previous && Object.hasOwn(input.previous, binding.name) ? input.previous[binding.name] : undefined
    if (known !== undefined && known !== fingerprint) {
      throw new Error(`BIND_INCOMPATIBLE: ${label} changed its host mapping; uninstall and install the app again to accept it.`)
    }
    fingerprints[binding.name] = fingerprint
  }
  return { bindings, fingerprints }
}

export const APP_DATA_BINDINGS_ENV = "AGENTPROTO_APP_DATA_BINDINGS"

/** Bindings the host grants to one bundled tool of an installed app (none unless granted). */
export async function resolveToolBindings(installed: InstalledApp, toolId: string): Promise<AppBindContext | undefined> {
  const policy = configuredAppBinds(installed.appId)
  const grants = policy?.tools && Object.hasOwn(policy.tools, toolId) ? policy.tools[toolId] : undefined
  const declarations = installed.dataBinds?.filter(bind => grants?.includes(bind.name))
  if (!declarations?.length) return undefined
  return (await resolveAppBindings({
    appId: installed.appId,
    dataDir: appDataDir(installed),
    declarations,
    policy,
    previous: installed.dataBindFingerprints,
  })).bindings
}

/** Every binding of an installed app, for its services. */
export async function resolveServiceBindings(app: InstalledApp): Promise<AppBindContext> {
  return (await resolveAppBindings({
    appId: app.appId,
    dataDir: appDataDir(app),
    declarations: app.dataBinds,
    policy: configuredAppBinds(app.appId),
    previous: app.dataBindFingerprints,
  })).bindings
}

/** Install-time check: the fingerprints to persist, or the refusal. */
export async function checkInstallBindings(
  previous: InstalledApp | undefined,
  appId: string,
  dataDir: string,
  declarations: readonly AppDataBind[] | undefined,
): Promise<{ record: Pick<InstalledApp, "dataBinds" | "dataBindFingerprints"> } | { error: string }> {
  try {
    if (Object.keys(previous?.dataBindFingerprints ?? {}).length > 0 && previous?.dataDir !== dataDir) {
      throw new Error("BIND_INCOMPATIBLE: move the existing data directory explicitly.")
    }
    const { fingerprints } = await resolveAppBindings({
      appId,
      dataDir,
      declarations,
      policy: configuredAppBinds(appId),
      previous: previous?.dataBindFingerprints,
    })
    return { record: {
      ...(declarations?.length ? { dataBinds: declarations } : {}),
      ...(Object.keys(fingerprints).length ? { dataBindFingerprints: fingerprints } : {}),
    } }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** The tool call args, with the granted bindings added to the driver context. */
export function withToolBindings<A extends { driverCtx: { hostEnv?: Record<string, string> } }>(args: A, bindings: AppBindContext | undefined): A {
  if (bindings === undefined) return args
  const hostEnv = { ...args.driverCtx.hostEnv, [APP_DATA_BINDINGS_ENV]: JSON.stringify(bindings) }
  return { ...args, driverCtx: { ...args.driverCtx, appDataBindings: bindings, hostEnv } }
}

/**
 * Everything the host adds to a service's environment at start: its data
 * bindings and the stored values of the secrets its app declares under
 * `requires.secrets`. A name the host sets itself (`hostEnv`) is never taken
 * from a secret, and a binding wins over a secret of the same name.
 */
export async function serviceStartEnvironment(
  bindings: AppBindContext,
  appId: string,
  serviceName: string,
  appDir: string,
  hostEnv?: Readonly<Record<string, string>>,
  source: AppSecretSource = defaultAppSecretSource(),
): Promise<{ env: Record<string, string>; containsCredentials: boolean }> {
  const bound = await serviceBindingEnvironment(bindings, appId, serviceName, source)
  const secrets = await serviceSecretEnvironment({ source, appId, appDir, serviceName, hostEnv })
  return {
    env: { ...secrets.env, ...bound.env },
    containsCredentials: bound.containsCredentials || secrets.containsCredentials,
  }
}

/** Resolves bindings for a service process; Postgres DSNs come from the audited app secret store. */
export async function serviceBindingEnvironment(
  bindings: AppBindContext,
  appId: string,
  serviceName: string,
  source: AppSecretSource = defaultAppSecretSource(),
): Promise<{ env: Record<string, string>; containsCredentials: boolean }> {
  const resolved: Record<string, AppBindPlacement | { kind: "postgres"; dsn: string }> = Object.create(null)
  let containsCredentials = false
  for (const [name, bind] of Object.entries(bindings)) {
    if (bind.kind !== "postgres") {
      resolved[name] = bind
      continue
    }
    const dsn = (await resolveAppToolSecrets({
      source,
      appId,
      toolId: `service:${serviceName}`,
      declared: [bind.secret],
      requested: [bind.secret],
    }).catch((err: unknown) => {
      // A reserved name is said, naming it and never a value; any other failure reads as no credential, as before.
      if (err instanceof AppSecretReservedError) throw err
      return undefined
    }))?.[bind.secret]
    if (!dsn) throw new Error(`BIND_MISSING: bind '${name}' has no stored credential.`)
    if (!/^postgres(?:ql)?:\/\//.test(dsn)) {
      throw new Error(`BIND_INCOMPATIBLE: bind '${name}' requires a Postgres DSN.`)
    }
    resolved[name] = { kind: "postgres", dsn }
    containsCredentials = true
  }
  return {
    env: Object.keys(resolved).length ? { [APP_DATA_BINDINGS_ENV]: JSON.stringify(resolved) } : {},
    containsCredentials,
  }
}
