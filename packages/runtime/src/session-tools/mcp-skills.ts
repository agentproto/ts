import { z } from "zod"
import { installedLaunchGuard } from "../mcp/client-pool.js"
import { envNotes } from "../mcp/loader-env.js"
import { discoverMcps } from "../mcp/discovery.js"
import { redactImportedMcp } from "../mcp/discovery/redact.js"
import { loadImportedMcps, saveImportedMcps, withImportsLock, addImportWithSecrets, importPreview, removeImport, sessionsUsingMcpImport } from "../mcp/imports.js"
import { loadImportedSkills, importSkill, removeImportedSkill, resyncImportedSkill, NAME_PATTERN, SKILL_FILE, type ImportedSkillEntry } from "../skill-imports.js"
import { getMcpCredentialDeps } from "../mcp/credential-deps.js"
import { bundleCapabilitiesSchema, createBundle, updateBundle, deleteBundle, readBundleRows, BundleValidationError, type Bundle } from "../bundles.js"
import { aip53SkillFilter, createSkillsCatalog, skillUri } from "../mcp-modern/skills.js"
import { effectiveCallerSessionId } from "../sessions/owner.js"
import { denyGrantsWithInherited } from "../tools/tool-deny-gate.js"
import type { ProxyToolDescriptor } from "../mcp/proxy.js"
import type { SessionToolsContext } from "./context.js"
import { callTimeoutMsSchema, compactImportedSkillEntry, compactProxyTool } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerMcpSkillsTools(ctx: SessionToolsContext): void {
  const { server, registry, mcpProxy, callerScope, callerSessionId, registerPaginatedListTool } = ctx
  // ── mcp_import ─────────────────────────────────────────────────
  server.tool(
    "mcp_import",
    "Import a discovered MCP into the daemon's curated set. The agent " +
      "calls `mcp_discovered_list` first, asks the user, then commits the " +
      "choice via this tool. The snapshot is captured at import time so " +
      "the entry stays usable if the source config (claude/cursor) is " +
      "later removed.",
    {
      sourceMcpId: z
        .string()
        .min(1)
        .describe(
          "The discovered MCP id from `mcp_discovered_list` " +
            "(e.g. 'claude-code:project:/path:chrome-devtools')."
        ),
      alias: z
        .string()
        .optional()
        .describe(
          "Optional friendly name to display. Defaults to the source MCP's name."
        ),
      allowTools: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Optional source-side tool allow-list (exact names or `*` patterns, " +
            "e.g. `list_*`). Enforced by the daemon on every path to this " +
            "import (`/mcp/imported/<id>`, `mcp_imported_tool_list`, " +
            "`mcp_imported_call`): other tools are hidden and refused. A " +
            "re-import without this field keeps the existing list."
        ),
      callTimeoutMs: callTimeoutMsSchema,
    },
    async input => {
      try {
        const discovered = await discoverMcps()
        const snapshot = discovered.find(d => d.id === input.sourceMcpId)
        if (!snapshot) {
          return {
            content: [
              {
                type: "text",
                text: `mcp_import: discovered MCP "${input.sourceMcpId}" not found. Re-run mcp_discovered_list to get current ids.`,
              },
            ],
            isError: true,
          }
        }
        // Before anything is saved, and outside the lock: the owner may take minutes.
        await installedLaunchGuard()?.admitImport(importPreview(snapshot, input.alias))
        const added = await withImportsLock(async () => {
          const cfg = await loadImportedMcps()
          const out = await addImportWithSecrets(
            cfg,
            {
              snapshot,
              ...(input.alias ? { alias: input.alias } : {}),
              ...(input.allowTools ? { allowTools: input.allowTools } : {}),
              ...(input.callTimeoutMs !== undefined ? { callTimeoutMs: input.callTimeoutMs } : {}),
            },
            getMcpCredentialDeps()
          )
          await saveImportedMcps(out.config)
          return out
        })
        // Re-importing an existing id may leave an unchanged snapshot, so
        // `ensureCurrent`'s snapshot comparison keeps the old pooled client
        // and its stale tool cache. Drop it explicitly so the next read
        // reconnects and re-lists.
        if (mcpProxy) await mcpProxy.invalidate(added.entry.id)
        const out = {
          ...redactImportedMcp(added.entry),
          ...envNotes(snapshot.env),
          ...(added.warnings.length > 0 ? { warnings: added.warnings } : {}),
        }
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_import failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── mcp_imported_remove ────────────────────────────────────────
  server.tool(
    "mcp_imported_remove",
    "Remove a previously-imported MCP from the daemon's curated set. " +
      "Use when the user no longer wants the operator referencing it.",
    {
      confirmInUse: z.boolean().optional().describe("Confirm removal when active sessions still mount this import."),
      id: z
        .string()
        .min(1)
        .describe(
          "The imported MCP id (matches the discovered MCP id at import time)."
        ),
    },
    async input => {
      try {
        const cfg = await loadImportedMcps()
        if (!cfg.imports.some(e => e.id === input.id)) {
          return {
            content: [
              {
                type: "text",
                text: `mcp_imported_remove: id "${input.id}" not in imports. Use mcp_imported_list to see current entries.`,
              },
            ],
            isError: true,
          }
        }
        const sessionIds = sessionsUsingMcpImport(input.id, registry.list())
        if (sessionIds.length && input.confirmInUse !== true) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "import_in_use", sessionIds }) }],
            isError: true,
          }
        }
        await withImportsLock(async () => saveImportedMcps(removeImport(await loadImportedMcps(), input.id)))
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: true, id: input.id }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_imported_remove failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_imported_list ─────────────────────────────────────────
  // Mirror of `mcp_imported_list` for skills. Entries are compact by
  // default (id/alias/addedAt/sha); `sourcePath` stays behind `full: true`.
  const skillImportedListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, ImportedSkillEntry>({
    id: "skill_imported_list",
    description:
      "Return the user's curated set of imported skills — the SKILL.md " +
      "folders they've copied into the daemon for delivery to spawned " +
      "sessions. Read-only; does not touch the source folders. " +
      "COMPACT BY DEFAULT: each entry carries id/alias/addedAt/sha; pass " +
      "`full: true` for the complete entry including sourcePath.",
    schema: skillImportedListSchema,
    body: async () => {
      const config = await loadImportedSkills()
      return config.imports
    },
    project: compactImportedSkillEntry,
    keyOf: e => e.id,
    itemKey: "imports",
  })

  // ── skill_import ────────────────────────────────────────────────
  server.tool(
    "skill_import",
    "Import a skill folder into the daemon's curated set so it can be " +
      "delivered to spawned sessions. Copies the folder holding `SKILL.md` " +
      "into ~/.agentproto/skills/<id>/ and records it. The copy is a " +
      "snapshot — the entry stays usable if the source later moves or is " +
      "removed; re-run `skill_resync` to pick up edits.",
    {
      path: z
        .string()
        .min(1)
        .describe(
          "Absolute path to the skill folder — the one containing SKILL.md."
        ),
      alias: z
        .string()
        .min(1)
        .max(64)
        .regex(
          NAME_PATTERN,
          "alias must be a bare slug: lowercase letters/digits with single " +
            "hyphens, no leading/trailing hyphen (it names the delivery dir)."
        )
        .optional()
        .describe(
          "Optional display/dir name. Defaults to the skill's frontmatter `name`."
        ),
      access: z
        .enum(["read", "write", "approve"])
        .nullable()
        .optional()
        .describe(
          "Who sees the skill on the /mcp gateway: `read` every caller, " +
            "`write`/`approve` only an agent that lists `skill.<id>` in the " +
            "allow list of its agentproto tools item. Omitted: `read` " +
            "(re-import keeps the prior class); null clears it."
        ),
    },
    async input => {
      try {
        const { entry } = await importSkill({
          sourcePath: input.path,
          ...(input.alias ? { alias: input.alias } : {}),
          ...(input.access !== undefined ? { access: input.access } : {}),
        })
        return {
          content: [{ type: "text", text: JSON.stringify(entry) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `skill_import failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_imported_remove ────────────────────────────────────────
  server.tool(
    "skill_imported_remove",
    "Remove a previously-imported skill from the daemon's curated set and " +
      "delete its copied folder. Use when the operator no longer wants it " +
      "delivered to spawned sessions.",
    {
      id: z
        .string()
        .min(1)
        .describe("The imported skill id — the SKILL.md frontmatter `name`."),
    },
    async input => {
      try {
        const { removed } = await removeImportedSkill(input.id)
        if (!removed) {
          return {
            content: [
              {
                type: "text",
                text: `skill_imported_remove: id "${input.id}" not in imports. Use skill_imported_list to see current entries.`,
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: true, id: input.id }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `skill_imported_remove failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_resync ────────────────────────────────────────────────
  server.tool(
    "skill_resync",
    "Re-copy an imported skill from its original source folder when the " +
      "source's contents changed — the daemon keeps a content hash, so an " +
      "unchanged resync is a no-op. A missing source is reported as a " +
      "warning and leaves the existing entry intact.",
    {
      id: z
        .string()
        .min(1)
        .describe("The imported skill id to re-copy from its source folder."),
    },
    async input => {
      try {
        const result = await resyncImportedSkill(input.id)
        if (!result.entry) {
          return {
            content: [
              {
                type: "text",
                text: `skill_resync: ${
                  result.warnings[0] ?? `id "${input.id}" not found`
                }. Use skill_imported_list to see current entries.`,
              },
            ],
            isError: true,
          }
        }
        const out =
          result.warnings.length > 0
            ? { ...result.entry, changed: result.changed, warnings: result.warnings }
            : { ...result.entry, changed: result.changed }
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `skill_resync failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_get ───────────────────────────────────────────────────
  // Reads one skill of the registry back out of the daemon (the model of
  // `app_skill_get`): the SKILL.md text plus the list of its annex files,
  // then any one of those files on a second call. Visibility is the Skills
  // extension's, unchanged: the same catalog, the same AIP-53 filter and the
  // same confined paths, so a skill this caller may not see answers exactly
  // like a name that does not exist.
  server.tool(
    "skill_get",
    "Return the text of one skill from the daemon's imported-skills registry " +
      "(`skill_imported_list`), plus the list of its annex files; pass `path` " +
      "to read one of those files. Read-only. Reads the durable copy under " +
      "~/.agentproto/skills, at call time. Visibility matches the MCP skills " +
      "extension: a skill above the caller's access class, or one its session " +
      "is refused, answers exactly as an unknown name.",
    {
      name: z
        .string()
        .min(1)
        .describe("Registry skill id — the `id` from `skill_imported_list`."),
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "One of the skill's `files[].path` (relative to the skill folder, e.g. `references/guide.md`). Omit to read SKILL.md and get the list.",
        ),
    },
    async input => {
      // The served extension's caller identity exactly: the request's caller
      // session, and that session's opt-ins and refusals.
      const callerSession = effectiveCallerSessionId(callerScope, callerSessionId)
      const row = callerSession === undefined ? undefined : registry.get(callerSession)
      const catalog = createSkillsCatalog({
        callerFilter: aip53SkillFilter,
        caller: {
          ...(callerSession !== undefined ? { sessionId: callerSession } : {}),
          ...(row?.exposedToolOptIn !== undefined ? { optIn: row.exposedToolOptIn } : {}),
          ...(row !== undefined
            ? { denyGrants: await denyGrantsWithInherited(row.toolDenyGrants, registry, callerSession) }
            : {}),
        },
      })
      const relative = input.path ?? SKILL_FILE
      const unknownSkillText = async (reason: string): Promise<string> => {
        const present = (await catalog.skillViews().catch(() => [])).map(view => view.frontmatter.name)
        const hint =
          present.length > 0
            ? ` Skills visible here: ${present.join(", ")} (the registry is in skill_imported_list).`
            : " No imported skill is registered or visible to this caller (see skill_imported_list)."
        return `skill_get: ${reason}.${hint}`
      }
      // A name that cannot be one `skill://` segment (a slash, a space) answers
      // as an absent one, exactly like the catalog's own failure.
      if (!/^[^/?#\s]+$/.test(input.name)) {
        return {
          content: [{ type: "text", text: await unknownSkillText(`unknown skill: ${input.name}`) }],
          isError: true,
        }
      }
      // The path is judged on its RAW segments, before any URI is built:
      // `new URL()` would fold `..` and `.` away and hand the catalog a
      // different, perfectly valid file (`../SKILL.md` → `SKILL.md`). Encoded
      // forms (`%2e%2e`, `..%2F`) survive the URL and are refused by the
      // catalog itself, which decodes and checks every segment.
      if (!relative.split("/").every(part => part !== "" && part !== "." && part !== ".." && !part.includes("\\") && !part.includes("\0"))) {
        return {
          content: [{ type: "text", text: `skill_get: not a path inside the skill: ${relative}.` }],
          isError: true,
        }
      }
      try {
        // A refused skill fails here, with the absent skill's own message.
        // `skillView` is the catalog's typed read: `get` answers a plain
        // record because it is the MCP method.
        const view = await catalog.skillView(input.name)
        const file = await catalog.read(new URL(skillUri(input.name, relative)))
        const name = view.frontmatter.name
        // What was read is what was asked for: never a file the URL rewrote.
        if (file.uri !== skillUri(name, relative)) {
          return {
            content: [{ type: "text", text: `skill_get: not a path inside the skill: ${relative}.` }],
            isError: true,
          }
        }
        if (relative !== SKILL_FILE) {
          const out =
            "text" in file
              ? { name, path: relative, mimeType: file.mimeType, text: file.text }
              : { name, path: relative, mimeType: file.mimeType, binary: true }
          return { content: [{ type: "text", text: JSON.stringify(out) }] }
        }
        const prefix = skillUri(name, "")
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                name,
                description: view.frontmatter.description,
                text: "text" in file ? file.text : "",
                // The annex files, addressed the way `path` expects them.
                files: view.resources
                  .filter(resource => resource.uri !== view.uri)
                  .map(resource => ({
                    path: resource.uri
                      .slice(prefix.length)
                      .split("/")
                      .map(decodeURIComponent)
                      .join("/"),
                    size: resource.size,
                  })),
              }),
            },
          ],
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        return {
          content: [
            {
              type: "text",
              text: reason.includes("unknown skill:") ? await unknownSkillText(reason) : `skill_get: ${reason}.`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── mcp_imported_status ────────────────────────────────────────
  // The 3 proxy tools share the same wiring guard — register them
  // only when the host injected a proxy registry, otherwise emit a
  // clear "not enabled" error so the agent doesn't think the daemon
  // silently dropped the call.
  server.tool(
    "mcp_imported_status",
    "Snapshot every imported MCP server with its connection status, " +
      "transport type, and tool count. Use this first when an operator " +
      "wonders 'what MCPs do I actually have access to right now?' — the " +
      "answer covers both 'imported but not yet connected' and 'connected " +
      "with N tools'. Errors during connect surface in `lastError`.",
    {},
    async () => {
      if (!mcpProxy) {
        return {
          content: [
            {
              type: "text",
              text:
                "mcp_imported_status is not enabled — daemon was started without " +
                "an MCP proxy. The host must wire `mcpProxy` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      try {
        const aliases = await mcpProxy.listAliases()
        return {
          content: [
            { type: "text", text: JSON.stringify({ imports: aliases }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_imported_status failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── mcp_imported_tool_list ────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern). The
  // bespoke `compact`/`schema` params are replaced by the transformer's
  // shared pagination params: rows are COMPACT (name + description) by
  // default, `full: true` returns the complete upstream descriptor
  // (including `inputSchema`), and `fields` allowlists per-item keys.
  const mcpImportedToolListSchema = z.object({
    alias: z
      .string()
      .min(1)
      .describe(
        "Alias from `mcp_imported_list` / `mcp_imported_status` " +
          "(typically the original MCP name, e.g. 'chrome-devtools')."
      ),
  })
  registerPaginatedListTool<z.infer<typeof mcpImportedToolListSchema>, ProxyToolDescriptor>({
    id: "mcp_imported_tool_list",
    description:
      "List the tools exposed by one imported MCP server. The proxy " +
      "lazily connects on first call — first-use latency includes the " +
      "transport handshake (stdio: ~1-2s for npx-spawned servers; " +
      "http/sse: <100ms). COMPACT BY DEFAULT: each entry carries name + " +
      "description; pass `full: true` for the upstream descriptor verbatim " +
      "including its `inputSchema` (JSON Schema), which you can use to " +
      "build a valid `arguments` object for the follow-up " +
      "`mcp_imported_call` invocation.",
    schema: mcpImportedToolListSchema,
    body: async input => {
      if (!mcpProxy) {
        throw new Error(
          "mcp_imported_tool_list is not enabled — see mcp_imported_status.",
        )
      }
      const out = await mcpProxy.listTools(input.alias)
      if (!out.ok) {
        throw new Error(
          `mcp_imported_tool_list "${input.alias}": ${out.error}`,
        )
      }
      return out.tools
    },
    project: compactProxyTool,
    keyOf: t => t.name,
    itemKey: "tools",
  })

  // ── mcp_imported_call ──────────────────────────────────────────
  server.tool(
    "mcp_imported_call",
    "Invoke a tool on an imported MCP server. The daemon proxies the " +
      "call through the live client connection — the upstream server " +
      "validates `arguments` against its own input schema (which you " +
      "can fetch via `mcp_imported_tool_list`). The full upstream " +
      "result is returned verbatim, including `isError` flags so the " +
      "operator sees the original failure shape.",
    {
      alias: z.string().min(1).describe("Imported MCP alias."),
      toolName: z
        .string()
        .min(1)
        .describe(
          "Tool name as it appears in `mcp_imported_tool_list` " +
            "(NOT a namespaced version — pass the upstream's own name)."
        ),
      args: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "Tool arguments as a JSON object. Schema is the upstream's " +
            "— the proxy doesn't validate, only forwards. Default: empty object."
        ),
    },
    async input => {
      if (!mcpProxy) {
        return {
          content: [
            {
              type: "text",
              text: "mcp_imported_call is not enabled — see mcp_imported_status.",
            },
          ],
          isError: true,
        }
      }
      const caller = callerScope?.ownerSessionId ?? callerSessionId
      const out = await mcpProxy.callTool(
        input.alias,
        input.toolName,
        input.args ?? {},
        caller ? { callerSessionId: caller } : undefined
      )
      if (!out.ok) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_imported_call "${input.alias}".${input.toolName}: ${out.error}`,
            },
          ],
          isError: true,
        }
      }
      // Forward the upstream result. The MCP SDK's CallToolResult is
      // already in the {content, isError?} shape we return — pass it
      // through with a note that it came from the proxy.
      return out.result as {
        content: Array<{ type: "text"; text: string }>
        isError?: boolean
      }
    }
  )

  // ── bundle_list (PLAN D phase 1) ──────────────────────────────
  // A capability bundle carries no secrets (unlike an imported-MCP
  // snapshot's command/args/env/headers), so there is no compact/full
  // split here — `project` is the identity function and every field is
  // always returned. `dangling` is computed fresh against the live
  // imported-MCP set on every call, not persisted on the bundle itself.
  const bundleListSchema = z.object({
    capability: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Only bundles whose `provides` names this capability (e.g. 'mail'), whatever their access level. Omit for every bundle.",
      ),
  })
  registerPaginatedListTool<{ capability?: string }, Bundle & { dangling: string[] }>({
    id: "bundle_list",
    description:
      "List capability bundles — named sets of imported MCPs + skills (+ " +
      "optionally the daemon's own /mcp) attachable to ANY harness in one " +
      "`agent_start({bundles:[...]})` call. Imported MCPs reach the harness " +
      "as their own MCP server with native tool names (via the daemon's " +
      "/mcp/imported/<id> passthrough) — never the two-step " +
      "mcp_imported_tool_list/mcp_imported_call indirection. Pass " +
      "`capability` to keep only the bundles that declare they provide it " +
      "(`provides`). `dangling` flags mcpImports ids whose underlying import " +
      "was removed (mcp_imported_remove) since the bundle was saved; a spawn " +
      "naming this bundle skips those entries with a warning.",
    schema: bundleListSchema,
    body: async input => readBundleRows({ capability: input.capability }),
    project: item => item,
    keyOf: b => b.id,
    itemKey: "bundles",
  })

  // ── bundle_create ──────────────────────────────────────────────
  // Optional on both write tools: a bundle saved without `provides` keeps
  // working, and an existing caller that never sends it is not broken.
  const providesSchema = bundleCapabilitiesSchema
    .describe(
      "What this bundle provides, one entry per capability: {capability, access} with access one of read, write, approve. Metadata only — no tool is gated on it; `bundle_list {capability}` filters on it.",
    )
    .optional()
  server.tool(
    "bundle_create",
    "Create a capability bundle. Fails if `id` already exists (use " +
      "bundle_update) or if `mcpImports` names an id not in `mcp_imported_list`. " +
      "`provides` records what the bundle is for (`{capability, access}`), so " +
      "`bundle_list {capability}` can find it later; nothing is gated on it.",
    {
      id: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/, "id must be lowercase kebab-case (letters, digits, hyphens)")
        .describe("Stable machine-local id, e.g. 'research'."),
      label: z.string().min(1).describe("Human-readable name."),
      description: z.string().min(1).optional(),
      mcpImports: z
        .union([z.array(z.string().min(1)), z.literal("*")])
        .optional()
        .describe(
          "Imported-MCP ids from `mcp_imported_list`, or \"*\" for every import present at spawn time (opt-in; floods the tool palette). Default [].",
        ),
      toolFilters: z
        .record(
          z.string().min(1),
          z.object({
            allow: z.array(z.string().min(1)).min(1, "allow must be non-empty (omit it to allow every tool)").optional(),
            deny: z.array(z.string().min(1)).optional(),
          }),
        )
        .optional()
        .describe(
          "Per-import tool filters keyed by import id (must be in mcpImports): {allow?: string[], deny?: string[]}. Entries are exact tool names or `*` patterns (e.g. `list_*`); deny wins; a non-empty allow limits the import to those tools.",
        ),
      includeDaemon: z
        .boolean()
        .optional()
        .describe("Also mount the daemon's own scoped /mcp for a spawn carrying this bundle."),
      skills: z
        .array(z.string().min(1))
        .optional()
        .describe("Skill ids unioned into a spawn's resolved skill list. Default []."),
      provides: providesSchema,
    },
    async input => {
      try {
        const bundle = await createBundle({
          id: input.id,
          label: input.label,
          ...(input.description ? { description: input.description } : {}),
          mcpImports: input.mcpImports ?? [],
          ...(input.toolFilters ? { toolFilters: input.toolFilters } : {}),
          ...(input.includeDaemon !== undefined ? { includeDaemon: input.includeDaemon } : {}),
          skills: input.skills ?? [],
          ...(input.provides ? { provides: input.provides } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(bundle) }] }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `bundle_create failed: ${err instanceof BundleValidationError ? err.message : err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── bundle_update ──────────────────────────────────────────────
  server.tool(
    "bundle_update",
    "Update an existing capability bundle. Fields present in the call " +
      "REPLACE the bundle's own (arrays are replaced wholesale, not merged " +
      "element-wise); omitted fields are left as-is. Fails if `id` doesn't " +
      "exist (use bundle_create) or if the merged `mcpImports` names an id " +
      "not in `mcp_imported_list`.",
    {
      id: z.string().min(1).describe("Existing bundle id."),
      label: z.string().min(1).optional(),
      description: z.string().min(1).optional(),
      mcpImports: z.union([z.array(z.string().min(1)), z.literal("*")]).optional(),
      toolFilters: z
        .record(
          z.string().min(1),
          z.object({
            allow: z.array(z.string().min(1)).min(1, "allow must be non-empty (omit it to allow every tool)").optional(),
            deny: z.array(z.string().min(1)).optional(),
          }),
        )
        .optional().describe(
        "Replaces the bundle's toolFilters wholesale (pass {} to clear). Same shape as bundle_create.",
      ),
      includeDaemon: z.boolean().optional(),
      skills: z.array(z.string().min(1)).optional(),
      provides: providesSchema,
    },
    async input => {
      try {
        const { id, ...patch } = input
        const bundle = await updateBundle(id, patch)
        return { content: [{ type: "text", text: JSON.stringify(bundle) }] }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `bundle_update failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── bundle_delete ──────────────────────────────────────────────
  server.tool(
    "bundle_delete",
    "Delete a capability bundle. A future `agent_start.bundles` call naming " +
      "this id gets a spawn warning (skipped, not rejected) instead of an error.",
    { id: z.string().min(1) },
    async input => {
      const deleted = await deleteBundle(input.id)
      return { content: [{ type: "text", text: JSON.stringify({ deleted, id: input.id }) }] }
    },
  )

}
