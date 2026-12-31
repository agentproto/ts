/**
 * The open library of MCP servers: what a source returns, what a probe learns, and how an entry becomes a connector.
 * A library entry is only a claim made by whoever published it; nothing here vouches for it.
 */

import type { ExternalConnectorMcp } from "@agentproto/connector"

export type LibraryTransport = "http" | "sse"

export interface LibraryEntry {
  /** The source that listed it (`official-registry`). */
  source: string
  /** The name it is published under (`com.example/tool`). */
  name: string
  title?: string
  description: string
  /** The full https address of the server. */
  url: string
  transport: LibraryTransport
  /** Who published it, as the source states it (`example.com`, or `github.com/someone`). Never a proof of anything else. */
  publisher: string
  /** The publisher's name, read as a domain, is the host of the address or a parent of it. This says who speaks, not that the tool is safe. */
  publisherConfirmed: boolean
  /** The listing says a header (a key) is required to call it. */
  needsHeader: boolean
}

export interface LibrarySource {
  id: string
  /** Entries whose name matches. The words go to this source and nowhere else. */
  search(query: string, signal: AbortSignal): Promise<LibraryEntry[]>
}

export interface ProbedTool {
  name: string
  readOnlyHint?: boolean
}

export type ProbeStatus =
  /** Answers without an account. */
  | "open"
  /** Wants an account, and the publisher's sign-in lets a program register itself or present a client identity document. */
  | "sign-in"
  /** Wants an account, and an application must be created with the publisher first. */
  | "needs-client"
  /** Wants a key, or a sign-in that could not be read. */
  | "needs-key"
  | "unreachable"

export interface ProbeResult {
  status: ProbeStatus
  /** Known only when the server answered without an account. */
  tools?: ProbedTool[]
  /** Why it is unreachable, or why a document was not followed. */
  reason?: string
}

export interface LibraryHit {
  entry: LibraryEntry
  probe: ProbeResult
}

/** The library entry as the shared connector format; the address and the transport are the only things it knows. */
export function toExternalConnector(entry: LibraryEntry): ExternalConnectorMcp {
  const slug = entry.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "mcp"
  return { kind: "external", slug, serverUrl: entry.url, transport: entry.transport }
}
