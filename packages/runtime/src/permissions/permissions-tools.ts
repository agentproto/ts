/**
 * `permissions_explain`: the read-only introspection twin of `decide()`
 * (permissions.ts). It answers "may this principal do this action on this
 * target, and which rule says so" with the SAME function the enforcement
 * sites call (AIP-46 §Delegation: one predicate for enforcement and
 * introspection). It changes nothing.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import type { Grant } from "@agentproto/policy"

import { buildMessagingPermissionContext } from "../messaging/messaging-context.js"
import { DRIVE_TOOL_ACTIONS } from "./drive-gate.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { loadConfig } from "../config/config.js"
import { defaultApprovalsHomeDir } from "../approvals/store.js"
import { agentChainOf, describePolicy, explainPolicy } from "../approvals/rules/explain.js"
import { resolveLoaded } from "../approvals/call-gate/gate.js"
import { conditionReadings, operatorOfAgentName, previewForAgent, rulesView } from "../approvals/rules/view.js"
import { readRulesSeal } from "../approvals/rules/seal.js"
import { readRulesNow, readRulesSnapshot, type RulesSnapshot } from "../approvals/call-gate/rules-read.js"
import { CONFIG_FILE_PATH } from "../config/config.js"
import { attestedIdentityOf } from "../sessions/attested-identity.js"
import { isAnswerTool } from "../approvals/call-gate/exempt.js"
import type { RulesInput } from "../approvals/rules/types.js"
import type { Facts } from "../approvals/rules/conditions.js"
import { importIdentity } from "../mcp/server-identity.js"
import { localFileActionFor } from "../mcp/local-file-transfer.js"
import { loadImportedMcps } from "../mcp/imports.js"
import type { SealRead } from "../approvals/rules/seal.js"
import { isSessionPrincipal } from "../config/principal.js"
import { callerProfileSet } from "../accounts/profile-gate.js"
import {
  decide,
  PERMISSION_ACTIONS,
  PERMISSION_ACTION_INFO,
  type PermissionAction,
  type PermissionResource,
  type Principal,
} from "./permissions.js"

/** What a caller of the permissions tools carries from the gateway: set once where the gateway starts, passed through the tool registrations as they are. */
export interface PermissionsCallerOptions {
  /** The app call token header of this request: a caller that carries one and no session is an app, not the operator. */
  appCallToken?: string
  /** The folder the gateway keeps its approvals state in (sealed rules, journal): the rules view and the previews read it, as the daemon's gate does. Omitted: the default one. */
  rulesStateDir?: string
  /** The session a valid session token on this request was minted for: that session is the caller, even when the request names no `callerSessionId`. */
  credentialSessionId?: string
}

export interface RegisterPermissionsToolsOptions extends PermissionsCallerOptions {
  registry: SessionsRegistry
  callerScope?: OrchestratorScope
  callerSessionId?: string
  /** `defaults.messaging.allowSiblings`, resolved for this request. */
  allowSiblings?: boolean
  /** `defaults.messaging.allowSameWorkspace`, resolved for this request. */
  allowSameWorkspace?: boolean
  /** `defaults.messaging.peerGroups`, resolved for this request. */
  peerGroups?: readonly (readonly string[])[]
  /** `defaults.messaging.grants`, resolved for this request: explicit
   *  AIP-38 `session:message` grants that may admit a pair. */
  messagingGrants?: readonly Grant[]
  /** `defaults.messaging.agentInterrupt === "allow"`, resolved for this request. */
  allowInterrupt?: boolean
  /** `defaults.messaging.peerBinding` - "slug" (default) or "verified". */
  peerBinding?: "slug" | "verified"
  /** `defaults.messaging.anonymousSend`, resolved for this request. */
  anonymousSend?: "block" | "label"
  /** cwd to registered-workspace resolver for verified peer binding. Omitted: no cwd resolves, so "verified" links no peers. */
  workspaceOfCwd?: (cwd: string) => string | undefined
  /** `defaults.spawn.sharedProfiles`, resolved for this request. Omitted: read from config per call. */
  sharedProfiles?: readonly string[]
  /** Test seam: the rules the explanation reads. Omitted: the configuration and the daemon's seal. */
  rulesInput?: () => Promise<RulesInput> | RulesInput
  /** Test seam: the seal the rules view reads. Omitted: the daemon's own seal. */
  rulesSeal?: () => SealRead
  /** Test seams: where the rules view and the preview read the configuration and the seal. Omitted: the daemon's own. */
  configPath?: string
  stateDir?: string
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }

