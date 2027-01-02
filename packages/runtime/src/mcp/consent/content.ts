/**
 * A proposed MCP import, from the request body to the canonical content: the only thing that is shown to
 * the owner and hashed. Everything that cannot be shown as it is gets refused here; nothing is rewritten,
 * launched or contacted. The body carries names of variables and headers, never a value.
 *
 * A refusal never repeats what was sent: it may be a secret.
 */

import { createHash } from "node:crypto"
import { constants, promises as fs } from "node:fs"
import { basename, delimiter, isAbsolute, join, resolve } from "node:path"

import { hiddenCharIn } from "../../approvals/rules-change/hidden-chars.js"
import { SECRET_NAME, SECRET_SHAPE, isSecretPlaceholder, urlHoldsSecret } from "../secret-detection.js"

export const MCP_IMPORT_CONTENT_VERSION = 1
/** A local command is a path; one longer than this refuses the action rather than being cut on a card. */
export const MCP_IMPORT_COMMAND_MAX = 500

interface CommonContent {
  v: typeof MCP_IMPORT_CONTENT_VERSION
  alias: string
  /** `null`: no allow list, every tool. An empty list: no tool. */
  allowTools: readonly string[] | null
  envNames: readonly string[]
  headerNames: readonly string[]
  readOnly: boolean
}

export type McpImportContent = CommonContent &
  ({ transport: "http" | "sse"; url: string } | { transport: "stdio"; command: string; args: readonly string[] })

export class ProposalRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

function refuse(code: string, message: string): never {
  throw new ProposalRefused(code, message)
}

const FIELDS = new Set(["url", "command", "args", "alias", "transport", "allowTools", "envNames", "headerNames", "readOnly"])
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
const TOOL_NAME = /^[A-Za-z0-9_.*:/-]{1,128}$/
/** Right-to-left scripts reorder a line on screen without any control character. */
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^/\s?#]*@/i
const AUTH_HEADER = /(authorization|api[-_]?key|token|secret)\s*[:=]\s*(?!\$\{)\S/i
/** An option that names where a secret is, or a limit, not the secret itself. */
const NOT_THE_VALUE = /(file|path|dir|env|name|url|max|limit|ttl|type)$/i

function assertReadable(text: string): string {
  const hidden = hiddenCharIn(text)
  if (hidden !== undefined) refuse("hidden_character", `a field holds a character that does not show on a screen (${hidden})`)
  if (RIGHT_TO_LEFT.test(text)) refuse("bidirectional_text", "a field holds right-to-left text, which can reorder what is shown")
  return text
}

const secretValue = (): never => refuse("secret_value", "a field looks like it holds a secret value: send names only, never values")

function assertNoSecretInText(text: string): void {
  if (SECRET_SHAPE.test(text) || URL_PASSWORD.test(text) || AUTH_HEADER.test(text)) secretValue()
}

function assertNoSecretInArgs(args: readonly string[]): void {
  args.forEach((arg, i) => {
    assertNoSecretInText(arg)
    const pair = /^-{0,2}([A-Za-z0-9_-]+)=(.*)$/s.exec(arg)
    const value = pair ? pair[2]! : arg
    if (SECRET_SHAPE.test(value)) secretValue()
    if (pair && SECRET_NAME.test(pair[1]!) && !NOT_THE_VALUE.test(pair[1]!) && value && !isSecretPlaceholder(value)) secretValue()
    if (!pair && arg.startsWith("-") && SECRET_NAME.test(arg) && !NOT_THE_VALUE.test(arg)) {
      const next = args[i + 1]
      if (next !== undefined && !next.startsWith("-") && !isSecretPlaceholder(next)) secretValue()
    }
    if (/^https?:\/\//i.test(arg) && URL.canParse(arg) && urlHoldsSecret(new URL(arg))) secretValue()
  })
}

/**
 * The address is kept only when it is written exactly as it will be used: any rewrite the URL parser
 * would do (a number read as an IP, dot segments, backslashes, a default port, an upper-case or
 * non-ASCII host) is a refusal, not a silent correction.
 */
function checkUrl(raw: string): string {
  assertReadable(raw)
  if (!URL.canParse(raw)) refuse("invalid_url", "url is not a valid address")
  const url = new URL(raw)
  if (url.protocol !== "http:" && url.protocol !== "https:") refuse("invalid_url", "url must be http or https")
  if (url.username || url.password || URL_PASSWORD.test(raw)) refuse("misleading_address", "url must not embed credentials")
  if (raw !== url.href && !(url.pathname === "/" && !url.search && `${raw}/` === url.href)) {
    refuse("misleading_address", "url is not written the way it will be used (host, port or path would change): send its normalised form")
  }
  if (url.hash) refuse("misleading_address", "url must not carry a fragment")
  if (url.hostname.endsWith(".")) refuse("misleading_address", "the host must not end with a dot")
  if (url.hostname.split(".").some(label => label.startsWith("xn--"))) {
    refuse("misleading_address", "an internationalised host can read like another one: it is not accepted")
  }
  if (urlHoldsSecret(url) || url.pathname.split("/").some(part => SECRET_SHAPE.test(part))) secretValue()
  return raw
}

const isProgram = async (path: string): Promise<boolean> => {
  try {
    await fs.access(path, constants.X_OK)
    return (await fs.stat(path)).isFile()
  } catch {
    return false
  }
}

function checkCommandLength(command: string): void {
  if (command.length > MCP_IMPORT_COMMAND_MAX) {
    refuse("command_too_long", `command is longer than ${MCP_IMPORT_COMMAND_MAX} characters`)
  }
}

/** The absolute path of the program, frozen into the content. Looked up, never run. */
async function resolveProgram(command: string, searchPath: string): Promise<string> {
  assertReadable(command)
  assertNoSecretInText(command)
  if (isAbsolute(command)) {
    if (resolve(command) !== command) refuse("misleading_address", "command must be a plain absolute path, without `.` or `..` segments")
    checkCommandLength(command)
    if (await isProgram(command)) return command
  } else if (!command.includes("/") && !command.includes("\\")) {
    for (const dir of searchPath.split(delimiter)) {
      if (!isAbsolute(dir)) continue
      const candidate = join(resolve(dir), command)
      checkCommandLength(candidate)
      if (await isProgram(candidate)) return assertReadable(candidate)
    }
  }
  return refuse("program_not_found", "command must be a program name or an absolute path of an executable on this machine")
}

function stringList(value: unknown, field: string, shape: RegExp, fold: boolean): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) refuse("invalid_input", `${field} is an array of strings`)
  const items = value as string[]
  for (const item of items) {
    assertReadable(item)
    assertNoSecretInText(item)
    if (!shape.test(item)) refuse("invalid_input", `${field} holds an entry that is not a plain name (names only, never a value)`)
  }
  if (new Set(fold ? items.map(i => i.toLowerCase()) : items).size !== items.length) refuse("invalid_input", `${field} names the same entry twice`)
  return [...items].sort()
}

