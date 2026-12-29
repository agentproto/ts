/**
 * `agentproto app secret set|rm|list`: the values an installed app declares
 * under `requires.secrets`, in the slot the daemon reads them from
 * (`appSecretRef`, `@agentproto/runtime/app-secrets`).
 *
 * A value comes from a hidden prompt, a pipe or a file, and is never printed.
 * Nothing the user typed is echoed back when a command line is refused: it may
 * be the secret itself, pasted in the wrong place.
 */

import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { KeychainStore, type CredentialStore } from "@agentproto/auth"
import { isReservedHostEnv } from "@agentproto/driver"
import { appSecretRef, readDeclaredAppSecrets } from "@agentproto/runtime/app-secrets"
import { findInstalledAppDir } from "../app-serve.js"
import { readSecretFromStdin } from "./auth.js"

/** Well above any key file, and small enough for every key store. */
const MAX_SECRET_BYTES = 16 * 1024

const USAGE = `agentproto app secret: store the secrets an installed app declares (requires.secrets)

Usage:
  agentproto app secret set  <appId> <NAME> [--from-file <path>] [--replace]
  agentproto app secret rm   <appId> <NAME>
  agentproto app secret list <appId> [--json]

set:
  Asks for the value with a hidden prompt, or reads it from a pipe or from
  --from-file (a key file of several lines is kept as it is). You never type the
  value in the command itself, and it is never printed. A stored secret is kept
  unless you pass --replace. On macOS, a value of more than about 4,000
  characters is briefly visible in the process list.

rm:
  Removes the stored value.

list:
  Shows each declared name and whether it is stored, never the value.`

/** What the command touches outside itself; tests replace all of it. */
export interface AppSecretDeps {
  store: Required<Omit<CredentialStore, "heldOnlyInSharedSlot">>
  appDir: (appId: string) => string | undefined
  /** Whether a person can be prompted; otherwise the value is piped. */
  isTTY: boolean
  prompt: (what: string) => Promise<string>
  readPipe: () => Promise<Buffer>
}

async function readPipe(): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

const defaultDeps = (): AppSecretDeps => ({
  store: new KeychainStore(),
  appDir: findInstalledAppDir,
  isTTY: process.stdin.isTTY === true,
  prompt: readSecretFromStdin,
  readPipe,
})

/** A refusal the user can act on. Its message never holds a value. */
class Refusal extends Error {}

/** Text of a piped or file value. One line loses its final line break, which an
 *  editor or `echo` adds; several lines are kept byte for byte. */
function decodeSecret(bytes: Buffer): string {
  if (bytes.length > MAX_SECRET_BYTES) throw new Refusal(`the value is larger than ${MAX_SECRET_BYTES} bytes.`)
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Refusal("the value is not UTF-8 text.")
  }
  const line = text.replace(/\r?\n$/, "")
  return line.includes("\n") ? text : line
}

async function readValue(name: string, file: string | undefined, deps: AppSecretDeps): Promise<string> {
  let value: string
  if (file !== undefined) {
    let bytes: Buffer
    try {
      bytes = await readFile(file)
    } catch (err) {
      throw new Refusal(`could not read the --from-file path (${(err as NodeJS.ErrnoException).code ?? "read error"}).`)
    }
    value = decodeSecret(bytes)
  } else if (deps.isTTY) {
    value = (await deps.prompt(`paste the value of ${name}`)).trim()
    if (/[\r\n]/.test(value)) throw new Refusal("the prompt takes one line. Use --from-file for a value of several lines.")
    if (Buffer.byteLength(value) > MAX_SECRET_BYTES) throw new Refusal(`the value is larger than ${MAX_SECRET_BYTES} bytes.`)
  } else {
    value = decodeSecret(await deps.readPipe())
  }
  if (value.trim() === "") throw new Refusal("the value is empty.")
  return value
}

/** The names `appId` declares. */
async function declaredNames(appId: string, deps: AppSecretDeps): Promise<string[]> {
  const dir = deps.appDir(appId)
  if (dir === undefined) throw new Refusal("no installed app has that id. See: agentproto app list")
  return [...new Set(await readDeclaredAppSecrets(dir))]
}