/**
 * The facts an explanation can read for a target: the `server.identity` of an imported tool's connection, when the
 * target names an import the daemon can name. Nothing else is read here, and nothing is decided on it. A tool a
 * local-file entry handles reads none: it runs a companion program, not the server, so the call is decided without
 * the connection and the explanation says the same.
 */
async function identityFactsOf(target: string | undefined): Promise<Facts> {
  const slash = target?.indexOf("/") ?? -1
  if (target === undefined || slash <= 0) return {}
  const alias = target.slice(0, slash)
  const imports = await loadImportedMcps().catch(() => undefined)
  const entry = imports?.imports.find(candidate => candidate.alias === alias || candidate.id === alias)
  if (entry === undefined) return {}
  if (localFileActionFor(entry.localFiles, target.slice(slash + 1)) !== undefined) return {}
  const identity = await importIdentity(entry).catch(() => undefined)
  return identity === undefined ? {} : { "server.identity": identity }
}

const text = (body: Record<string, unknown>, isError = false): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(body) }],
  ...(isError ? { isError: true } : {}),
})

export function registerPermissionsTools(server: McpServer, opts: RegisterPermissionsToolsOptions): void {
  const {
    registry,
    callerScope,
    callerSessionId,
    allowSiblings,
    allowSameWorkspace,
    peerGroups,
    messagingGrants,
    allowInterrupt,
    peerBinding,
    anonymousSend,
    workspaceOfCwd,
    sharedProfiles,
    rulesInput,
    rulesSeal,
    configPath,
    stateDir,
    appCallToken,
    rulesStateDir,
    credentialSessionId,
  } = opts
  // What the gate loads for a call, read without writing: the same reading the daemon's gate uses. The seal is read once, with the rules.
  const stateOf = stateDir ?? rulesStateDir ?? defaultApprovalsHomeDir()
  const loadedNow = async (): Promise<RulesSnapshot["loaded"]> =>
    rulesInput ? { input: await rulesInput(), sealMissing: false } : readRulesNow(configPath ?? CONFIG_FILE_PATH(), stateOf)
  // The view also shows the seal itself. With the rules from the test seam, the seal is read apart (only here, for the view); otherwise it is the one read of the rules.
  const snapshotNow = async (): Promise<RulesSnapshot> => {
    if (rulesInput) return { loaded: await loadedNow(), seal: rulesSeal ? rulesSeal() : readRulesSeal(stateOf) }
    const snap = await readRulesSnapshot(configPath ?? CONFIG_FILE_PATH(), stateOf)
    return rulesSeal ? { ...snap, seal: rulesSeal() } : snap
  }

  server.tool(
    "permissions_explain",
    "Read-only: explain whether a principal may perform an action, and which rule decides. " +
      "Uses the same decide() the daemon enforces with. The principal is you (your session " +
      "identity, or the operator when you connect without one) unless `asSessionId` names " +
      "another session (the operator may name any; a session may name itself or a descendant). `sessionId` is the target (the recipient for session.message). " +
      "Decisions marked authoritative:false are for actions not yet routed through decide().",
    {
      action: z
        .enum(PERMISSION_ACTIONS as unknown as [PermissionAction, ...PermissionAction[]])
        .optional()
        .describe("The action, e.g. session.message, session.message.interrupt, session.drive. Omit it when you give `target`."),
      target: z
        .string()
        .min(1)
        .optional()
        .describe(
          "A target id (app:<app>/<tool>, <alias>/<tool>, agentproto/<tool>...): explain the agent x tool rule for the principal instead of an action. " +
            "Read-only; shows the verdict, the rule, the reason, the responders and where the answer comes from (sealed rules, a stricter unsealed rule, or today's path).",
        ),
      rules: z.boolean().optional().describe("Read-only view of the sealed rules, one row per rule (layer, target, verdict, responders, exception) with what the seal says about who sealed them and when, and the rules written by hand outside the seal shown apart with their real effect. Operator only."),
      agent: z.string().min(1).optional().describe("With `target`: preview what the gate would say for this agent (its name, `drafter`, or `operator:drafter`) instead of a session. Operator only; a session may name its own agent. The agent is read as proved and launched by nobody; the answer lists what only a real session decides."),
      matchString: z.string().optional().describe("With `target`: the text a (glob) pattern is matched against, e.g. a shell command line."),
      shell: z.boolean().optional().describe("With `target`: matchString is a shell command, so a compound command is split."),
      category: z.string().min(1).optional().describe("With `target`: the call's category, for category: rules."),
      toolInput: z.record(z.string(), z.unknown()).optional().describe("With `target`: the top-level input of the call, for [field] patterns."),
      sessionId: z.string().min(1).optional().describe("Target session id."),
      asSessionId: z
        .string()
        .min(1)
        .optional()
        .describe("Explain for this session as the principal instead of yourself."),
      profile: z
        .string()
        .min(1)
        .optional()
        .describe("The auth profile ref, for action auth.profile.use."),
      tool: z
        .enum(Object.keys(DRIVE_TOOL_ACTIONS) as [string, ...string[]])
        .optional()
        .describe(
          "For action session.drive: the drive tool whose action and refusal text to explain. Default agent_prompt.",
        ),
    },
    async input => {
      // Who is calling: the session the request's token was minted for first (it is proved), then the scope's owner, then the claimed session. None, and no app token: the operator.
      const callerId = credentialSessionId ?? callerScope?.ownerSessionId ?? callerSessionId
      // The rules view and the preview by agent name read every agent's rules: the operator's lens only (a caller with no session and no app call token).
      // An app is not the operator: it is refused unless it descends from a session, which keeps that session's limits. A session may name its own agent.
      // The one rule the config writes use for "is this a session": a valid token, or a claimed session. Anything else, with no app token, is the operator.
      const isSession = isSessionPrincipal({ credentialSessionId, claimedSessionId: callerId, isHostSpawned: () => true })
      if (input.rules === true || input.agent !== undefined) {
        const refuse = (error: string, message: string) => text({ ok: false, error, message }, true)
        if (appCallToken !== undefined && !isSession) return refuse("forbidden_app_caller", "an app call is not the operator: the rules view and the preview by agent name are not served to it")
        if (input.rules === true && isSession) return refuse("forbidden_rules_view", "the rules view is the operator's: a session may not read the rules of every agent")
        if (input.rules === true) {
          const extra = (["action", "target", "agent", "matchString", "shell", "category", "toolInput", "sessionId", "asSessionId", "profile", "tool"] as const).filter(k => input[k] !== undefined)
          if (extra.length > 0) return refuse("invalid_input", `\`rules\` stands alone: give no ${extra.map(k => `\`${k}\``).join(", ")} with it`)
        }
        if (input.agent !== undefined) {
          if (input.target === undefined) return refuse("invalid_input", "`agent` previews a target: give `target` too")
          const extra = (["action", "sessionId", "asSessionId", "profile", "tool", "rules"] as const).filter(k => input[k] !== undefined)
          if (extra.length > 0) return refuse("invalid_input", `\`agent\` previews a target: give no ${extra.map(k => `\`${k}\``).join(", ")} with it`)
          const operator = operatorOfAgentName(input.agent)
          if (operator === undefined) return refuse("invalid_agent", `"${input.agent}" does not name an agent (an agent key such as "drafter", or "operator:drafter")`)
          if (isSession) {
            const own = attestedIdentityOf(callerId, registry.get(callerId!))
            if (!own.identified || own.operator !== operator) return refuse("forbidden_agent", "a session may preview only its own agent")
          }
        }
        if (input.rules === true) {
          return text({ ok: true, ...rulesView(await snapshotNow()) })
        }
      }
      // `asSessionId` is the operator's lens (a caller with no session
      // identity). A session caller may only explain itself or a session in
      // its own subtree, so the tool cannot be used to probe other sessions'
      // ACL / `allowPromptFrom` or whether their ids exist.
      if (input.asSessionId && callerId && input.asSessionId !== callerId) {
        let inSubtree = false
        const seen = new Set<string>()
        let cur: string | undefined = registry.get(input.asSessionId)?.parentSessionId
        while (cur && !seen.has(cur)) {
          if (cur === callerId) {
            inSubtree = true
            break
          }
          seen.add(cur)
          cur = registry.get(cur)?.parentSessionId
        }
        if (!inSubtree) {
          return text(
            {
              ok: false,
              error: "forbidden_as_session",
              message: "asSessionId must be yourself or a session in your own subtree",
            },
            true,
          )
        }
      }
      const selfId = input.asSessionId ?? callerId
      let principal: Principal
      if (!selfId) {
        principal = { kind: "operator", via: "anonymous-local" }
      } else {
        const self = registry.get(selfId)
        if (!self) {
          return text({ ok: false, error: "no_such_session", message: `session "${selfId}" is not in the registry` }, true)
        }
        // An external identifier is a label, evaluated as anonymous (AIP-46
        // rule 7); for an auth profile it explains as the spawn gate treats it.
        principal =
          input.profile && self.kind === "external"
            ? { kind: "operator", via: "anonymous-local" }
            : { kind: "session", session: self }
      }
      if (input.target !== undefined && input.agent !== undefined) {
        const preview = await previewForAgent({
          operator: operatorOfAgentName(input.agent)!,
          loaded: await loadedNow(),
          call: {
            target: input.target,
            ...(input.matchString !== undefined ? { matchString: input.matchString } : {}),
            ...(input.shell !== undefined ? { shell: input.shell } : {}),
            ...(input.category !== undefined ? { category: input.category, categoryVerified: false } : {}),
            ...(input.toolInput !== undefined ? { input: input.toolInput } : {}),
          },
        })
        return text({ ok: true, target: input.target, preview, ...targetNotes(input.target, input.category) })
      }
      if (input.target !== undefined) {
        const chain = agentChainOf(selfId, id => registry.get(id))
        // The gate's own resolution of the loaded rules: an unreadable configuration or a missing seal answers here as it does at the gate.
        const callOf = {
          target: input.target,
          ...(input.matchString !== undefined ? { matchString: input.matchString } : {}),
          ...(input.shell !== undefined ? { shell: input.shell } : {}),
          // The caller names the category: it is only declared, so it can tighten and never loosen.
          ...(input.category !== undefined ? { category: input.category, categoryVerified: false } : {}),
          ...(input.toolInput !== undefined ? { input: input.toolInput } : {}),
        }
        const loaded = await loadedNow()
        // The identity of this target's connection, so the explanation can say whether a condition holds.
        const facts = await identityFactsOf(input.target)
        const settled = resolveLoaded(loaded, () => chain, callOf, undefined, facts)
        const explained = settled.resolution !== undefined
          ? describePolicy(settled.resolution)
          : explainPolicy({ agent: chain.agent, launchers: chain.launchers, rules: (loaded as Exclude<typeof loaded, "unreadable">).input, call: callOf })
        const who = attestedIdentityOf(selfId, selfId === undefined ? undefined : registry.get(selfId))
        // A rule whose condition this explanation cannot read is not a rule that was never written: say so, and say why.
        const conditions = loaded === "unreadable" ? [] : conditionReadings(loaded.input, callOf, facts)
        return text({
          ok: true,
          target: input.target,
          ...explained,
          ...(conditions.length > 0 ? { conditions } : {}),
          ...(settled.reports.length > 0 ? { reports: settled.reports } : {}),
          // Who the rules take this session for: the operator it was launched with, and whether that launch proved it.
          identity: !who.identified
            ? { identified: false, reason: who.reason }
            : { identified: true, operator: who.operator, proved: who.proved,
                ...(who.proved ? {} : { unprovedBecause: registry.get(selfId!)?.operatorProved === false ? "launched_without_proof" : "predates_proof" }) },
          ...targetNotes(input.target, input.category),
        })
      }
      if (input.action === undefined) {
        return text({ ok: false, error: "invalid_input", message: "give `action` or `target`" }, true)
      }
      const action = input.action
      let resource: PermissionResource = { kind: "none" }
      if (input.profile) {
        resource = { kind: "profile", ref: input.profile }
      } else if (input.sessionId) {
        const target = registry.get(input.sessionId)
        if (!target) {
          return text(
            { ok: false, error: "no_such_session", message: `session "${input.sessionId}" is not in the registry` },
            true,
          )
        }
        resource = { kind: "session", session: target }
        if (action === "session.drive") {
          const tool = input.tool ?? "agent_prompt"
          resource = {
            kind: "session",
            session: target,
            drive: { tool, action: DRIVE_TOOL_ACTIONS[tool] ?? "session:control" },
          }
        }
      }
      // The same shared messaging context the enforcement sites build, so
      // explain and enforce cannot drift (including explicit grants).
      const messagingContext = buildMessagingPermissionContext({
        defaults: {
          allowSiblings: allowSiblings === true,
          allowSameWorkspace: allowSameWorkspace !== false,
          peerGroups: peerGroups ?? [],
          peerBinding: peerBinding ?? "slug",
          agentInterrupt: allowInterrupt ? "allow" : "deny",
          ...(anonymousSend ? { anonymousSend } : {}),
          grants: messagingGrants ?? [],
        },
        registry,
        ...(workspaceOfCwd ? { workspaceOfCwd } : {}),
      })
      const decision = decide(principal, action, resource, {
        ...messagingContext,
        ...(input.profile
          ? {
              profiles: {
                callerAllowed: callerProfileSet({
                  caller: selfId ? registry.get(selfId) : undefined,
                  shared: sharedProfiles ?? (await defaultSharedProfiles()),
                }),
              },
            }
          : {}),
      })
      return text({
        ok: true,
        principal:
          principal.kind === "session"
            ? { kind: "session", sessionId: principal.session.id }
            : { kind: principal.kind, ...(principal.kind === "operator" ? { via: principal.via } : {}) },
        decision,
        action: PERMISSION_ACTION_INFO[action],
      })
    },
  )
}

/** `defaults.spawn.sharedProfiles`, read per call; a missing or malformed config gives none. */
async function defaultSharedProfiles(): Promise<readonly string[]> {
  try {
    return (await loadConfig()).defaults?.spawn?.sharedProfiles ?? []
  } catch {
    return []
  }
}

/** What the explanation says about a target the rules do not decide as usual: the same words for a session and for an agent name. */
export function targetNotes(target: string, category: string | undefined): Record<string, string> {
  const name = target.startsWith("agentproto/") ? target.slice("agentproto/".length) : undefined
  return {
    ...(name === "created_tool_call"
      ? { createdToolNote: "a created tool is always asked: the agent writes it, so its name does not say what it does. A rule can refuse it (deny); an allow or an ask rule changes nothing." }
      : {}),
    ...(name !== undefined && isAnswerTool(name)
      ? { answerToolNote: "the tools that ask for, wait on and answer approvals are never held by a rule: a rule that asked for an approval first would leave that approval impossible to open or answer." }
      : {}),
    ...(category !== undefined
      ? { categoryNote: "category was given by the caller and is read as declared only: a category rule can tighten the answer, never allow" }
      : {}),
  }
}
