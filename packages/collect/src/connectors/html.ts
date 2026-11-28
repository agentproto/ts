/**
 * A small, forgiving HTML tokenizer and tree builder. It is not a full HTML5
 * parser: it handles what article extraction needs (nesting, void elements,
 * raw-text elements, comments, entities, implied end tags) and never throws on
 * malformed input.
 */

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
}

export type HtmlNode = HtmlElement | HtmlText

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"])

/** Elements whose content is text up to the matching end tag. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "noscript", "template"])

/** A start tag of these closes an open `<p>`. */
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
])

/** Deepest nesting kept as a tree; beyond it, nodes attach to the deepest element. */
const MAX_DEPTH = 400

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
  hellip: "…", mdash: "\u2014", ndash: "\u2013", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  laquo: "«", raquo: "»", middot: "·", bull: "•", euro: "€", pound: "£", yen: "¥",
  cent: "¢", deg: "°", times: "×", divide: "÷", eacute: "é", egrave: "è", ecirc: "ê",
  agrave: "à", acirc: "â", ccedil: "ç", ocirc: "ô", ucirc: "û", ugrave: "ù", icirc: "î",
  iuml: "ï", euml: "ë", uuml: "ü", ouml: "ö", auml: "ä", szlig: "ß", ntilde: "ñ",
}

export function decodeEntities(input: string): string {
  if (!input.includes("&")) return input
  return input.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�"
      return String.fromCodePoint(code)
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(source))) {
    const name = m[1]!.toLowerCase()
    if (name in attrs) continue
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "")
  }
  return attrs
}

/** Index of the `>` that ends a tag starting at `from`, skipping quoted attribute values. */
function tagEnd(html: string, from: number): number {
  let quote = ""
  for (let i = from; i < html.length; i++) {
    const c = html[i]!
    if (quote) {
      if (c === quote) quote = ""
    } else if (c === '"' || c === "'") quote = c
    else if (c === ">") return i
  }
  return -1
}

export function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = { type: "element", tag: "#root", attrs: {}, children: [] }
  const stack: HtmlElement[] = [root]
  const top = () => stack[stack.length - 1]!
  const addText = (value: string) => {
    if (!value) return
    const parent = top()
    const last = parent.children[parent.children.length - 1]
    if (last?.type === "text") last.value += value
    else parent.children.push({ type: "text", value, parent })
  }
  const closeTo = (tag: string): boolean => {
    for (let i = stack.length - 1; i > 0; i--) {
      if (stack[i]!.tag === tag) {
        stack.length = i
        return true
      }
    }
    return false
  }
  const inScope = (tag: string): boolean => {
    for (let i = stack.length - 1; i > 0; i--) {
      const t = stack[i]!.tag
      if (t === tag) return true
      // A block boundary stops the search for an implied end tag.
      if (t === "div" || t === "td" || t === "th" || t === "table" || t === "body" || t === "article" || t === "section") return false
    }
    return false
  }

  let i = 0
  const n = html.length
  while (i < n) {
    const lt = html.indexOf("<", i)
    if (lt === -1) {
      addText(decodeEntities(html.slice(i)))
      break
    }
    if (lt > i) addText(decodeEntities(html.slice(i, lt)))
    i = lt
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4)
      i = end === -1 ? n : end + 3
      continue
    }
    if (html.startsWith("<![CDATA[", i)) {
      const end = html.indexOf("]]>", i + 9)
      addText(html.slice(i + 9, end === -1 ? n : end))
      i = end === -1 ? n : end + 3
      continue
    }
    const next = html[i + 1] ?? ""
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", i)
      i = end === -1 ? n : end + 1
      continue
    }
    if (next === "/") {
      const end = html.indexOf(">", i)
      const name = /^<\/\s*([a-zA-Z][^\s/>]*)/.exec(html.slice(i, end === -1 ? n : end + 1))
      if (name) closeTo(name[1]!.toLowerCase())
      i = end === -1 ? n : end + 1
      continue
    }
    if (!/[a-zA-Z]/.test(next)) {
      // A lone "<" is text.
      addText("<")
      i += 1
      continue
    }
    const end = tagEnd(html, i + 1)
    if (end === -1) {
      addText(decodeEntities(html.slice(i)))
      break
    }
    const inner = html.slice(i + 1, end)
    const nameMatch = /^([a-zA-Z][^\s/>]*)/.exec(inner)!
    const tag = nameMatch[1]!.toLowerCase()
    const selfClosing = inner.endsWith("/")
    const attrs = parseAttrs(inner.slice(nameMatch[0].length))
    i = end + 1

    // Implied end tags.
    if (CLOSES_P.has(tag) && inScope("p")) closeTo("p")
    if (tag === "li" && inScope("li")) closeTo("li")
    if ((tag === "dt" || tag === "dd") && (inScope("dt") || inScope("dd"))) closeTo(inScope("dt") ? "dt" : "dd")
    if ((tag === "td" || tag === "th") && (inScope("td") || inScope("th"))) closeTo(inScope("td") ? "td" : "th")
    if (tag === "tr" && inScope("tr")) closeTo("tr")
    if (tag === "option" && inScope("option")) closeTo("option")

    const parent = stack.length > MAX_DEPTH ? stack[MAX_DEPTH]! : top()
    const el: HtmlElement = { type: "element", tag, attrs, children: [], parent }
    parent.children.push(el)

    if (VOID.has(tag) || selfClosing) continue
    if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, "i")
      const rest = html.slice(i)
      const m = close.exec(rest)
      const body = m ? rest.slice(0, m.index) : rest
      if (body) el.children.push({ type: "text", value: tag === "script" || tag === "style" ? body : decodeEntities(body), parent: el })
      i += m ? m.index + m[0].length : rest.length
      continue
    }
    if (stack.length <= MAX_DEPTH) stack.push(el)
  }
  return root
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

export function collapse(text: string): string {
  return text.replace(/[\s ]+/g, " ").trim()
}