async function requireDeclared(appId: string, name: string, deps: AppSecretDeps): Promise<void> {
  const names = await declaredNames(appId, deps)
  if (!names.includes(name)) {
    throw new Refusal(
      names.length > 0
        ? `${appId} does not declare that name. It declares: ${names.join(", ")}`
        : `${appId} declares no secrets (requires.secrets in its APP.md).`,
    )
  }
  if (isReservedHostEnv(name)) throw new Refusal(`${name} is a variable the daemon sets itself; it cannot be a secret.`)
}

async function runSet(appId: string, name: string, opts: { file?: string; replace: boolean }, deps: AppSecretDeps): Promise<void> {
  await requireDeclared(appId, name, deps)
  const ref = appSecretRef(appId, name)
  const exists = await deps.store.has(ref)
  if (exists && !opts.replace) {
    throw new Refusal(`${name} is already stored for ${appId} and was not changed. Pass --replace to overwrite it.`)
  }
  const value = await readValue(name, opts.file, deps)
  await deps.store.write(ref, { value, kind: "pat" })
  if ((await deps.store.read(ref))?.value !== value) {
    throw new Refusal(`the key store did not give ${name} back as it was written. Remove it with: agentproto app secret rm ${appId} ${name}`)
  }
  process.stdout.write(`${exists ? "Replaced" : "Stored"} ${name} for ${appId}. A running app service reads it when it next starts.\n`)
}

async function runRm(appId: string, name: string, deps: AppSecretDeps): Promise<void> {
  await requireDeclared(appId, name, deps)
  const ref = appSecretRef(appId, name)
  if (!(await deps.store.has(ref))) {
    process.stdout.write(`${name} is not stored for ${appId}. Nothing to remove.\n`)
    return
  }
  await deps.store.delete(ref)
  if (await deps.store.has(ref)) throw new Refusal(`the key store kept ${name}; it was not removed.`)
  process.stdout.write(`Removed ${name} for ${appId}.\n`)
}

async function runList(appId: string, json: boolean, deps: AppSecretDeps): Promise<void> {
  const secrets: { name: string; stored: boolean }[] = []
  for (const name of await declaredNames(appId, deps)) {
    secrets.push({ name, stored: await deps.store.has(appSecretRef(appId, name)) })
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({ appId, secrets }, null, 2)}\n`)
  } else if (secrets.length === 0) {
    process.stdout.write(`${appId} declares no secrets.\n`)
  } else {
    for (const s of secrets) process.stdout.write(`${s.name}  ${s.stored ? "stored" : "not stored"}\n`)
  }
}

function usageError(message: string): number {
  process.stderr.write(`agentproto app secret: ${message}\n\n${USAGE}\n`)
  return 2
}

export async function runAppSecret(args: readonly string[], deps?: AppSecretDeps): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        "from-file": { type: "string" },
        replace: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch {
    return usageError("unknown or incomplete option. A value is never passed on the command line.")
  }
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const [verb, appId, name] = positionals
  if (verb !== "set" && verb !== "rm" && verb !== "list") return usageError("expected set, rm or list.")
  if (positionals.length > (verb === "list" ? 2 : 3)) return usageError("too many arguments. A value is never passed on the command line.")
  if (appId === undefined) return usageError("<appId> is required.")
  if (verb !== "list" && name === undefined) return usageError("<NAME> is required.")
  if (verb !== "set" && (values["from-file"] !== undefined || values.replace)) return usageError("--from-file and --replace only go with set.")
  if (verb !== "list" && values.json) return usageError("--json only goes with list.")

  try {
    const d = deps ?? defaultDeps()
    if (verb === "list") await runList(appId, values.json === true, d)
    else if (verb === "rm") await runRm(appId, name!, d)
    else await runSet(appId, name!, { ...(values["from-file"] !== undefined ? { file: values["from-file"] } : {}), replace: values.replace === true }, d)
    return 0
  } catch (err) {
    process.stderr.write(`agentproto app secret ${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}
