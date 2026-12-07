/**
 * Safe compiler for the step body (§1.4). It does not execute anything and does not use an MDX runtime: it splits
 * the text into raw markdown and a fixed list of components, and reports everything else (import, export, `{…}`
 * expressions, raw HTML, unknown components) as an issue.
 */

export type SafeNode =
  | { type: "markdown"; value: string }
  | { type: "component"; name: ComponentName; props: Record<string, string>; children: SafeNode[] }

export const COMPONENTS = {
  Prompt: { attrs: [], required: [], paired: false },
  Field: { attrs: ["id"], required: ["id"], paired: false },
  Cards: { attrs: ["control"], required: ["control"], paired: false },
  Choice: { attrs: ["control"], required: ["control"], paired: false },
  Hint: { attrs: [], required: [], paired: true },
  Block: { attrs: ["id"], required: ["id"], paired: false },
  EngineOnly: { attrs: [], required: [], paired: true },
} as const satisfies Record<string, { attrs: readonly string[]; required: readonly string[]; paired: boolean }>
export type ComponentName = keyof typeof COMPONENTS

export interface MdxIssue {
  line: number
  message: string
}
export interface MdxResult {
  tree: SafeNode[]
  issues: MdxIssue[]
}

const isComponent = (n: string): n is ComponentName => Object.prototype.hasOwnProperty.call(COMPONENTS, n)

export function compileMdx(source: string): MdxResult {
  const issues: MdxIssue[] = []
  const root: SafeNode[] = []
  const stack: { name: ComponentName; line: number; children: SafeNode[]; props: Record<string, string> }[] = []
  let text = ""
  let i = 0
  const n = source.length
  const lineAt = (idx: number) => source.slice(0, idx).split("\n").length
  const issue = (idx: number, message: string) => issues.push({ line: lineAt(idx), message })
  const sink = () => (stack.length ? stack[stack.length - 1]!.children : root)
  const flush = () => {
    if (text !== "") sink().push({ type: "markdown", value: text })
    text = ""
  }

  while (i < n) {
    const atLineStart = i === 0 || source[i - 1] === "\n"
    if (atLineStart) {
      const rest = source.slice(i, source.indexOf("\n", i) === -1 ? n : source.indexOf("\n", i))
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(rest)
      if (fence) {
        // A fenced code block is copied verbatim up to its closing fence.
        const marker = fence[1]!
        let j = source.indexOf("\n", i)
        j = j === -1 ? n : j + 1
        while (j < n) {
          const end = source.indexOf("\n", j) === -1 ? n : source.indexOf("\n", j)
          const line = source.slice(j, end)
          j = end === n ? n : end + 1
          if (new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(line)) break
        }
        text += source.slice(i, j)
        i = j
        continue
      }
      if (/^(import|export)\s/.test(rest)) {
        issue(i, `"${rest.split(/\s/)[0]}" is not allowed in a step body`)
        text += rest + (source.indexOf("\n", i) === -1 ? "" : "\n")
        i += rest.length + 1
        continue
      }
    }
    const ch = source[i]!
    if (ch === "\\" && i + 1 < n) {
      text += ch + source[i + 1]
      i += 2
      continue
    }
    if (ch === "`") {
      let run = 1
      while (source[i + run] === "`") run++
      const close = source.indexOf("`".repeat(run), i + run)
      if (close !== -1) {
        text += source.slice(i, close + run)
        i = close + run
        continue
      }
      text += "`".repeat(run)
      i += run
      continue
    }
    if (ch === "{" || ch === "}") {
      issue(i, "expressions in braces are not allowed")
      text += ch
      i++
      continue
    }
    if (ch === "<" && /[A-Za-z/!?]/.test(source[i + 1] ?? "")) {
      const close = /^<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z][A-Za-z0-9-]*\s*=\s*(?:"[^"{}\n]*"|'[^'{}\n]*'))*)\s*(\/?)>/.exec(source.slice(i))
      if (!close) {
        issue(i, "raw HTML, a comment or a malformed tag is not allowed")
        text += ch
        i++
        continue
      }
      const [whole, slash, name, attrText, selfClose] = close as unknown as [string, string, string, string, string]
      if (!isComponent(name)) {
        issue(i, `unknown component <${name}> (raw HTML is not allowed)`)
        i += whole.length
        continue
      }
      const spec = COMPONENTS[name]
      if (slash) {
        const top = stack[stack.length - 1]
        if (!top || top.name !== name) issue(i, `unexpected </${name}>`)
        else {
          flush()
          stack.pop()
          sink().push({ type: "component", name, props: top.props, children: top.children })
        }
        i += whole.length
        continue
      }
      const props: Record<string, string> = {}
      for (const m of attrText.matchAll(/([A-Za-z][A-Za-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const key = m[1]!
        if (!(spec.attrs as readonly string[]).includes(key)) issue(i, `<${name}> has no attribute "${key}"`)
        else props[key] = m[2] ?? m[3] ?? ""
      }
      for (const req of spec.required) if (!(req in props)) issue(i, `<${name}> needs the attribute "${req}"`)
      flush()
      if (spec.paired) {
        if (selfClose) issue(i, `<${name}> needs content and a closing tag`)
        else stack.push({ name, line: lineAt(i), children: [], props })
      } else {
        if (!selfClose) issue(i, `<${name}> must be self-closing`)
        sink().push({ type: "component", name, props, children: [] })
      }
      i += whole.length
      continue
    }
    text += ch
    i++
  }
  flush()
  for (const open of stack) issues.push({ line: open.line, message: `<${open.name}> is never closed` })
  return { tree: root, issues }
}

/** Every component node of a tree, depth first. */
export function walkComponents(tree: SafeNode[]): Extract<SafeNode, { type: "component" }>[] {
  const out: Extract<SafeNode, { type: "component" }>[] = []
  for (const node of tree) {
    if (node.type !== "component") continue
    out.push(node, ...walkComponents(node.children))
  }
  return out
}
