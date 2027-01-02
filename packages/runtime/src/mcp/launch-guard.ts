/**
 * Which MCP servers the daemon starts on its own.
 *
 * A stdio server is a command the daemon runs on the host, so the daemon starts
 * one only when it has it on record (`mcp-launch-approvals.json`). A record is
 * written in three ways:
 *
 *   - once, the first time: the stdio imports in place and the servers from the
 *     owner's Claude Code (`claude-code`) and Codex (`codex`) harness configs
 *     under `$HOME` (the only sources counted for launch approval; never a
 *     workspace or project file, and no other discovered source is read at boot).
 *     Only stored copies, and no environment that changes what runs.
 *     Their names are logged;
 *   - by an import made with the operator's proof, outside a workflow step and
 *     not from an app's page;
 *   - by the owner's yes, asked through the call gate. Only the owner answers.
 *     That yes is also bound to the content of the command file and of every
 *     file argument: a changed file is asked again.
 *
 * The card shows the whole start: command, args, cwd and environment, a secret
 * value marked hidden; a start too long to show whole is refused. A message
 * channel only links to the approval page. Nobody is offered a card that would
 * hide the value of a variable that changes what runs ({@link isLoaderEnv}).
 * Only the operator is offered one that shows such a variable, that hides a
 * secret-looking value under an ordinary name, or whose command line reads a
 * hidden value back (the card names it). Once on record a server is started for
 * anyone, like any other; the files such a variable names are not bound, so a
 * later change to them asks nothing.
 *
 * An http/sse server the daemon opens that points at the daemon itself (from an
 * import or from a config file; a session's own mount apart) is reached only for
 * a call that carries the operator's proof or comes from a paired device: the
 * daemon never gives a caller more than it has by calling itself.
 *
 * Limits: the content binding covers the files named on the command line, not
 * what they load in turn, and not a runtime found by name on the `PATH` (a
 * native executable such as `node`), so that upgrading it asks nothing. A
 * program of the same operating-system user that is not confined can write the
 * record itself.
 */

import { createHash, randomUUID } from "node:crypto"
import { lookup } from "node:dns/promises"
import { promises as fs } from "node:fs"
import { hostname, networkInterfaces } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"

import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"

import { agentprotoHome } from "../agentproto-home.js"
import type { CallGate } from "../approvals/call-gate/gate.js"
import { defaultApprovalsHomeDir } from "../approvals/store.js"
import type { GateCall } from "../approvals/call-gate/types.js"
import { inAppCall } from "../operator-proof/app-call.js"
import { inRunStep } from "../orchestration/run-launchers-context.js"
import { currentCallerProof } from "../operator-proof/context.js"
import { nativeTarget } from "../permissions/target-id.js"
import { isSensitiveKey } from "../approvals/masked-preview.js"
import { maskSecrets } from "../approvals/mask-secrets.js"
import { expandEnvPlaceholders, mcpConfigKey, type LaunchGuard, type McpConnectionConfig } from "./client-pool.js"
import { programEnvOf } from "./program-env.js"
import { getMcpCredentialDeps } from "./credential-deps.js"
import { discoverMcps } from "./discovery.js"
import { resolveImportConnection } from "./import-resolve.js"
import { isLiteralSecretValue, loadImportedMcps, mcpSecretRef, type ImportedMcpEntry } from "./imports.js"
import { isLoaderEnv } from "./loader-env.js"
import { importIdentity, serverIdentity } from "./server-identity.js"

export const LAUNCH_APPROVALS_FILE = "mcp-launch-approvals.json"
const TARGET = "mcp_server_start"
/** Marks the cards this guard writes: no caller can set the source of a request. */
const CARD_SOURCE = { type: "host", id: "mcp-launch", verified: true } as const
/** Each line of the card, and all of them together, stay under what the approval page and the approval card keep whole. */
const CARD_LINE_CHARS = 480
const CARD_TOTAL_CHARS = 1500

interface LaunchFile {
  path: string
  sha256: string
}

