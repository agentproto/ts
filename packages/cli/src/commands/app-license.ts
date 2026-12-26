/**
 * `agentproto app license add <appId> [<source>]`, and the license part of
 * `agentproto app install <appId> --license <source>`.
 *
 * The source (an https address, a file, or the entitlement itself) is secret
 * whatever its form: it is never printed, not even in a refusal. Trusting a
 * publisher is the user's act: a typed "yes" at a terminal, or an option that
 * carries the exact fingerprint; never from an agent session.
 */

import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import { createLicenseClient, entitlementText, isCopyableAddress, readEntitlementFile, type LicenseClient, type PaidAppCatalog, type PublisherChallenge } from "@agentproto/runtime/app-license"
import { expandHome } from "./skill-install/pack-resolve.js"
import { pathExists } from "./skill-install/shared.js"
import { installedAppLicense } from "../app-serve.js"
import { plain } from "../util/plain-text.js"
import { readSecretFromStdin } from "./auth.js"

const USAGE = `agentproto app license: record the license of a paid app (experimental)

Usage:
  agentproto app license add <appId> [<source>] [--catalog <url>] [--trust-publisher <fingerprint>]

<source> is one of:
  <file>       a file that holds the entitlement (preferred)
  https://...  the address the publisher gave you
  -            the default: a hidden prompt, or a pipe; takes an address or an
               entitlement
An address or an entitlement typed in the command stays in your shell history
and is briefly visible in the process list; a file or the prompt avoids both.

The catalog that sells the app comes from the catalogs you registered, or from
--catalog; never from the license.

The first time you meet a publisher, or when its keys change, the command shows
the address of its catalog and the fingerprint of its keys, and asks you to type
"yes". Compare the fingerprint with the one the publisher gives. Without a
terminal, pass the exact fingerprint with --trust-publisher. A publisher cannot
be confirmed from an agent session.

Trusting a publisher also adds its catalog to the ones agentproto reads from now
on, for listings and updates.`

export interface LicenseDeps {
  env: NodeJS.ProcessEnv
  out(text: string): void
  err(text: string): void
  /** Whether both input and output are a terminal. */
  interactive(): boolean
  ask(question: string): Promise<string>
  /** A hidden prompt, or the piped input. */
  readInput(): Promise<string>
  client(): LicenseClient
}

const realDeps = (): LicenseDeps => ({
  env: process.env,
  out: t => void process.stdout.write(t),
  err: t => void process.stderr.write(t),
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async question => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(question)
    } finally {
      rl.close()
    }
  },
  readInput: () => readSecretFromStdin("paste the license address or the entitlement"),
  client: () => createLicenseClient(),
})

/** A refusal the user can act on. Its message never holds the source. */
class Refusal extends Error {}

export interface LicenseRequest {
  readonly appId: string
  readonly source: string
  readonly catalog?: string
  readonly trustPublisher?: string
}

