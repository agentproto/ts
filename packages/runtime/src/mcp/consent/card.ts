/**
 * The card of a proposed MCP import: a fixed sentence written by the daemon (`act`) and the whole
 * canonical content (`block`), which the Telegram bridge sends as plain text with the block in a `pre`
 * entity and no link preview. Nothing is ever cut: a content that does not fit is refused.
 */

import { isLoaderEnv } from "../loader-env.js"
import { importContentHash, serialiseImportContent, type McpImportContent } from "./content.js"

/** Telegram takes 4096 characters; the rest is room for the outcome line added on close. */
export const MCP_IMPORT_CARD_MAX = 3800

export interface McpImportCard {
  act: string
  block: string
}

const quoted = (value: string): string => JSON.stringify(value)

export function renderImportCard(content: McpImportContent, askedBy: string): McpImportCard {
  const stdio = content.transport === "stdio"
  const destination = stdio ? [content.command, ...content.args.map(quoted)].join(" ") : content.url
  const act = [
    "Request to add an MCP server. Nothing is saved, started or contacted by this request.",
    `Asked by: ${askedBy}.`,
    ...(stdio
      ? ["This is a program on this computer. It can be changed later: this approval has no hold on what it does tomorrow."]
      : []),
  ].join("\n\n")

  const lines = [`Alias: ${content.alias}`, `Transport: ${content.transport}`]
  if (content.transport === "stdio") {
    lines.push(`Program: ${content.command}`)
    if (content.args.length === 0) lines.push("Arguments: none")
    content.args.forEach((arg, i) => lines.push(`Argument ${i + 1}: ${quoted(arg)}`))
  } else {
    const url = new URL(content.url)
    lines.push(`URL: ${content.url}`, `Host: ${url.hostname}`, `Port: ${url.port || (url.protocol === "https:" ? "443 (default)" : "80 (default)")}`)
    if (url.protocol === "http:") lines.push("Not encrypted (http).")
  }
  const tools = content.allowTools === null ? "all tools" : content.allowTools.length === 0 ? "none" : content.allowTools.join(", ")
  lines.push(`Allowed tools: ${tools}`, `Read-only requested: ${content.readOnly ? "yes" : "no"}`)
  const names = [...content.envNames.map(name => ({ kind: "Variable", name })), ...content.headerNames.map(name => ({ kind: "Header", name }))]
  if (names.length === 0) lines.push("Variables and headers: none")
  for (const { kind, name } of names) {
    lines.push(`${kind} ${name}`, `  goes to: ${destination}`, "  value to provide yourself, kept in the system keychain")
    if (kind === "Variable" && isLoaderEnv(name)) lines.push("  warning: this variable changes which code runs")
  }
  lines.push(`SHA-256: ${importContentHash(serialiseImportContent(content))}`)
  return { act, block: lines.join("\n") }
}

/** The text exactly as the bridge sends it. */
export const importCardText = (card: McpImportCard): string => `${card.act}\n\n${card.block}`