interface Approval {
  digest: string
  label: string
  at: string
  /** Set by the owner's yes: what the files held then. Absent: the launch is bound as written only. */
  files?: LaunchFile[]
  /** The import this acceptance was written for, and the server identity it held then: an import accepted once keeps
   *  starting without a new question while that identity holds. Read from the daemon's own record, never from the store. */
  importId?: string
  identity?: string
}

export interface LaunchGuardOptions {
  /** The call gate the owner is asked through. */
  gate: CallGate
  /** The daemon's own `/mcp` URL. */
  daemonMcpUrl?: string
  /** Set by a gateway that keeps nothing (its own temporary directory): the record lives there. Unset: the daemon's home. */
  stateDir?: string
  /** Set by a gateway that keeps nothing: nobody can answer a card it opened, so an unrecorded start is refused
   *  outright instead of being left waiting on a question that has no answer. */
  ephemeral?: boolean
  log?: (line: string) => void
}

/** A workflow step and an app's page act for themselves, whatever proof carries the request. */
const actsForItself = (): boolean => inRunStep() || inAppCall()

/** Is this start the operator's own act? */
const startsAsOperator = (): boolean => !actsForItself() && currentCallerProof()?.kind === "operator"

/** May this call reach the daemon through a server that is the daemon itself? */
const reachesAsOwner = (): boolean => !actsForItself() && ["operator", "paired"].includes(currentCallerProof()?.kind ?? "")

