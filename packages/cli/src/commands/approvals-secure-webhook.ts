/**
 * `agentproto approvals secure-webhook [slug]`
 *
 * Takes over, with the owner's proof, the `telegram` inbound entry of a bot that answers approvals: a new secret, the same webhook address set again with it,
 * and the entry rewritten through the daemon. The address is read back from Telegram and must be this daemon's public one. Nothing secret is printed, nothing
 * pending at Telegram is dropped (an update refused during the swap is delivered again), and a failed step puts the old state back.
 */

import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { loadConfig } from "@agentproto/runtime/config"

import { plain } from "../util/plain-text.js"
import { daemonFetch, discoverDaemon, printNoDaemonError, type DaemonDiscoveryReport } from "./_daemon-helpers.js"

const USAGE = `agentproto approvals secure-webhook — give the Telegram entry that answers approvals a new secret, with the owner's proof

Usage:
  agentproto approvals secure-webhook [slug]

Creates a new secret, reads the webhook address the bot has at Telegram, sets
it again with that secret, and rewrites the entry. Messages waiting at Telegram
are kept. It stops, changing nothing, if the address is empty or is not this
daemon's public one, and puts the old state back if a step is refused. You
confirm by typing the address's host name. The slug is only needed when more
than one entry is waiting, or to run it again on an entry already done. It needs a real terminal and
is refused inside an agent session. No secret is printed.
`

export interface Entry {
  slug: string
  provider: string
  alias: string
  secret?: string
  source?: string
  mode?: string
  enabled?: boolean
  ownerProof?: boolean
}

export interface SecureWebhookDeps {
  env: NodeJS.ProcessEnv
  out(text: string): void
  err(text: string): void
  interactive(): boolean
  ask(question: string): Promise<string>
  /** The bots that answer approvals, and the daemon's public addresses. */
  settings(): Promise<{ bots: string[]; publicUrls: string[] }>
  entries(): Promise<Entry[]>
  token(alias: string): Promise<string | undefined>
  /** One Bot API method. Never throws with the token in the message. */
  telegram(token: string, method: "getWebhookInfo" | "setWebhook", body?: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; description?: string }>
  discover(): Promise<DaemonDiscoveryReport>
  /** `inbound_endpoint_create` on the daemon, signed with the operator credential. `refused`: the daemon answered no; without it, a failure leaves unknown whether it wrote. */
  writeEntry(base: string, token: string | undefined, args: Record<string, unknown>): Promise<{ ok: boolean; refused?: boolean; message?: string }>
}

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"))

