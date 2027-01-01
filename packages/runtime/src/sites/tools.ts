/**
 * The three site verbs, over a hosting service reached through the
 * configured site provider (`sites/adapters.ts`).
 *
 *   site_publish  package a directory, consume the approval, publish it
 *   site_status   read one site's state and address
 *   site_stop     consume the approval, then stop one site
 *
 * The order inside `site_publish` is the contract (contract §1, §3.1, §8):
 *
 *   1. the daemon must hold the session the call acts for, and the caller
 *      must be allowed to act for it (the same drive gate `agent_kill` uses);
 *   2. the source is resolved through `realpath` and must sit under that
 *      session's working directory — a brain without a shell cannot package
 *      a home directory;
 *   3. the package is built and its digest checked against what the caller
 *      expects — locally, with no side effect, so a package that cannot
 *      match never burns an approval;
 *   4. the client is resolved — configuration and credential — before anything
 *      is spent, so a forgotten setting never burns a person's approval;
 *   5. the approval is CONSUMED on the target's strict payload, before any
 *      network call, bound to `action:site:publish`; a decision made by a
 *      delegated agent is refused, because only a person decides here;
 *   6. only then the publish request, with an `Idempotency-Key` for this
 *      attempt.
 *
 * `site_stop` follows the same shape with `action:site:stop` on `{ siteId }`:
 * the daemon's verbs do not pass another product's turn barrier, so the card
 * is what makes a stop a decision rather than something a stray turn can do.
 *
 * The service decides the id, the hostname and the zone: this module only
 * relays what it returns, and never invents a `siteId`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { homedir } from "node:os"
import { z } from "zod"

import { agentprotoHome } from "../agentproto-home.js"

import { resolve } from "node:path"

import type { ApprovalsEngine } from "../approvals/engine.js"
import {
  SITE_PUBLISH_TARGET,
  SITE_STOP_TARGET,
  describeRequestableTarget,
} from "../approvals/requestable-targets.js"
import { ApprovalError, type ApprovalRequester } from "../approvals/types.js"
import { checkDrive } from "../permissions/drive-gate.js"
import type { FetchLike } from "../remote-providers/cloudflare-api.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/types.js"
import {
  archiveSourceTree,
  resolveConfinedSource,
  type ArchiveLimits,
} from "./archive.js"
import { resolveSiteProvider, type SiteProviderHandle } from "./adapters.js"
import { ProtectedPathError, refuseSecretRead } from "../access/protected-files.js"
import { SiteClient, type PublishSiteRequest } from "./client.js"
import {
  SiteError,
  assertDigest,
  assertEntry,
  assertPort,
  assertSiteId,
  assertSlug,
  compactSite,
  type Site,
  type SiteErrorCode,
} from "./types.js"

export interface RegisterSiteToolsOptions {
  /** The daemon's session registry: the gate and the source confinement read it. */
  registry: Pick<SessionsRegistry, "get">
  /** The approvals engine. Absent ⇒ both writes refuse, `site_status` still reads. */
  approvals?: ApprovalsEngine
  /** `?callerSessionId=` on this `/mcp` connection; absent ⇒ the operator. */
  callerSessionId?: string
  /** The site provider the verbs use. Defaults to the configured one. */
  resolveProvider?: () => Promise<SiteProviderHandle>
  /** HTTP transport (tests). Defaults to the platform fetch. */
  fetch?: FetchLike
  /** Idempotency keys and request ids (tests). Defaults to random UUIDs. */
  newId?: () => string
  /** Package bounds (tests). Defaults to 20 MiB and 2000 entries. */
  limits?: ArchiveLimits
  /** The home directory the source confinement must stay out of (tests). */
  homeDir?: string
}

function text(value: string | object): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  }
}

function errText(tool: string, err: unknown): {
  content: Array<{ type: "text"; text: string }>
  isError: true
} {
  const message =
    err instanceof SiteError
      ? `${tool}: ${err.code}: ${err.message}`
      : `${tool}: ${err instanceof Error ? err.message : String(err)}`
  return { content: [{ type: "text", text: message }], isError: true }
}