/** The canonical content of a request body, or a {@link ProposalRefused}. */
export async function canonicalImportContent(body: unknown, searchPath: string = process.env.PATH ?? ""): Promise<McpImportContent> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) refuse("invalid_input", "the body is a JSON object")
  const input = body as Record<string, unknown>
  if (Object.keys(input).some(key => !FIELDS.has(key))) {
    refuse("unknown_field", `unknown field: the body accepts only ${[...FIELDS].join(", ")}`)
  }
  const { url, command, args, alias, transport, allowTools, envNames, headerNames, readOnly } = input
  if ((url === undefined) === (command === undefined)) refuse("invalid_input", "give exactly one of url or command")
  if (readOnly !== undefined && typeof readOnly !== "boolean") refuse("invalid_input", "readOnly is a boolean")
  const env = envNames === undefined ? [] : stringList(envNames, "envNames", ENV_NAME, false)
  const headers = headerNames === undefined ? [] : stringList(headerNames, "headerNames", HEADER_NAME, true)
  const tools = allowTools === undefined ? null : stringList(allowTools, "allowTools", TOOL_NAME, false)
  if (alias !== undefined && typeof alias !== "string") refuse("invalid_input", "alias is a string")

  let target: { transport: "http" | "sse"; url: string } | { transport: "stdio"; command: string; args: readonly string[] }
  let defaultAlias: string
  if (url !== undefined) {
    if (typeof url !== "string") refuse("invalid_input", "url is a string")
    if (args !== undefined) refuse("invalid_input", "args go with command, not url")
    if (env.length > 0) refuse("invalid_input", "envNames go with command: an address receives headers only")
    if (transport !== undefined && transport !== "http" && transport !== "sse") refuse("invalid_input", 'transport is "http" or "sse"')
    target = { transport: transport === "sse" ? "sse" : "http", url: checkUrl(url as string) }
    defaultAlias = new URL(target.url).hostname
  } else {
    if (typeof command !== "string" || command === "") refuse("invalid_input", "command is a non-empty string")
    checkCommandLength(command)
    if (args !== undefined && (!Array.isArray(args) || args.some(a => typeof a !== "string"))) refuse("invalid_input", "args is an array of strings")
    if (headers.length > 0) refuse("invalid_input", "headerNames go with url: a program receives variables only")
    if (transport !== undefined) refuse("invalid_input", "transport goes with url")
    const list = ((args as string[] | undefined) ?? []).map(assertReadable)
    assertNoSecretInArgs(list)
    target = { transport: "stdio", command: await resolveProgram(command as string, searchPath), args: list }
    defaultAlias = basename(target.command)
  }
  const name = (alias as string | undefined) ?? defaultAlias
  assertReadable(name)
  assertNoSecretInText(name)
  if (!ALIAS.test(name)) refuse("invalid_alias", "alias is 1 to 64 letters, digits, dots, dashes or underscores; give one")
  return {
    v: MCP_IMPORT_CONTENT_VERSION,
    alias: name,
    ...target,
    allowTools: tools,
    envNames: env,
    headerNames: headers,
    readOnly: readOnly === true,
  }
}

