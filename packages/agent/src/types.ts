/**
 * AIP-42 AgentDefinition + AgentHandle.
 *
 * `AgentDefinition` was generated from
 * `resources/aip-42/draft/AGENT.schema.json` via json-schema-to-typescript.
 * `AgentHandle` is the readonly view of the same shape; tighten it
 * by hand for fields that get defaults applied in build().
 */

/**
 * AIP-54 ref primitive: string shorthand or { ref | file | inline }.
 */
export type AnyRef =
  | string
  | {
      ref?: string
      file?: string
      inline?: {
        [k: string]: unknown
      }
    }
/**
 * Structured server ref (AIP-42 mcpToolRef): offers the tools of one server,
 * optionally narrowed. A tool is named `<server>/<name>`; `allow`/`deny` hold
 * the `<name>` part only, and a denied name is never offered.
 */
export interface McpToolRef {
  kind: "mcp"
  server: string
  allow?: string[]
  deny?: string[]
}
/**
 * AIP-14/AIP-54 ref, or a structured server ref.
 */
export type ToolRef = AnyRef | McpToolRef
export type ActionRef =
  | string
  | {
      action?: string
      ref?: string
      inputs?: {
        [k: string]: unknown
      }
      [k: string]: unknown
    }
export type ModelRef =
  | string
  | {
      ref?: string
      inline?: {
        [k: string]: unknown
      }
      temperature?: number
      max_tokens?: number
      top_p?: number
      [k: string]: unknown
    }

/**
 * Validates the YAML frontmatter portion of an AIP-42 AGENT.md manifest. Composes identity, persona, model, tools, actions, skills, workflows, runner, memory, governance, policy, routines into a single runnable definition.
 */
export interface AgentDefinition {
  schema: "agent/v1"
  /**
   * Machine identifier. Optional @<owner>/ prefix. Unique within the registry that hosts the agent.
   */
  id: string
  /**
   * One-paragraph purpose.
   */
  description: string
  /**
   * Spec version of THIS file.
   */
  version?: string
  /**
   * Parent AGENT this extends. Inherits all fields; child overrides win.
   */
  extends?:
    | string
    | {
        ref?: string
        file?: string
        inline?: {
          [k: string]: unknown
        }
      }
  /**
   * The brain — provider/model id string or structured ref.
   */
  model:
    | string
    | {
        ref?: string
        inline?: {
          [k: string]: unknown
        }
        temperature?: number
        max_tokens?: number
        top_p?: number
        [k: string]: unknown
      }
  /**
   * AIP-23 identity ref. Defaults to host policy.
   */
  identity?:
    | string
    | {
        ref?: string
        file?: string
        inline?: {
          name?: string
          email?: string
        }
        [k: string]: unknown
      }
  /**
   * AIP-25 persona ref.
   */
  persona?:
    | string
    | {
        ref?: string
        file?: string
        inline?: {
          [k: string]: unknown
        }
      }
  /**
   * AIP-17 runtime engine ref.
   */
  runner?:
    | string
    | {
        ref?: string
        file?: string
        inline?: {
          [k: string]: unknown
        }
      }
  /**
   * AIP-14 tool refs, or structured server refs { kind: mcp, server, allow?, deny? }. A tool is named <server>/<name> (AIP-54 tool-body); deny wins.
   */
  tools?: ToolRef[]
  /**
   * Explicit action allow-list. POLICY checks union of this + tools' implements.
   */
  actions?: {
    granted?: ActionRef[]
  }
  /**
   * AIP-3 skill refs.
   */
  skills?: AnyRef[]
  /**
   * AIP-15 workflow refs.
   */
  workflows?: AnyRef[]
  /**
   * AIP-41 routine refs that auto-fire this agent.
   */
  routines?: AnyRef[]
  /**
   * Sub-agents this agent may dispatch to (council pattern, AIP-24).
   */
  delegates_to?: AnyRef[]
  memory?: MemoryConfig
  /**
   * AIP-54 ref primitive: string shorthand or { ref | file | inline }.
   */
  governance?:
    | string
    | {
        ref?: string
        file?: string
        inline?: {
          [k: string]: unknown
        }
      }
  /**
   * AIP-54 ref primitive: string shorthand or { ref | file | inline }.
   */
  policy?:
    | string
    | {
        ref?: string
        file?: string
        inline?: {
          [k: string]: unknown
        }
      }
  /**
   * Free-form numeric trait scores (0-10).
   */
  traits?: {
    [k: string]: number
  }
  /**
   * How much the agent acts vs asks. 0 = always asks, 10 = full autonomy.
   */
  autonomy?: number
  /**
   * Hard rules the agent MUST decline / escalate. Surfaced into system prompt.
   */
  boundaries?: string[]
  /**
   * Lifecycle hooks. AIP-37 event name -> action-ref(s) to invoke.
   */
  on?: {
    [k: string]: ActionRef | ActionRef[]
  }
  publish?: {
    visibility?: "private" | "unlisted" | "public"
    registry?: string
  }
  tags?: string[]
  /**
   * Per-agent behaviours, keyed by the spec id of the AIP that defines each
   * one (for example `follow-up/v1`). Each block is validated by that AIP.
   */
  behaviors?: {
    [k: string]: {
      [k: string]: unknown
    }
  }
  metadata?: {
    [k: string]: unknown
  }
}
/**
 * Memory configuration.
 */
export interface MemoryConfig {
  /**
   * AIP-72 memory items for this agent. When false, the agent MUST NOT write
   * any memory item, and the host projects none into its sessions.
   */
  enabled?: boolean
  /**
   * The AIP-72 memory store the agent's items are read from and proposed
   * to: a workspace-relative path to a reference-layout directory, or a
   * host-resolved store id. Host default when omitted.
   */
  store?: string
  /**
   * Scope anchors in formatted form (`global`, `project:<slug>`,
   * `agent:<slug>`...) added to the ones the host resolves for a session.
   */
  anchors?: string[]
  scope?: "per-conversation" | "per-thread" | "per-workspace" | "none"
  retention_turns?: number
  semantic?: {
    enabled?: boolean
    embedder?: ModelRef
    top_k?: number
  }
}

export type AgentHandle = Readonly<AgentDefinition>