async function readSource(source: string, client: LicenseClient, deps: LicenseDeps): Promise<string> {
  const typed = source !== "-"
  const text = (typed ? source : await deps.readInput()).trim()
  if (/^https:\/\//i.test(text)) return client.readAddress(text)
  if (/^http:\/\//i.test(text)) throw new Refusal("the license address must be an https address")
  if (typed && (await pathExists(expandHome(text)))) return readEntitlementFile(expandHome(text))
  const token = entitlementText(text)
  if (token === undefined) {
    throw new Refusal(typed ? "the license is not an https address, an existing file or an entitlement" : "the input is not an https address or an entitlement")
  }
  if (typed) deps.err("agentproto: the entitlement you typed stays in your shell history; a file or the prompt avoids that.\n")
  return token
}

async function findCatalog(request: LicenseRequest, client: LicenseClient): Promise<PaidAppCatalog> {
  if (request.catalog !== undefined) return client.catalogAt(request.catalog, request.appId)
  const [first, ...others] = await client.catalogsSelling(request.appId)
  if (first === undefined) throw new Refusal(`no registered catalog sells ${plain(request.appId)}. Give the address of the publisher's catalog with --catalog.`)
  if (others.length > 0) {
    throw new Refusal(`several catalogs sell ${plain(request.appId)}; choose one with --catalog:\n${[first, ...others].map(c => `  ${plain(c.url)}${isCopyableAddress(c.url) ? "" : "  (do not paste this one in a command: it holds characters a shell could run)"}`).join("\n")}`)
  }
  return first
}

async function confirmPublisher(confirm: PublisherChallenge, request: LicenseRequest, deps: LicenseDeps): Promise<void> {
  const seen = `  catalog:     ${plain(confirm.catalogUrl)}\n  fingerprint: ${confirm.fingerprint}\nTrusting it also adds this catalog to the ones agentproto reads from now on, for listings and updates.\n`
  deps.out(confirm.why === "first-contact" ? `This publisher is new on this machine:\n${seen}` : `The keys of this publisher are not the ones you confirmed:\n${seen}`)
  if ((deps.env.AGENTPROTO_SESSION_ID ?? "") !== "") {
    throw new Refusal("a publisher is confirmed by the user, not from an agent session. Run this command from your own terminal.")
  }
  if (request.trustPublisher !== undefined) {
    if (request.trustPublisher !== confirm.fingerprint) throw new Refusal("--trust-publisher is not the fingerprint of this publisher; nothing was recorded.")
    return
  }
  if (!deps.interactive()) {
    throw new Refusal("the publisher must be confirmed, and there is no terminal to ask. Compare the fingerprint with the one the publisher gives, then pass it with --trust-publisher.")
  }
  const typed = (await deps.ask('Compare the fingerprint with the one the publisher gives. Type "yes" to trust this publisher: ')).trim()
  if (typed !== "yes") throw new Refusal("the publisher was not confirmed; nothing was recorded.")
}

/** Record the license; the catalog it belongs to. Throws with a message fit to print.
 *  `installed`: the license of the installed package, when this installs none. */
export async function recordLicense(request: LicenseRequest, over: Partial<LicenseDeps> = {}, installed?: { readonly editions?: readonly string[] }): Promise<PaidAppCatalog> {
  const deps = { ...realDeps(), ...over }
  const client = deps.client()
  const catalog = await findCatalog(request, client)
  const input = { token: await readSource(request.source, client, deps), appId: request.appId, catalogUrl: catalog.url, ...(installed !== undefined ? { installed } : {}) }
  let accepted = await client.licensing.accept(input)
  if (!accepted.ok && accepted.confirm !== undefined) {
    const { catalogUrl, fingerprint } = accepted.confirm
    await confirmPublisher(accepted.confirm, request, deps)
    // The catalog is read again: keys that changed since they were shown are refused.
    accepted = await client.licensing.accept({ ...input, confirmed: { catalogUrl, fingerprint } })
  }
  if (!accepted.ok) throw new Refusal(`${accepted.refusal.reason} (${accepted.refusal.code})`)
  deps.out(`agentproto: license recorded for ${plain(request.appId)}.\n`)
  return catalog
}

/** The message of a failure, safe to print. */
export const licenseFailure = (err: unknown): string => plain(err instanceof Error ? err.message : "unexpected error")

export async function runAppLicense(args: readonly string[], over: Partial<LicenseDeps> = {}): Promise<number> {
  const deps = { ...realDeps(), ...over }
  const usage = (message: string): number => {
    deps.err(`agentproto app license: ${message}\n\n${USAGE}\n`)
    return 2
  }
  let parsed
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { catalog: { type: "string" }, "trust-publisher": { type: "string" }, help: { type: "boolean", short: "h" } },
    })
  } catch {
    // The parser's message may quote what was typed.
    return usage("unknown or incomplete option.")
  }
  const { values, positionals } = parsed
  if (values.help) {
    deps.out(`${USAGE}\n`)
    return 0
  }
  const [verb, appId, source = "-", ...more] = positionals
  if (verb !== "add") return usage("expected add.")
  if (appId === undefined || !/^@[\w.-]+\/[\w.-]+$/.test(appId)) return usage("<appId> is required, like @acme/reports.")
  if (more.length > 0) return usage("too many arguments.")
  try {
    const catalog = await recordLicense(
      { appId, source, ...(values.catalog !== undefined ? { catalog: values.catalog } : {}), ...(values["trust-publisher"] !== undefined ? { trustPublisher: values["trust-publisher"] } : {}) },
      deps,
      installedAppLicense(appId),
    )
    const refusal = await deps.client().licensing.refusal({ appId, catalogUrl: catalog.url, ...(catalog.package !== undefined ? { version: catalog.package.version } : {}) })
    if (refusal !== undefined) deps.err(`agentproto app license: the version the catalog lists now cannot be installed: ${plain(refusal.reason)}.\n`)
    // Not installed yet, it gets the latest version the license covers.
    if (refusal === undefined || refusal.code === "entitlement-version-not-covered") deps.out(`Install it with: agentproto app install "${appId}"\n`)
    return 0
  } catch (err) {
    deps.err(`agentproto app license: ${licenseFailure(err)}\n`)
    return 1
  }
}
