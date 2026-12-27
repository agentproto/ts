import { z } from "zod"
import { CAPABILITY_ID_PATTERN, providedAccess, readBundleRows, type BundleCapabilityAccess } from "../bundles.js"
import { aip53SkillFilter, createSkillsCatalog, type ServedSkillView } from "../mcp-modern/skills.js"
import { effectiveCallerSessionId } from "../sessions/owner.js"
import { denyGrantsWithInherited } from "../tools/tool-deny-gate.js"
import type { ProxyAliasSummary } from "../mcp/proxy.js"
import type { SessionToolsContext } from "./context.js"

/** An answer is a shortlist, not a catalog: past ten findings the caller is
 *  better served by `bundle_list`. */
const MAX_FINDINGS = 10

/** Words too common in a plain-language request to tell capabilities apart. */
const STOPWORDS = new Set([
  "the", "and", "for", "with", "some", "any", "all", "that", "this", "these", "those",
  "need", "want", "would", "like", "please", "can", "could", "you", "your",
  "have", "has", "how", "what", "which", "who", "when", "where", "why", "into", "from",
  "make", "made", "get", "got", "one", "two", "our", "its", "his", "her", "them", "they",
])

/** Whether an imported server is up. `missing` is not a proxy state: it is an
 *  import the bundle names that the daemon no longer has. */
type ServerState = "connected" | "error" | "pending" | "unknown" | "missing"

interface ServerFinding {
  import: string
  state: ServerState
  toolCount: number | null
}

interface BundleFinding {
  kind: "bundle"
  id: string
  label: string
  /** The capability the bundle claims that answers the request, `null` when it
   *  was reached by its name or by a skill it carries. */
  capability: string | null
  access: BundleCapabilityAccess | null
  /** How the bundle got into the answer: a claim on the capability, a skill it
   *  carries, or its own name. */
  matchedOn: "capability" | "skill" | "name"
  /** `mcpImports: "*"` — the bundle mounts every import present at spawn. */
  mountsEveryImport: boolean
  servers: ServerFinding[]
  skills: string[]
}

interface SkillFinding {
  kind: "skill"
  id: string
  description: string
}

/** The words a capability id and a plain-language request are compared on. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word.length >= 2 && !STOPWORDS.has(word))
}

/** The registry id a `skill://` URI is served under. */
function skillId(view: ServedSkillView): string {
  return decodeURIComponent(view.uri.slice("skill://".length).split("/")[0] ?? "")
}

/**
 * `capability_discover` — what on this daemon serves a need, and what is
 * missing to serve it. Read-only, and deliberately a shortlist: bundle ids,
 * capability ids, access levels, server states and skill names. It never
 * returns a tool definition — a caller that needs arguments reads one tool
 * through `tool_help`.
 */
