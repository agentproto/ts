/**
 * A light element tree over the HTML5 parser (`parse5`): spec-compliant
 * tokenizing, nesting and entity decoding, then a bounded copy into a small
 * structure the extractor can walk. The copy caps the number of nodes and
 * flattens elements nested deeper than `MAX_DEPTH`, so no later pass can
 * recurse without bound.
 */
import { type DefaultTreeAdapterMap, defaultTreeAdapter, parse } from "parse5"

export interface HtmlText {
  type: "text"
  value: string
  parent?: HtmlElement
}

export interface HtmlElement {
  type: "element"
  tag: string
  attrs: Record<string, string>
  children: HtmlNode[]
  parent?: HtmlElement
  /** Set by the extractor: this element or an ancestor is noise. */
  dead?: boolean
}

export type HtmlNode = HtmlElement | HtmlText

/** Deepest nesting kept as a tree; deeper elements are merged into their ancestor. */
export const MAX_DEPTH = 200
export const DEFAULT_MAX_NODES = 150_000
/**
 * Most tree operations (element and text creation, moves) the parser may make.
 * It bounds the parser's own repair work, whatever the markup. Measured on
 * 5 MiB of adversarial markup, the parser took up to about 1.6 s before it, and
 * this ceiling sits above a legitimate 5 MiB page.
 */
export const DEFAULT_MAX_PARSE_OPS = 3_000_000

/** The parser went over its operation budget: the page is too tangled to read. */
export class TooComplexError extends Error {
  readonly code = "TOO_COMPLEX"
  constructor() {
    super("page is too complex to parse within its work budget")
    this.name = "TooComplexError"
  }
}

type Adapter = typeof defaultTreeAdapter

/** The default tree adapter, counting every operation that builds or moves nodes. */
function budgetedAdapter(limit: number): Adapter {
  let ops = 0
  const tick = () => {
    if (++ops > limit) throw new TooComplexError()
  }
  const a = defaultTreeAdapter
  return {
    ...a,
    createElement: (...args) => (tick(), a.createElement(...args)),
    createCommentNode: (...args) => (tick(), a.createCommentNode(...args)),
    appendChild: (...args) => (tick(), a.appendChild(...args)),
    insertBefore: (...args) => (tick(), a.insertBefore(...args)),
    insertText: (...args) => (tick(), a.insertText(...args)),
    insertTextBefore: (...args) => (tick(), a.insertTextBefore(...args)),
    detachNode: (...args) => (tick(), a.detachNode(...args)),
    adoptAttributes: (...args) => (tick(), a.adoptAttributes(...args)),
  }
}

type P5Node = DefaultTreeAdapterMap["node"]

export interface ParsedHtml {
  root: HtmlElement
  /** The node cap was reached: the rest of the page was left out. */
  capped: boolean
  /** The parser's work budget ran out: the tree is empty. */
  tooComplex?: boolean
}

export interface ParseHtmlOptions {
  maxNodes?: number
  maxOps?: number
  /** An element whose subtree is not worth copying (page furniture): it is kept as an empty shell. */
  skip?: (el: HtmlElement) => boolean
}

export function parseHtml(html: string, options: ParseHtmlOptions = {}): ParsedHtml {
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES
  let document: DefaultTreeAdapterMap["document"]
  try {
    document = parse(html, { treeAdapter: budgetedAdapter(options.maxOps ?? DEFAULT_MAX_PARSE_OPS) })
  } catch (e) {
    if (e instanceof TooComplexError) return { root: { type: "element", tag: "#root", attrs: {}, children: [] }, capped: true, tooComplex: true }
    throw e
  }
  const root: HtmlElement = { type: "element", tag: "#root", attrs: {}, children: [] }
  let count = 0
  let capped = false
  // Iterative, so a very deep document cannot overflow the stack.
  const pending: Array<{ node: P5Node; parent: HtmlElement; depth: number }> = []
  const push = (nodes: P5Node[], parent: HtmlElement, depth: number) => {
    for (let i = nodes.length - 1; i >= 0; i--) pending.push({ node: nodes[i]!, parent, depth })
  }
  push(document.childNodes as P5Node[], root, 0)
  while (pending.length) {
    const { node, parent, depth } = pending.pop()!
    if (node.nodeName === "#text") {
      if (++count > maxNodes) {
        capped = true
        break
      }
      const value = (node as DefaultTreeAdapterMap["textNode"]).value
      const last = parent.children[parent.children.length - 1]
      if (last?.type === "text") last.value += value
      else parent.children.push({ type: "text", value, parent })
      continue
    }
    if (node.nodeName.startsWith("#")) continue
    const source = node as DefaultTreeAdapterMap["element"]
    if (++count > maxNodes) {
      capped = true
      break
    }
    const attrs: Record<string, string> = {}
    for (const a of source.attrs) if (!(a.name in attrs)) attrs[a.name] = a.value
    const el: HtmlElement = { type: "element", tag: source.tagName, attrs, children: [], parent }
    if (depth >= MAX_DEPTH) {
      // Too deep to keep as a level: furniture is still left out, anything else is merged into its ancestor.
      if (!options.skip?.(el)) push(source.childNodes as P5Node[], parent, depth)
      continue
    }
    parent.children.push(el)
    if (options.skip?.(el)) continue
    push(source.childNodes as P5Node[], el, depth + 1)
  }
  return { root, capped }
}

export function* walk(node: HtmlElement): Generator<HtmlElement> {
  const pending: HtmlNode[] = [node]
  while (pending.length) {
    const cur = pending.pop()!
    if (cur.type !== "element") continue
    yield cur
    for (let k = cur.children.length - 1; k >= 0; k--) pending.push(cur.children[k]!)
  }
}

/** Concatenated text of a subtree, with no block structure. Script and style content is skipped. */
export function textOf(node: HtmlNode): string {
  if (node.type === "text") return node.value
  if (node.tag === "script" || node.tag === "style") return ""
  let out = ""
  for (const c of node.children) out += textOf(c)
  return out
}

/** Raw text of an element that holds code or data (a script). */
export function rawTextOf(node: HtmlElement): string {
  return node.children.map((c) => (c.type === "text" ? c.value : "")).join("")
}

export function collapse(text: string): string {
  return text.replace(/[\s ]+/g, " ").trim()
}
