/**
 * Install-time check of an app's `ui.tools` allowlist. `app_tool_call` reaches an entry as one of
 * the app's own bundled tools, a daemon tool, or `imported:<alias>/<tool>` on an imported MCP
 * server; an entry that is none of these installs fine and then fails on every call from the page.
 * This check only warns: it never refuses an install. An entry it cannot settle yet (an import not
 * connected at install time, or no daemon to ask) is reported as "could not verify", not as unknown.
 */

import { DAEMON_TOOL_NAMES } from "../../tools/daemon-tool-names.generated.js"
import type { ImportStore } from "../import-binding.js"
import { cardOf } from "../owner-opening/facts.js"
import { remoteOpenWarnings } from "./owner-opens.js"

/** How the check reaches imported MCP servers. */
export interface ImportedToolLookup {
  /** An import's tool names; undefined when the import is unknown, not connected or did not answer. */
  readonly list: (alias: string) => Promise<readonly { name: string }[] | undefined>
  /** Every configured import alias, searched for a "did you mean" on an unprefixed entry. */
  readonly aliases: () => Promise<readonly string[]>
}

export interface UiToolCheckInput {
  readonly uiTools: readonly string[]
  /** Ids of the app's own bundled tools. */
  readonly appToolIds: ReadonlySet<string>
  /** Every tool the daemon dispatches by name; undefined when there is no daemon to ask (offline install). */
  readonly daemonToolIds: ReadonlySet<string> | undefined
  /** Native daemon tool names known without a running daemon. */
  readonly staticDaemonToolNames: readonly string[]
  /** `imported:<alias>/<tool>` ids the app declares elsewhere (`exposes.tools`), used for suggestions. */
  readonly declaredImportedIds?: readonly string[]
  readonly imported?: ImportedToolLookup
  /** Per-import wait for a tool list. Default 2 s. */
  readonly timeoutMs?: number
}

const IMPORTED_PREFIX = "imported:"

function importedRef(id: string): { alias: string; tool: string } | undefined {
  if (!id.startsWith(IMPORTED_PREFIX)) return undefined
  const rest = id.slice(IMPORTED_PREFIX.length)
  const slash = rest.indexOf("/")
  return slash <= 0 || slash === rest.length - 1 ? undefined : { alias: rest.slice(0, slash), tool: rest.slice(slash + 1) }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), ms)
    timer.unref?.()
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** The lookup `performInstall` uses, from the host's import listing and its imports file. */
export function importedToolLookup(
  list: ImportedToolLookup["list"],
  store: ImportStore | undefined,
): ImportedToolLookup {
  return {
    list,
    aliases: async () => ((await store?.load().catch(() => undefined))?.imports ?? []).map(e => e.alias),
  }
}

/** One warning per `ui.tools` entry that resolves to no tool, or that cannot be checked yet. */
export async function uiToolWarnings(input: UiToolCheckInput): Promise<string[]> {
  const timeoutMs = input.timeoutMs ?? 2_000
  const lists = new Map<string, Promise<Set<string> | undefined>>()
  const toolsOf = (alias: string): Promise<Set<string> | undefined> => {
    let names = lists.get(alias)
    if (names === undefined) {
      const listed = input.imported ? input.imported.list(alias).catch(() => undefined) : Promise.resolve(undefined)
      names = withTimeout(listed, timeoutMs).then(l => (l ? new Set(l.map(t => t.name)) : undefined))
      lists.set(alias, names)
    }
    return names
  }
  const staticNames = new Set(input.staticDaemonToolNames)
  let allAliases: Promise<readonly string[]> | undefined
  const declared = [...input.uiTools, ...(input.declaredImportedIds ?? [])]

  /** `imported:<alias>/<name>` ids that do provide `name`: declared by the app, or listed by an import. */
  const suggestionsFor = async (name: string): Promise<string[]> => {
    const found = new Set(declared.filter(id => importedRef(id)?.tool === name))
    allAliases ??= input.imported ? input.imported.aliases().catch(() => []) : Promise.resolve([])
    const aliases = [...new Set([...declared.flatMap(id => importedRef(id)?.alias ?? []), ...(await allAliases)])]
    const listed = await Promise.all(aliases.map(async alias => ((await toolsOf(alias))?.has(name) ? alias : undefined)))
    for (const alias of listed) if (alias !== undefined) found.add(`${IMPORTED_PREFIX}${alias}/${name}`)
    return [...found].sort()
  }

  const check = async (entry: string): Promise<string | undefined> => {
    if (entry.startsWith(IMPORTED_PREFIX)) {
      const ref = importedRef(entry)
      if (ref === undefined) {
        return `ui.tools entry "${entry}" is unknown: an imported tool is named "imported:<alias>/<tool>".`
      }
      const names = await toolsOf(ref.alias)
      if (names === undefined) {
        return `ui.tools entry "${entry}": could not verify, import "${ref.alias}" is not connected or did not list its tools.`
      }
      return names.has(ref.tool)
        ? undefined
        : `ui.tools entry "${entry}" is unknown: import "${ref.alias}" lists no tool "${ref.tool}"; calls from the app's page will fail.`
    }
    if (input.appToolIds.has(entry) || staticNames.has(entry) || input.daemonToolIds?.has(entry) === true) return undefined
    const suggestions = await suggestionsFor(entry)
    const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(" or ")}?` : ""
    if (input.daemonToolIds === undefined) {
      return `ui.tools entry "${entry}": could not verify, it is not one of this app's tools and there is no running daemon to ask.${hint}`
    }
    return (
      `ui.tools entry "${entry}" is unknown: not a daemon tool, not one of this app's tools, and an imported tool ` +
      `is named "imported:<alias>/<tool>"; calls from the app's page will fail with "unknown daemon tool".${hint}`
    )
  }

  const results = await Promise.all([...new Set(input.uiTools)].map(check))
  return results.filter((w): w is string => w !== undefined)
}

/** `performInstall`'s call: the warnings for the install result, each also written to the daemon log. */
export async function installUiToolWarnings(
  app: {
    id?: string
    tools: readonly { id: string; riskLevel: number; costClass: string; approval: string; mutates: readonly string[]; tags: readonly string[] }[]
    ui?: { tools?: readonly string[]; remote?: { open?: readonly string[] } }
    exposes: { tools?: readonly { id: string; access: "read" | "write" | "approve" }[] }
  },
  daemonToolIds: ReadonlySet<string> | undefined,
  imported: ImportedToolLookup | undefined,
): Promise<string[]> {
  if ((app.ui?.tools?.length ?? 0) === 0) return []
  const warnings = await uiToolWarnings({
    uiTools: app.ui?.tools ?? [],
    appToolIds: new Set(app.tools.map(t => t.id)),
    daemonToolIds,
    staticDaemonToolNames: DAEMON_TOOL_NAMES,
    declaredImportedIds: (app.exposes.tools ?? []).map(t => t.id),
    ...(imported ? { imported } : {}),
  })
  // The host's check of `ui.remote.open` (AIP-53), made again on every call: a tool it cannot check will never open.
  warnings.push(
    ...remoteOpenWarnings(app, {
      uiTools: app.ui?.tools ?? [],
      cards: new Map(app.tools.map(t => [t.id, cardOf(t)])),
      exposes: new Map((app.exposes.tools ?? []).map(t => [t.id, t.access])),
      cardsReadable: true,
    }),
  )
  for (const warning of warnings) console.warn(`app_install: ${app.id ?? "(no id)"}: ${warning}`)
  return warnings
}