/** Text as the card can show it: nothing invisible, nothing that reads as another line. */
const visible = (text: string): string => text.replace(/[\p{C}\p{Z}]/gu, c => (c === " " ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`))
const word = (text: string): string => (/^[\w@%+=:,./-]+$/.test(text) ? text : visible(JSON.stringify(text)))
/** Hidden whole on a card: a value named like a secret, or looking like one. */
const isHidden = (name: string, value: string): boolean => isSensitiveKey(name) || maskSecrets(value) !== value

/**
 * The hidden variables the command line reads back. A help, not a guarantee: a
 * command can read a variable in more ways than these spellings.
 */
function readHidden(c: McpConnectionConfig): string[] {
  const line = [c.command ?? "", ...(c.args ?? [])].join(" ")
  return Object.entries(c.env ?? {}).filter(([name, value]) => {
    if (!isHidden(name, value)) return false
    const env = "(?:[Ee][Nn][Vv]|environ)"
    const spelled = [
      "\\$\\{?", // $X, ${X}
      "%", // %X%
      "\\$\\{?[Ee][Nn][Vv]:", // $env:X
      "\\bprintenv\\s+",
      `${env}\\??\\.`, // env.X, env?.X
      `${env}(?:\\??\\.get)?(?:\\?\\.)?\\s*[\\[(]\\s*["'\`]`, // env["X"], environ.get( 'X' )
    ]
    return new RegExp(`(?:${spelled.join("|")})${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`).test(line)
  }).map(([name]) => name)
}

/**
 * Why no card is offered for this environment, or undefined. A loader variable
 * whose value the card would hide refuses everyone. Only the operator is offered
 * a card for a loader variable it shows, for a secret-looking value under an
 * ordinary name, or for a command line that reads a hidden value back.
 */
function unshowableEnv(c: McpConnectionConfig, operator: boolean): string | undefined {
  const read = operator ? [] : readHidden(c)
  for (const [name, value] of Object.entries(c.env ?? {})) {
    const hidden = isHidden(name, value)
    if (isLoaderEnv(name) && (hidden || !operator)) return `its environment sets ${name}, which changes what runs${hidden ? ", and an approval card cannot show its value" : ""}`
    if (operator) continue
    if (hidden && !isSensitiveKey(name)) return `the value of ${name} looks like a secret, so an approval card cannot show it`
    if (read.includes(name)) return `its command line reads ${name}, whose value is hidden on an approval card`
  }
  return undefined
}

/** Is a file of the program this start runs left out of what the yes is bound to? */
function runsUnbound(c: McpConnectionConfig, files: readonly LaunchFile[]): boolean {
  const args = c.args ?? []
  const first = args.find(a => !a.startsWith("-"))
  if (args.includes("-m")) return true
  if (first === undefined) return !/[/\\]/.test(c.command ?? "")
  const path = resolve(c.cwd ?? process.cwd(), first)
  return !files.some(f => f.path === path)
}

/** What the card shows: the whole start, or nothing is asked. */
function cardOf(config: McpConnectionConfig, label: string, files: readonly LaunchFile[]): Record<string, string> {
  const env = Object.entries(config.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const read = readHidden(config)
  const others = env.some(([name, value]) => isHidden(name, value) && !read.includes(name))
  const hiddenValues = [
    ...read.map(name => `${visible(name)} is hidden, and the command reads it.`),
    ...(others ? [`${read.length ? "Other values" : "A value"} marked (hidden) is not shown here.`] : []),
  ].join(" ")
  const card = {
    server: visible(label),
    command: [config.command ?? "", ...(config.args ?? [])].map(word).join(" "),
    ...(config.cwd !== undefined ? { folder: word(config.cwd) } : {}),
    ...(env.length ? { environment: env.map(([name, value]) => `${word(name)}=${isHidden(name, value) ? "(hidden)" : word(value)}`).join(" ") } : {}),
    ...(hiddenValues ? { hiddenValues } : {}),
    // The same decision `openMcpClient` takes: an unmarked config gets the declared environment.
    receives: programEnvOf(config) === "inherited" ? "the daemon's whole environment" : "a basic environment and the variables this entry declares",
  }
  const lines = Object.values(card)
  if (lines.some(t => t.length > CARD_LINE_CHARS) || lines.join("").length > CARD_TOTAL_CHARS) {
    throw new Error(`${label}: this command is too long to show whole on an approval card; import it yourself from your own terminal.`)
  }
  return {
    ...card,
    ...(runsUnbound(config, files) ? { laterChanges: "Later changes of the files this program runs or loads will not be asked again." } : {}),
  }
}

/**
 * What a record is bound to. The basic environment has its own digest: a yes given on a card that says
 * "basic" never starts the same command with the daemon's whole environment.
 */
const digestOf = (c: McpConnectionConfig): string => `${launchKey(c)}${programEnvOf(c) === "inherited" ? "" : ":declared"}`

const launchKey = (c: McpConnectionConfig): string =>
  mcpConfigKey({
    type: "stdio",
    command: c.command,
    ...(c.args?.length ? { args: c.args } : {}),
    ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
    ...(c.env && Object.keys(c.env).length ? { env: c.env } : {}),
  })

async function fileHash(path: string): Promise<LaunchFile | undefined> {
  try {
    if (!(await fs.stat(path)).isFile()) return undefined
    return { path, sha256: createHash("sha256").update(await fs.readFile(path)).digest("hex") }
  } catch {
    return undefined
  }
}

/** ELF, Mach-O (both byte orders, universal) and PE. */
const NATIVE_MAGIC = ["7f454c46", "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe"]

async function isNativeExecutable(path: string): Promise<boolean> {
  const handle = await fs.open(path, "r")
  try {
    const head = Buffer.alloc(4)
    await handle.read(head, 0, 4, 0)
    return NATIVE_MAGIC.includes(head.toString("hex")) || head.toString("latin1", 0, 2) === "MZ"
  } finally {
    await handle.close()
  }
}

/** The command file as the spawn would find it (unless it is a native runtime named without a path), then every argument that names a file. */
async function launchFiles(c: McpConnectionConfig): Promise<LaunchFile[]> {
  const command = c.command ?? ""
  const cwd = c.cwd ?? process.cwd()
  const path = expandEnvPlaceholders(c.env ?? {}).PATH ?? process.env.PATH ?? ""
  const byName = !command.includes("/") && !command.includes("\\")
  const candidates = byName ? path.split(delimiter).map(dir => resolve(cwd, dir, command)) : [resolve(cwd, command)]
  let found: LaunchFile | undefined
  for (const candidate of candidates) {
    found = await fileHash(candidate)
    if (found) break
  }
  if (!found) throw new Error(`command "${command}" was not found, so it cannot be approved`)
  // A `PATH` set by the server itself picks the binary, so it is bound then.
  const runtime = byName && c.env?.PATH === undefined && (await isNativeExecutable(found.path))
  const files = runtime ? [] : [found]
  for (const arg of c.args ?? []) {
    const value = arg.startsWith("-") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg
    const file = value ? await fileHash(resolve(cwd, value)) : undefined
    if (file) files.push(file)
  }
  return files
}

const sameFiles = (a: readonly LaunchFile[], b: readonly LaunchFile[]): boolean =>
  a.length === b.length && a.every((f, i) => f.path === b[i]?.path && f.sha256 === b[i]?.sha256)

/** The connection a stored entry describes, secrets included, without re-reading its source. */
async function storedConnection(entry: ImportedMcpEntry): Promise<McpConnectionConfig> {
  return (await resolveImportConnection({ ...entry, resolve: "snapshot" }, getMcpCredentialDeps())).config
}

/**
 * What the daemon writes beside an acceptance it made for an import: the import, and the identity of the connection that
 * was ACCEPTED (`config`, what the card showed), never of what its source reads at that moment. A literal the import is
 * about to move to the secret store enters as the reference it will get.
 */
function acceptanceOf(entry: ImportedMcpEntry, config: McpConnectionConfig): { importId: string; identity?: string } {
  const env = { ...(entry.secretRefs?.env ?? {}) }
  if (getMcpCredentialDeps().storeMcpSecret) {
    for (const [name, value] of Object.entries(entry.snapshot.env ?? {})) if (isLiteralSecretValue(value)) env[name] ??= mcpSecretRef(entry.id, "env", name)
  }
  const identity = serverIdentity(config, { secretRefs: { ...entry.secretRefs, env } })
  return { importId: entry.id, ...(identity !== undefined ? { identity } : {}) }
}

/** Does every value a reference fills come from the secret store? A reference enters the identity as itself, so a value from anywhere else would go unseen. */
async function refsHold(config: McpConnectionConfig, entry: ImportedMcpEntry): Promise<boolean> {
  const read = getMcpCredentialDeps().resolveMcpSecret
  const refs = Object.entries(entry.secretRefs?.env ?? {})
  // References with no way to resolve them hold nothing: the values cannot be checked, so the start is not covered.
  if (read === undefined) return refs.length === 0
  for (const [name, ref] of refs) {
    const value = await read(ref).catch(() => undefined)
    if (value === undefined || value !== config.env?.[name]) return false
  }
  return true
}

/**
 * Is this the operator's own bridge (`agentproto mcp-bridge`)? Read off the
 * command line, so a wrapper that hides the word is not recognised: the marker
 * in the child's environment is what stops it from signing.
 */
const isOperatorBridge = (c: McpConnectionConfig): boolean =>
  /(^|[\s'"/\\])mcp-bridge($|[\s'";])/.test([c.command, ...(c.args ?? [])].join(" "))

/** The stdio launches in place today: the imports, then the owner's own harness configs. */
async function launchesInPlace(): Promise<Array<{ label: string; config: McpConnectionConfig; entry?: ImportedMcpEntry }>> {
  const imports = (await loadImportedMcps()).imports.filter(e => e.snapshot.type === "stdio")
  // A workspace file is one a session can write: it is never taken as accepted.
  // Only claude-code and codex count as harness launch approval (see source definition).
  const own = (await discoverMcps({ launchApprovalOnly: true }))
    .filter(m => m.type === "stdio" && m.source !== "workspace")
    .map(m => ({ id: m.id, alias: m.name, addedAt: "", snapshot: m }))
  const out: Array<{ label: string; config: McpConnectionConfig; entry?: ImportedMcpEntry }> = []
  for (const [kind, entries] of [["import", imports], ["harness config", own]] as const) {
    for (const entry of entries) {
      try {
        // The first record takes what was imported, not what a source reads today.
        const stored = await storedConnection(entry)
        if (kind === "harness config" && isOperatorBridge(stored)) continue
        out.push({ label: `${kind} "${entry.alias}"`, config: stored, ...(kind === "import" ? { entry } : {}) })
      } catch {
        // An entry that cannot be read now is asked about when it starts.
      }
    }
  }
  return out
}

export function createLaunchGuard(opts: LaunchGuardOptions): LaunchGuard {
  const ledgerPath = (): string => join(opts.stateDir ?? agentprotoHome(), LAUNCH_APPROVALS_FILE)
  const asking = new Map<string, Promise<void>>()
  let writing: Promise<unknown> = Promise.resolve()

  const log = opts.log ?? ((line: string) => console.warn(line))
  // Kept apart from the record, so that removing the record does not look like a first start.
  const seededNote = (): string => join(opts.stateDir ?? defaultApprovalsHomeDir(), "mcp-launch-seeded")

  async function load(): Promise<Approval[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(ledgerPath(), "utf8")) as { approved?: Approval[] }
      return Array.isArray(parsed.approved) ? parsed.approved : []
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`[mcp-launch] ${LAUNCH_APPROVALS_FILE} could not be read: every server start is asked again`)
      return []
    }
  }

  function update(change: (all: Approval[]) => Approval[]): Promise<void> {
    const next = writing.then(async () => {
      const path = ledgerPath()
      const approved = change(await load())
      await fs.mkdir(dirname(path), { recursive: true })
      const tmp = `${path}.tmp.${randomUUID()}`
      await fs.writeFile(tmp, `${JSON.stringify({ version: 1, approved }, null, 2)}\n`, { mode: 0o600, flag: "wx" })
      await fs.rename(tmp, path)
    })
    writing = next.catch(() => {})
    return next
  }

  async function askOwner(config: McpConnectionConfig, label: string, accepted?: { importId: string; identity?: string }): Promise<void> {
    const files = await launchFiles(config)
    const card = cardOf(config, label, files)
    const shown = {
      server: label,
      command: config.command ?? "",
      args: config.args ?? [],
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      envNames: Object.keys(config.env ?? {}).sort(),
    }
    const digest = digestOf(config)
    // The files are part of what is approved: a changed one is a new question.
    const payload = { ...shown, launch: digest, files }
    const proof = currentCallerProof()
    const sessionId = proof?.kind === "session" ? proof.sessionId : undefined
    const claimed = proof?.kind === "claim" ? proof.claimedSessionId : undefined
    const call: GateCall = {
      site: "daemon",
      target: nativeTarget(TARGET),
      payload,
      declaredDefault: "auto",
      alwaysAsk: true,
      input: card,
      noException: true,
      pageOnly: true,
      acceptApproval: a => a.class === "ordinary" && a.control === "host" && a.source?.type === CARD_SOURCE.type && a.source.id === CARD_SOURCE.id,
      ...(sessionId !== undefined ? { sessionId } : { unidentified: claimed ?? "unproved-caller" }),
    }
    const g = await opts.gate.check(call)
    if (g.kind === "refuse") throw new Error(g.refusal.message)
    if (g.kind === "approved") opts.gate.consume(g.id, sessionId ?? call.unidentified, payload)
    else if (g.kind === "ask") {
      // Only the owner answers, whatever a written rule delegates elsewhere. No reuse: the card waited on is one written here.
      const open = { facts: { ...g.open.facts, source: CARD_SOURCE, responders: [{ who: "owner" as const }] }, intake: { ...g.open.intake, reuse: false } }
      const held = await opts.gate.hold(call, { ...g, open })
      if (!held.allow) throw new Error(held.reason)
    } else throw new Error(`${label}: starting it needs the owner's yes and none could be asked; nothing was run.`)
    // What was accepted is what gets started: a file that moved while the card was open is a refusal.
    if (!sameFiles(files, await launchFiles(config))) throw new Error(`${label}: a file of this command changed while it was being approved; nothing was run.`)
    await update(all => [...all.filter(a => a.digest !== digest), { digest, label, at: new Date().toISOString(), files, ...(accepted ?? {}) }])
  }

  function ask(config: McpConnectionConfig, label: string, accepted?: { importId: string; identity?: string }): Promise<void> {
    // Checked for each caller, so that joining a card already open grants nothing. Read BEFORE the throwaway rule: a
    // server whose environment would change what runs is refused for that reason on any gateway, and naming the real
    // reason is what lets the reader fix it.
    const why = unshowableEnv(config, startsAsOperator())
    if (why !== undefined) return Promise.reject(new Error(`${label}: ${why}; nothing was run.`))
    // A gateway that keeps nothing has no one to ask: its card would outlive the process, and the request behind it
    // would not. Refused here, clearly, rather than left waiting.
    if (opts.ephemeral === true) {
      return Promise.reject(new Error(`${label}: this gateway keeps nothing, so a start cannot be approved here; nothing was run.`))
    }
    const digest = digestOf(config)
    let pending = asking.get(digest)
    if (!pending) {
      pending = askOwner(config, label, accepted).finally(() => asking.delete(digest))
      asking.set(digest, pending)
    }
    return pending
  }

  /**
   * The record that already covers this start, if any: the same connection as before, or an import the daemon itself
   * accepted whose identity still holds. The store is never evidence on its own — what counts is the identity written in
   * this record, recomputed from the entry as it is now AND from the connection this start asks for. A command, an
   * argument, a folder or a reference that moved changes it; a rotated secret does not, since a reference enters the
   * identity as itself rather than as the value it names.
   */
  async function recordFor(config: McpConnectionConfig): Promise<Approval | undefined> {
    const all = await load()
    const byDigest = all.find(a => a.digest === digestOf(config))
    if (byDigest) return byDigest
    const accepted = all.filter(a => a.importId !== undefined && a.identity !== undefined)
    if (accepted.length === 0) return undefined
    const entries = new Map((await loadImportedMcps()).imports.map(entry => [entry.id, entry]))
    for (const record of accepted) {
      // The identity does not say which environment was announced: a yes for the basic one stays basic.
      if (record.digest.endsWith(":declared") && programEnvOf(config) === "inherited") continue
      const entry = entries.get(record.importId!)
      if (entry === undefined || entry.snapshot.type !== "stdio") continue
      if ((await importIdentity(entry)) !== record.identity) continue
      if (serverIdentity(config, entry) !== record.identity) continue
      if (!(await refsHold(config, entry))) continue
      return record
    }
    return undefined
  }

  /** Is this launch on record, its bound files unchanged? */
  async function onRecord(config: McpConnectionConfig): Promise<boolean> {
    // A yes for the whole environment covers the basic one, not the other way round.
    const digests = [digestOf(config), launchKey(config)]
    let records = (await load()).filter(a => digests.includes(a.digest))
    if (records.length === 0) {
      const record = await recordFor(config)
      records = record ? [record] : []
    }
    for (const record of records) {
      if (record.files === undefined || sameFiles(record.files, await launchFiles(config))) return true
    }
    return false
  }

  /** A launch once bound to file content keeps that binding: an import never loosens a yes, so a changed or missing file is asked at the next start. */
  async function recordAsWritten(config: McpConnectionConfig, label: string, accepted?: { importId: string; identity?: string }): Promise<void> {
    const digest = digestOf(config)
    // Bound under either environment, whichever of the two is written now.
    const key = launchKey(config)
    const files = (await load()).find(a => [key, `${key}:declared`].includes(a.digest) && a.files !== undefined)?.files
    await update(all => [...all.filter(a => a.digest !== digest), { digest, label, at: new Date().toISOString(), ...(files ? { files } : {}), ...(accepted ?? {}) }])
  }

  /** Once ever: what is in place becomes the first record. A record that goes missing later is not rebuilt. */
  async function seed(): Promise<void> {
    const exists = (path: string): Promise<boolean> => fs.access(path).then(() => true, () => false)
    if ((await exists(seededNote())) || (await exists(ledgerPath()))) return
    await fs.mkdir(dirname(seededNote()), { recursive: true })
    await fs.writeFile(seededNote(), `${new Date().toISOString()}\n`, { mode: 0o600 })
    const inPlace = await launchesInPlace()
    // An environment that changes what runs is never recorded unasked.
    const loads = (c: McpConnectionConfig): string | undefined => Object.keys(c.env ?? {}).find(isLoaderEnv)
    for (const line of new Set(inPlace.flatMap(f => (loads(f.config) === undefined ? [] : [`${f.label} (sets ${loads(f.config)})`])))) {
      log(`[mcp-launch] not accepted on its own, its environment changes what runs; import it yourself to use it: ${line}`)
    }
    const found = inPlace.filter(f => loads(f.config) === undefined)
    const records: Approval[] = []
    for (const f of found) {
      const accepted = f.entry === undefined ? undefined : acceptanceOf(f.entry, f.config)
      records.push({ digest: digestOf(f.config), label: f.label, at: new Date().toISOString(), ...(accepted ?? {}) })
    }
    await update(() => [...new Map(records.map(r => [r.digest, r])).values()])
    if (found.length > 0) log(`[mcp-launch] stdio servers already in place, accepted without asking; review them: ${[...new Set(found.map(f => f.label))].join(", ")}`)
  }

  const seeded = seed().catch(err => log(`[mcp-launch] the first record could not be written: ${err instanceof Error ? err.message : String(err)}`))

  return {
    async admitStart(config, label) {
      await seeded
      if (!(await onRecord(config))) await ask(config, label)
    },

    async admitImport(entry) {
      if (entry.snapshot.type !== "stdio") return
      await seeded
      const config = await storedConnection(entry)
      const label = `import "${entry.alias}"`
      const accepted = acceptanceOf(entry, config)
      if (startsAsOperator()) return recordAsWritten(config, label, accepted)
      if (isOperatorBridge(config)) throw new Error(`${label}: only the operator's own tools import the operator bridge.`)
      if (!(await onRecord(config))) await ask(config, label, accepted)
    },

    guardFetch(base) {
      const port = portOf(opts.daemonMcpUrl)
      if (port === undefined) return base
      // Redirects are the SDK's: it follows them within the origin only, calling this again for each hop.
      return async (url, init) => {
        if (!reachesAsOwner() && (await pointsHere(new URL(url), port))) {
          throw new Error("this server is the daemon itself: only the owner's own tools or a paired device reach it this way")
        }
        return base(url, { ...init, redirect: "manual" })
      }
    },
  }
}

function portOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  const u = new URL(url)
  return u.port || (u.protocol === "https:" ? "443" : "80")
}

/** Does this URL reach the daemon: its port, on any name or address of this machine? */
async function pointsHere(url: URL, port: string): Promise<boolean> {
  if ((url.port || (url.protocol === "https:" ? "443" : "80")) !== port) return false
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const own = new Set<string>(["0.0.0.0", "::", "::1"])
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) own.add(i.address.toLowerCase())
  const isOwn = (address: string): boolean => {
    const a = address
      .toLowerCase()
      .replace(/^::ffff:/, "")
      .replace(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/, (_m, hi: string, lo: string) => [hi, lo].flatMap(g => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]).join("."))
    return own.has(a) || a.startsWith("127.")
  }
  if (host === "localhost" || host.endsWith(".localhost") || host === hostname().toLowerCase() || isOwn(host)) return true
  const addresses = await lookup(host, { all: true }).catch(() => [])
  return addresses.some(a => isOwn(a.address))
}