/** The four codes the contract names, relayed unchanged; the rest bucket. */
const APPROVAL_CODES: Readonly<Record<string, SiteErrorCode>> = {
  approval_not_approved: "approval_not_approved",
  approval_already_consumed: "approval_already_consumed",
  approval_expired: "approval_expired",
  approval_not_found: "approval_not_found",
}

/** The session argument every verb shares. */
const sessionArg = z
  .string()
  .optional()
  .describe("Session this call acts for. Defaults to the calling session; the operator may name any.")

export function registerSiteTools(server: McpServer, opts: RegisterSiteToolsOptions): void {
  const { registry, approvals, callerSessionId, fetch: fetchImpl, newId, limits } = opts
  const resolveProvider = opts.resolveProvider ?? (() => resolveSiteProvider())
  const home = (): string => opts.homeDir ?? homedir()

  /** Who is calling: the operator, or the session that identified itself. */
  const requester = (): ApprovalRequester =>
    callerSessionId ? { sessionId: callerSessionId } : { operator: true }

  /**
   * Step 1 of every verb: the daemon must hold the session the call acts for,
   * and the caller must be allowed to act for it. A caller that names no
   * session and came from no session is the operator, who drives anything.
   */
  const gateSession = (
    tool: string,
    requested: string | undefined,
  ): { id: string; session: SessionDescriptor } | undefined => {
    const sessionId = requested ?? callerSessionId
    if (sessionId === undefined) return undefined
    const target = registry.get(sessionId)
    if (!target) {
      throw new SiteError(
        "session_not_found",
        `no session "${sessionId}" on this daemon, so nothing may publish for it`,
      )
    }
    const gate = checkDrive({ registry, callerSessionId, target, tool })
    if (!gate.ok) throw new SiteError("session_not_owned", gate.message)
    return { id: sessionId, session: target }
  }

  /**
   * Step 4: consume the approval on the target's strict payload, before any
   * network call. Every refusal leaves the service untouched.
   */
  const consumeApproval = (
    approvalId: string,
    target: string,
    payload: unknown,
  ): void => {
    if (!approvals) {
      throw new SiteError(
        "approvals_unavailable",
        "this daemon has no approvals engine, so no publish can be approved",
      )
    }
    const record = approvals.get(approvalId)
    if (!record) throw new SiteError("approval_not_found", `no approval ${approvalId}`)
    if (record.decision?.by !== undefined) {
      throw new SiteError(
        "approval_delegated",
        `approval ${approvalId} was decided by a delegated agent, not by a person; a site is a person's decision`,
      )
    }
    try {
      approvals.consume(approvalId, requester(), payload, { target })
    } catch (err) {
      if (err instanceof ApprovalError) {
        const code = APPROVAL_CODES[err.code] ?? "approval_refused"
        throw new SiteError(
          code,
          code === "approval_refused"
            ? `approval ${approvalId} was refused (${err.code}): ${err.message}`
            : err.message,
        )
      }
      throw err
    }
  }

  const clientFor = async (): Promise<SiteClient> => {
    const provider = await resolveProvider()
    if (!provider.config) {
      throw new SiteError(
        "site_not_configured",
        "no site provider is configured on this machine; run setup_site_provider with `baseUrl` and a credential",
      )
    }
    // The bearer is resolved HERE, and not at the first request: the provider
    // reads the token's own `iss`, `aud` and `exp` and refuses, naming which
    // one is wrong. A wrong sign-in must not cost a person their approval, so
    // this happens before the card is spent, never after.
    const token = await provider.token()
    return new SiteClient({
      baseUrl: provider.config.baseUrl,
      // A plain string: the bearer was resolved and checked a few lines up,
      // and one verb call must not re-resolve it behind the approval's back.
      token,
      authHint: provider.authHint(),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      ...(newId ? { newId } : {}),
    })
  }

  // ── site_publish ────────────────────────────────────────────────────
  server.tool(
    "site_publish",
    "Publish a directory as a site on the configured hosting service. The daemon " +
      "must hold `sessionId` and you must be allowed to act for it, and the source " +
      "directory must sit under that session's working directory. It then builds a " +
      "reproducible package (sorted entries, zeroed timestamps and owners), refuses " +
      "anything a package may not carry (symlinks, hard links, `.git`, `.ssh`, " +
      "`*.pem`…), CONSUMES the `action:site:publish` approval on " +
      "`{ action, slug, expectedVersion, digest, entry, port }` before any network " +
      "call, and posts the package with an idempotency key. A decision made by a " +
      "delegated agent is refused: only a person approves a site. The service " +
      "chooses the site id, hostname and zone. `201` is a creation, `200` a " +
      "replacement, and a `202`/`pending` answer is reported as in progress " +
      "(`site_status` says what became of it), never as success.",
    {
      approvalId: z
        .string()
        .min(1)
        .describe("Id of the `action:site:publish` approval a person gave for this very package."),
      action: z
        .enum(["create", "replace"])
        .describe("`create` for a new site, `replace` for a new version of an existing one."),
      slug: z
        .string()
        .max(40)
        .describe(
          "Readable site name, unique per account: 1 to 40 lower-case ASCII letters, digits or inner hyphens, or empty for the account's own address (a first site only). Pinned by the approval, and refused as written, never corrected.",
        ),
      expectedVersion: z
        .number()
        .int()
        .min(0)
        .describe("0 for a creation, the version being replaced otherwise. Required: the approval pins it."),
      sourceDir: z
        .string()
        .min(1)
        .describe("Absolute path of the directory to package, under the session's working directory."),
      entry: z
        .string()
        .min(1)
        .describe("Entry point inside the package, relative, e.g. `server.mjs`. No `..`, no leading slash."),
      port: z.number().int().min(1024).max(65535).describe("Port the entry point listens on, inside the package."),
      digest: z
        .string()
        .optional()
        .describe(
          "`sha256:…` of the package you expect. Omit to use the one computed here; when given, a mismatch stops the publish before the approval is consumed.",
        ),
      limits: z
        .object({
          memoryMb: z.number().int().min(32).max(1024).optional(),
          cpus: z.number().min(0.05).max(4).optional(),
        })
        .optional()
        .describe("Resource limits asked for; the service caps them and never raises them."),
      sessionId: sessionArg,
    },
    async input => {
      try {
        const gate = gateSession("site_publish", input.sessionId)
        if (gate === undefined) {
          throw new SiteError(
            "session_required",
            "a publish acts for a session: name the session whose working directory holds the package",
          )
        }
        const { id: sessionId, session } = gate
        // Shape checks first: they are free and they make the card exact.
        const action = input.action
        const slug = assertSlug(input.slug)
        const entry = assertEntry(input.entry)
        const port = assertPort(input.port)
        if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
          throw new SiteError("invalid_site", "expectedVersion must be 0 (a creation) or a positive version.")
        }
        if (input.digest !== undefined) assertDigest(input.digest)

        // Step 2 — the host's own guard, before anything else looks at the
        // directory. The source is a directory this tool reads whole, so it is
        // judged by the rule every reading tool follows: `refuseSecretRead`
        // holds the agentproto homes, and everything under them that is not a
        // folder a tool may read, following links on the way. Nothing is read
        // before this answers.
        try {
          refuseSecretRead(resolve(input.sourceDir), { subtree: true })
        } catch (err) {
          if (err instanceof ProtectedPathError) {
            throw new SiteError(
              "archive_unsafe",
              `the source directory may not be packaged: ${err.message}. Nothing was read, packed or sent.`,
            )
          }
          throw err
        }

        // Step 3 — the source, confined to the session that owns it.
        const sourceRoot = await resolveConfinedSource(
          input.sourceDir,
          {
            ...(session.cwd ? { cwd: session.cwd } : {}),
            ...(session.remote === true ? { remote: true } : {}),
            ...(session.sandboxId ? { sandboxId: session.sandboxId } : {}),
          },
          home(),
          agentprotoHome(),
        )

        // Step 4 — the package, and its identity. No network, no approval yet.
        const built = await archiveSourceTree(sourceRoot, limits)
        const digest = input.digest ?? built.digest
        if (built.digest !== digest) {
          throw new SiteError(
            "digest_mismatch",
            `the package built from that directory hashes to ${built.digest}, not ${digest}; nothing was published and no approval was consumed.`,
          )
        }
        if (!built.paths.includes(entry)) {
          throw new SiteError(
            "entry_not_in_archive",
            `entry ${JSON.stringify(entry)} is not a file of the package (${built.paths.length} entries); nothing was published and no approval was consumed.`,
          )
        }

        // Step 5 — the client, ready before anything is spent: a forgotten
        // setting must not burn a person's approval.
        const client = await clientFor()

        // Step 6 — the approval, bound to the target whose card a person read.
        const described = describeRequestableTarget(SITE_PUBLISH_TARGET, {
          action,
          slug,
          expectedVersion: input.expectedVersion,
          digest,
          entry,
          port,
        })
        consumeApproval(input.approvalId, SITE_PUBLISH_TARGET, described.payload)

        // Step 7 — the service.
        const request: PublishSiteRequest = {
          action,
          slug,
          expectedVersion: input.expectedVersion,
          entry,
          port,
          digest,
          archive: Buffer.from(built.bytes).toString("base64"),
          approvalId: input.approvalId,
          sessionRef: sessionId,
          source: { kind: "files" },
          ...(input.limits ? { limits: input.limits } : {}),
        }
        const outcome = await client.publish(request)
        const site: Site = outcome.site
        if (site.state === "failed") {
          const detail = site.lastError ? `: ${site.lastError.code}: ${site.lastError.message}` : ""
          throw new SiteError(
            "provider_failed",
            `the host accepted the package and reported the site failed${detail}. Its state is readable with site_status.`,
          )
        }
        return text({
          status: outcome.pending ? "pending" : site.state,
          site: compactSite(site),
          ...(outcome.pending
            ? {
                message:
                  "accepted, not live yet: the host has not finished placing the package. Read `site_status` before handing the address out.",
              }
            : {}),
        })
      } catch (err) {
        return errText("site_publish", err)
      }
    },
  )

  // ── site_status ─────────────────────────────────────────────────────
  server.tool(
    "site_status",
    "Read one site's state, version, address and last error from the configured " +
      "hosting service. Only the owner sees a site: another account gets the same " +
      "answer as for a site that does not exist. Reading needs no approval.",
    {
      siteId: z.string().min(1).describe("Site id as the service returned it on publish (`s_` + 20 hex)."),
      sessionId: sessionArg,
    },
    async input => {
      try {
        gateSession("site_status", input.sessionId)
        const siteId = assertSiteId(input.siteId)
        const client = await clientFor()
        return text(compactSite(await client.status(siteId)))
      } catch (err) {
        return errText("site_status", err)
      }
    },
  )

  // ── site_stop ───────────────────────────────────────────────────────
  server.tool(
    "site_stop",
    "Stop one site on the configured hosting service: its name stops being served " +
      "and its process stops, while its data and files stay. Requires an " +
      "`action:site:stop` approval, consumed on `{ siteId }` before any network " +
      "call: a stop is a person's decision, not something a stray turn can do. " +
      "Stopping one that is already stopped is refused explicitly " +
      "(`already_stopped`), not silently.",
    {
      approvalId: z
        .string()
        .min(1)
        .describe("Id of the `action:site:stop` approval a person gave for this very site."),
      siteId: z.string().min(1).describe("Site id as the service returned it on publish (`s_` + 20 hex)."),
      expectedVersion: z
        .number()
        .int()
        .min(1)
        .describe("The version being stopped. Required: the approval pins it, so an old card cannot stop a newer site."),
      sessionId: sessionArg,
    },
    async input => {
      try {
        gateSession("site_stop", input.sessionId)
        const siteId = assertSiteId(input.siteId)
        // The client first: a forgotten setting must not burn the card.
        const client = await clientFor()
        const described = describeRequestableTarget(SITE_STOP_TARGET, {
          siteId,
          expectedVersion: input.expectedVersion,
        })
        consumeApproval(input.approvalId, SITE_STOP_TARGET, described.payload)
        return text(compactSite(await client.stop(siteId, input.approvalId, input.expectedVersion)))
      } catch (err) {
        return errText("site_stop", err)
      }
    },
  )
}