const realDeps = (): SecureWebhookDeps => ({
  env: process.env,
  out: t => void process.stdout.write(t),
  err: t => void process.stderr.write(t),
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async question => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try { return await rl.question(question) } finally { rl.close() }
  },
  settings: async () => {
    const config = await loadConfig()
    const extra = (config.approvals as { linkAnswerBots?: unknown } | undefined)?.linkAnswerBots
    const env = (config.daemon as { env?: Record<string, string> } | undefined)?.env
    return {
      bots: [config.approvals?.permissionTelegramAlias ?? "default", ...(Array.isArray(extra) ? extra.filter((a): a is string => typeof a === "string") : [])],
      publicUrls: [env?.AGENTPROTO_PUBLIC_URL, config.ingress?.publicUrl, env?.AGENTPROTO_PUBLIC_HTTP_ORIGIN].filter((u): u is string => typeof u === "string" && u !== ""),
    }
  },
  entries: async () => {
    try { return Object.values((await readJson(join(agentprotoHome(), "inbound-endpoints.json"))) as Record<string, Entry>) } catch { return [] }
  },
  token: async alias => {
    try { return ((await readJson(join(agentprotoHome(), "telegram-bot-creds", `${alias}.json`))) as { token?: string }).token } catch { return undefined }
  },
  telegram: async (token, method, body) => {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(20_000),
      })
      return (await res.json()) as { ok: boolean; result?: unknown; description?: string }
    } catch {
      return { ok: false, description: `Telegram could not be reached (${method})` }
    }
  },
  discover: () => discoverDaemon(),
  writeEntry: async (base, token, args) => {
    const client = new Client({ name: "agentproto-approvals-secure-webhook", version: "1" })
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp?deferred=0`), {
      fetch: (input, init) => daemonFetch(String(input), init),
      ...(token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}),
    })
    try {
      await client.connect(transport)
      const res = (await client.callTool({ name: "inbound_endpoint_create", arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> }
      return res.isError === true ? { ok: false, refused: true, message: (res.content ?? []).map(c => c.text ?? "").join("") } : { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    } finally {
      await client.close().catch(() => undefined)
    }
  },
})

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])
const host = (url: string): string | undefined => {
  try { return new URL(url).host } catch { return undefined }
}

/** This daemon's: https, and exactly one of its public addresses followed by the entry's path, with no query. */
function isOurs(url: string, slug: string, publicUrls: readonly string[]): boolean {
  return url.startsWith("https://") && publicUrls.some(base => url === `${base.replace(/\/+$/, "")}/inbound/${slug}`)
}

export async function runApprovalsSecureWebhook(args: readonly string[], over: Partial<SecureWebhookDeps> = {}): Promise<number> {
  const deps = { ...realDeps(), ...over }
  const fail = (msg: string): number => {
    deps.err(`agentproto approvals secure-webhook: ${plain(msg)}\n`)
    return 2
  }
  if (args.includes("--help") || args.includes("-h")) {
    deps.out(USAGE)
    return 0
  }
  const flags = args.filter(a => a.startsWith("-"))
  if (flags.length > 0 || args.length > 1) return fail(`give at most one slug, and no option.\n\n${USAGE}`)
  if ((deps.env.AGENTPROTO_SESSION_ID ?? "") !== "") return fail("this command is for the operator and is refused inside an agent session. Run it from your own terminal.")
  if (!deps.interactive()) return fail("this command needs a real terminal: it asks you at the keyboard.")

  const { bots, publicUrls } = await deps.settings()
  const waiting = (await deps.entries()).filter(e => e.provider === "telegram" && bots.includes(e.alias) && (args[0] === undefined ? !e.ownerProof : e.slug === args[0]))
  const [entry, ...more] = waiting
  if (!entry) {
    deps.out(`Nothing to do: no ${args[0] === undefined ? "" : "such "}Telegram entry of an approval bot is waiting for the owner's proof.${args[0] === undefined ? " To renew one that has it, give its slug." : ""}\n`)
    return 0
  }
  if (more.length > 0) return fail(`several entries are waiting, run it once for each: ${waiting.map(e => e.slug).join(", ")}.`)
  const oldSecret = entry.secret
  if (!oldSecret) return fail(`the entry "${entry.slug}" has no secret, so there is no earlier state to put back.`)
  const botToken = await deps.token(entry.alias)
  if (!botToken) return fail(`no token is stored for bot "${entry.alias}".`)
  const report = await deps.discover()
  const endpoint = report.found
  if (!endpoint) {
    printNoDaemonError(report, "agentproto approvals secure-webhook", deps.err)
    return 2
  }
  const base = new URL(endpoint.url)
  if (!LOOPBACK.has(base.hostname)) return fail("run this on the machine the daemon runs on, at its local address.")

  const webhook = async (): Promise<{ url?: string; max_connections?: number; allowed_updates?: string[]; has_custom_certificate?: boolean } | undefined> => {
    const res = await deps.telegram(botToken, "getWebhookInfo")
    return res.ok ? ((res.result ?? {}) as { url?: string }) : undefined
  }
  const info = await webhook()
  if (!info) return fail("Telegram did not give the webhook's address. Nothing was changed.")
  const url = info.url ?? ""
  if (url === "") return fail(`bot "${entry.alias}" has no webhook set at Telegram. Nothing was changed.`)
  if (!isOurs(url, entry.slug, publicUrls)) {
    return fail(`the webhook of bot "${entry.alias}" points to ${host(url) ?? "an unreadable address"}, which is not this daemon's public address for "${entry.slug}". Nothing was changed.`)
  }
  if (info.has_custom_certificate) return fail("the webhook uses its own certificate, which this command cannot set again. Nothing was changed.")

  deps.out(`Entry "${plain(entry.slug)}", bot "${plain(entry.alias)}", webhook on ${plain(host(url)!)}.\nA new secret will be set at Telegram and on the entry. Waiting messages are kept.\n`)
  const address = host(url)!
  if ((await deps.ask(`${plain(address)} must be your own address. Type it to go on: `)).trim() !== address) {
    deps.out("Nothing was changed.\n")
    return 0
  }

  // No `drop_pending_updates`: what Telegram holds, or gets refused during the swap, is delivered again.
  const set = (secret: string) =>
    deps.telegram(botToken, "setWebhook", {
      url,
      secret_token: secret,
      ...(info.max_connections ? { max_connections: info.max_connections } : {}),
      ...(info.allowed_updates ? { allowed_updates: info.allowed_updates } : {}),
    })
  const putBack = async (why: string): Promise<number> => {
    const restored = (await set(oldSecret)).ok
    return fail(
      restored
        ? `${why} The old secret was set again at Telegram: nothing changed.`
        : `${why} The old secret could not be set again at Telegram. Messages are waiting there, not lost: run the command again.`,
    )
  }

  const secret = randomBytes(32).toString("hex")
  const applied = await set(secret)
  if (!applied.ok) return putBack(`Telegram did not take the new secret (${applied.description ?? "no reason given"}).`)
  if ((await webhook())?.url !== url) return putBack("The webhook's address could not be checked afterwards.")
  const definition = {
    slug: entry.slug,
    provider: entry.provider,
    alias: entry.alias,
    ...(entry.source ? { source: entry.source } : {}),
    ...(entry.mode ? { mode: entry.mode } : {}),
    ...(entry.enabled === undefined ? {} : { enabled: entry.enabled }),
    secret,
  }
  let written = await deps.writeEntry(base.origin, endpoint.token, definition)
  // No answer is not a no: ask once more with the same secret. A refusal of that second try does not tell what the first one did.
  if (!written.ok && !written.refused) {
    const again = await deps.writeEntry(base.origin, endpoint.token, definition)
    if (again.ok) written = again
  }
  const reason = (written.message ?? "no reason given").split(secret).join("<secret>")
  if (!written.ok && written.refused) return putBack(`The daemon did not rewrite the entry (${reason}).`)
  // Unknown: putting the old secret back could cut Telegram off from an entry already rewritten.
  if (!written.ok) {
    return fail(
      `The daemon did not answer (${reason}): the entry may or may not have been rewritten. Telegram keeps the new secret and holds what it cannot deliver. ` +
        `Run \`agentproto approvals secure-webhook ${entry.slug}\` again.`,
    )
  }
  deps.out(`Done: "${plain(entry.slug)}" now answers with a secret set with your proof.\n`)
  return 0
}