/** The one serialisation of a content: fields in this order, whatever order the object has them in. */
export function serialiseImportContent(c: McpImportContent): string {
  return JSON.stringify({
    v: c.v,
    alias: c.alias,
    transport: c.transport,
    ...(c.transport === "stdio" ? { command: c.command, args: c.args } : { url: c.url }),
    allowTools: c.allowTools,
    envNames: c.envNames,
    headerNames: c.headerNames,
    readOnly: c.readOnly,
  })
}

export const importContentHash = (serialised: string): string => createHash("sha256").update(serialised, "utf8").digest("hex")

/**
 * Read back the canonical content the daemon stored with an approval. Only the exact serialisation it
 * wrote is accepted: any other shape, an unknown version or a re-serialisation that differs is refused.
 */
export function parseCanonicalImportContent(serialised: string): McpImportContent {
  let raw: unknown
  try {
    raw = JSON.parse(serialised)
  } catch {
    refuse("invalid_approved_content", "the approved content is not readable")
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) refuse("invalid_approved_content", "the approved content is not an object")
  const o = raw as Record<string, unknown>
  const alias = o.alias
  const allowTools = o.allowTools
  const envNames = o.envNames
  const headerNames = o.headerNames
  const readOnly = o.readOnly
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(item => typeof item === "string")
  if (o.v !== MCP_IMPORT_CONTENT_VERSION || typeof alias !== "string" || !ALIAS.test(alias)) {
    refuse("invalid_approved_content", "the approved content does not carry this version or a valid alias")
  }
  if (!(allowTools === null || strings(allowTools)) || !strings(envNames) || !strings(headerNames) || typeof readOnly !== "boolean") {
    refuse("invalid_approved_content", "the approved content has a field of the wrong shape")
  }
  let content: McpImportContent
  if (o.transport === "stdio") {
    if (typeof o.command !== "string" || !isAbsolute(o.command) || o.command.length > MCP_IMPORT_COMMAND_MAX || !strings(o.args)) {
      refuse("invalid_command", "the approved command is not a plain absolute path of at most 500 characters")
    }
    content = { v: MCP_IMPORT_CONTENT_VERSION, alias, transport: "stdio", command: o.command, args: o.args, allowTools, envNames, headerNames, readOnly }
  } else if (o.transport === "http" || o.transport === "sse") {
    if (typeof o.url !== "string" || o.url === "") refuse("invalid_approved_content", "the approved address is missing")
    content = { v: MCP_IMPORT_CONTENT_VERSION, alias, transport: o.transport, url: o.url, allowTools, envNames, headerNames, readOnly }
  } else {
    return refuse("invalid_approved_content", "the approved content names no transport")
  }
  if (serialiseImportContent(content) !== serialised) {
    refuse("invalid_approved_content", "the approved content is not in the form the daemon wrote")
  }
  return content
}