export function registerCapabilityTools(ctx: SessionToolsContext): void {
  const { server, registry, mcpProxy, callerScope, callerSessionId } = ctx

  server.tool(
    "capability_discover",
    "Find what on this daemon answers a need: the capability bundles that " +
      "provide it (`bundle_list {capability}` is the strict filter; this is " +
      "the discovery call), the state of the imported servers those bundles " +
      "mount, and the registry skills that relate. `query` takes a capability " +
      "id (`mail`, `google-calendar`) or a plain-language request ('prepare a " +
      "reply to everyone') — words are matched against bundle capabilities, " +
      "bundle names, and skill names and descriptions, so a bundle is also " +
      "reached through a skill it carries. At most 10 findings, no tool " +
      "definitions. When no bundle claims the capability, `next` says how to " +
      "connect one. Read-only.",
    {
      query: z
        .string()
        .min(1)
        .describe(
          "A capability id (`mail`, `google-calendar`) or a plain-language request. Multi-word queries match on any word.",
        ),
    },
    async input => {
      try {
        const requested = input.query.trim().toLowerCase()
        const asked = words(input.query)
        const rows = await readBundleRows()

        const findings: Array<BundleFinding | SkillFinding> = []
        const seen = new Set<string>()

        const addBundle = (
          bundleRow: (typeof rows)[number],
          capability: string | null,
          access: BundleCapabilityAccess | null,
          matchedOn: BundleFinding["matchedOn"],
        ): void => {
          if (seen.has(bundleRow.id)) return
          seen.add(bundleRow.id)
          findings.push({
            kind: "bundle",
            id: bundleRow.id,
            label: bundleRow.label,
            capability,
            access,
            matchedOn,
            mountsEveryImport: bundleRow.mcpImports === "*",
            servers: [], // filled below, once the proxy has answered
            skills: bundleRow.skills,
          })
        }

        // 1. What claims the capability. An exact claim first — `providedAccess`
        // trims and lowercases, so `Mail` and `mail` are the same claim — then
        // any claimed capability sharing a word with the request.
        for (const bundleRow of rows) {
          const exact = providedAccess(bundleRow, requested)
          if (exact !== undefined) {
            addBundle(bundleRow, requested, exact, "capability")
            continue
          }
          const partial = bundleRow.provides?.find(entry => words(entry.capability).some(word => asked.includes(word)))
          if (partial !== undefined) addBundle(bundleRow, partial.capability, partial.access, "capability")
        }
        const claims = findings.length > 0

        // 2. The registry, through the same catalogue and caller filter as the
        // served `/mcp` extension and `skill_get`: a skill this caller may not
        // see is simply absent here.
        const callerSession = effectiveCallerSessionId(callerScope, callerSessionId)
        const session = callerSession === undefined ? undefined : registry.get(callerSession)
        const catalog = createSkillsCatalog({
          callerFilter: aip53SkillFilter,
          caller: {
            ...(callerSession !== undefined ? { sessionId: callerSession } : {}),
            ...(session?.exposedToolOptIn !== undefined ? { optIn: session.exposedToolOptIn } : {}),
            ...(session !== undefined
              ? { denyGrants: await denyGrantsWithInherited(session.toolDenyGrants, registry, callerSession) }
              : {}),
          },
        })
        const related = (await catalog.skillViews()).filter(view =>
          words(`${skillId(view)} ${view.frontmatter.description}`).some(word => asked.includes(word)),
        )
        const relatedIds = new Set(related.map(skillId))

        // 3. A bundle carries the skill that answers the request: that is how
        // "prepare a reply to everyone" reaches the bundle whose skill says
        // reply, without either naming a capability id.
        for (const bundleRow of rows) {
          if (bundleRow.skills.some(skill => relatedIds.has(skill))) addBundle(bundleRow, null, null, "skill")
        }

        // 4. Still nothing: name the bundles the request points at anyway, so
        // the answer says what exists instead of only what is absent.
        if (findings.length === 0) {
          for (const bundleRow of rows) {
            if (words(`${bundleRow.id} ${bundleRow.label} ${bundleRow.description ?? ""}`).some(word => asked.includes(word))) {
              addBundle(bundleRow, null, null, "name")
            }
          }
        }

        for (const view of related) {
          findings.push({ kind: "skill", id: skillId(view), description: view.frontmatter.description })
        }

        // Server state, once, and only when a bundle is in the answer. A
        // failure here is not the answer's failure: the finding stays, its
        // servers read `unknown`.
        const bundles = findings.filter((finding): finding is BundleFinding => finding.kind === "bundle")
        if (bundles.length > 0) {
          let live: ProxyAliasSummary[] | undefined
          try {
            live = mcpProxy === undefined ? undefined : await mcpProxy.listAliases()
          } catch {
            live = undefined
          }
          const byImport = new Map((live ?? []).map(summary => [summary.importId, summary]))
          for (const finding of bundles) {
            const bundleRow = rows.find(candidate => candidate.id === finding.id)
            if (bundleRow === undefined || bundleRow.mcpImports === "*") continue
            for (const id of bundleRow.mcpImports) {
              const summary = byImport.get(id)
              finding.servers.push({
                import: id,
                state: bundleRow.dangling.includes(id) ? "missing" : (summary?.status ?? "unknown"),
                toolCount: summary?.toolCount ?? null,
              })
            }
          }
        }

        const total = findings.length
        const capped = findings.slice(0, MAX_FINDINGS)
        // A capability id has a shape — the one `bundles.ts` enforces — and a
        // sentence does not. The first word of a request is not an id, so the
        // suggestion names a placeholder, and the prose stops short of calling
        // the sentence a declared capability.
        const askedIsCapabilityId = CAPABILITY_ID_PATTERN.test(requested)
        const suggestedCapability = askedIsCapabilityId ? requested : "<capability>"

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                query: input.query,
                // What is left to do when no bundle claims the capability.
                ...(claims
                  ? {}
                  : {
                      next:
                        (askedIsCapabilityId
                          ? `No bundle on this daemon declares "${requested}" through \`provides\` yet. `
                          : `No capability on this daemon matches "${requested}" yet. `) +
                        "To serve it: `mcp_discovered_list` lists a server already named in a " +
                        "harness config, `mcp_import {sourceMcpId}` brings it in with the daemon's " +
                        "own credentials, then `bundle_create` (or `bundle_update`) with " +
                        `mcpImports: [id] and provides: [{capability: "${suggestedCapability}"` +
                        ', access: "read"}] names what it provides. For a skill folder instead: ' +
                        "`skill_import {path}`. `bundle_list` shows what already exists.",
                    }),
                findings: capped,
                total,
                truncated: total > capped.length,
              }),
            },
          ],
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        return {
          content: [{ type: "text", text: `capability_discover: ${reason}.` }],
          isError: true,
        }
      }
    },
  )
}
