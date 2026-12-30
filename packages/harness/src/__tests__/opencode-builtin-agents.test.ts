import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { OPENCODE_BUILTIN_VERSION, opencodeBuiltinAgents, readOpencodeConfigs, withOpencodeAskLines, type OpencodeBuiltinAgents } from "../opencode-permission.js"

type B = Record<string, unknown>
const parse = (s: string | undefined) => JSON.parse(s ?? "{}")
const PINNED = ["-y", "@opencode/cli@2.7.0", "--print-logs", "--log-level", "error", "acp"]
const known = (home = "/h"): OpencodeBuiltinAgents => opencodeBuiltinAgents(PINNED, { HOME: home })
const agentsOf = (b: OpencodeBuiltinAgents) => ("agents" in b ? b.agents : {})
const ask = (prior: string | undefined, keys: string[], files: Parameters<typeof withOpencodeAskLines>[2] = [], builtin = known()) => withOpencodeAskLines(prior, keys, files, builtin)
const f = (file: string, value: B, global?: true) => ({ file, value, ...(global ? { global } : {}) })

/** The rule lists `opencode debug agents` printed for OpenCode 2.7.0 (a clean config, HOME=/h), before the two trailing `browser` denies every agent ends with. */
const MEASURED: Record<string, Array<[string, string, string]>> = {
  build: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["question", "*", "allow"]],
  compaction: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"]],
  explore: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["*", "*", "deny"], ["shell", "*", "allow"], ["grep", "*", "allow"], ["glob", "*", "allow"], ["webfetch", "*", "allow"], ["websearch", "*", "allow"], ["read", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["execute", "*", "allow"], ["subagent", "*", "deny"], ["external_directory", "*", "allow"]],
  general: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["question", "*", "deny"]],
  plan: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["question", "*", "allow"], ["edit", "*", "deny"], ["edit", "/h/.opencode/plan/*", "allow"], ["opencode_api", "*", "deny"]],
  summary: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["*", "*", "deny"]],
  title: [["*", "*", "allow"], ["read", "*.env", "ask"], ["read", "*.env.*", "ask"], ["read", "*.env.example", "allow"], ["*", "*", "deny"]],
}
const TRAILING: Array<[string, string, string]> = [["browser", "*", "deny"], ["skill", "browser", "deny"]]

describe("the built-in agents of the pinned OpenCode, as measured", () => {
  it("the table rebuilds the rule lists `opencode debug agents` printed, for the agents that have a block of their own", () => {
    const agents = agentsOf(known())
    expect(Object.keys(agents).sort()).toEqual(["build", "compaction", "explore", "general", "plan", "summary", "title"])
    expect(agents.plan).toMatchObject({ edit: { "*": "deny", "/h/.opencode/plan/*": "allow" } })
    expect(agents.explore).toMatchObject({ "*": "deny", execute: "allow", subagent: "deny" })
    expect(agents.general).toMatchObject({ question: "deny" })
    expect(agents.plan).toMatchObject({ opencode_api: "deny" })
  })

  it("the plan directory is the session's HOME, as OpenCode joins it (measured: a trailing slash and `..` are normalised, a symlink is kept, an unset HOME is the account's home)", () => {
    expect(agentsOf(opencodeBuiltinAgents(PINNED, { HOME: "/x/y/" })).plan).toMatchObject({ edit: { "/x/y/.opencode/plan/*": "allow" } })
    expect(agentsOf(opencodeBuiltinAgents(PINNED, { HOME: "/x/y/../z" })).plan).toMatchObject({ edit: { "/x/z/.opencode/plan/*": "allow" } })
    expect(agentsOf(opencodeBuiltinAgents(PINNED, {})).plan).toMatchObject({ edit: { [`${homedir()}/.opencode/plan/*`]: "allow" } })
  })

  it("another version, no pinned version, or a HOME that is not an absolute path: the list is unknown", () => {
    expect(opencodeBuiltinAgents(["-y", "@opencode/cli@2.8.0", "acp"], { HOME: "/h" })).toEqual({ unknown: "version", version: "2.8.0" })
    expect(opencodeBuiltinAgents(["acp"], { HOME: "/h" })).toEqual({ unknown: "version" })
    expect(opencodeBuiltinAgents(PINNED, { HOME: "relative/home" })).toEqual({ unknown: "home" })
  })

  it("an unknown list: nothing is written, the value is returned byte for byte, and the limit says why", () => {
    const prior = '{"model":"x"}'
    const { env, report } = ask(prior, ["edit"], [], { unknown: "version", version: "2.8.0" })
    expect(env).toBe(prior)
    expect(report.limit).toEqual({ kind: "builtin-agents-unknown", reason: "version", version: "2.8.0" })
    expect(report.written).toEqual([])
  })
})

describe("the measured table follows the pinned version", () => {
  it("the version the table was measured on is the one the adapter pins: a bump without a new measure fails here", () => {
    const manifest = readFileSync(new URL("../../../../adapters/opencode/OPENCODE.md", import.meta.url), "utf8")
    const pinned = [...manifest.matchAll(/@opencode\/cli@(\d+\.\d+\.\d+)/g)].map(m => m[1])
    expect(pinned.length).toBeGreaterThan(0)
    for (const v of pinned) expect(v).toBe(OPENCODE_BUILTIN_VERSION)
    expect(manifest).toContain(`range: "=${OPENCODE_BUILTIN_VERSION}"`)
  })
})

describe("a built-in agent's refusal that held without our line holds with it", () => {
  it("an `edit` line: explore, plan, summary and title get their refusal back; build, general and compaction are left alone", () => {
    const { env, report } = ask(undefined, ["edit"])
    const agent = parse(env).agent as Record<string, { permission: B }>
    expect(Object.keys(agent).sort()).toEqual(["explore", "plan", "summary", "title"])
    expect(agent.explore!.permission).toEqual({ edit: "deny" })
    expect(agent.summary!.permission).toEqual({ edit: "deny" })
    expect(agent.plan!.permission).toEqual({ edit: { "*": "deny", "/h/.opencode/plan/*": "ask" } })
    expect(report.restoredDeny).toEqual({ explore: ["edit"], plan: ["edit"], summary: ["edit"], title: ["edit"] })
    expect(report.written).toEqual(["edit"])
  })

  it("a `question` line is not one of ours, but a star line asks it: general keeps its refusal, and so do explore, summary and title (their `*`)", () => {
    const { env } = ask(undefined, ["*"])
    const agent = parse(env).agent as Record<string, { permission: B }>
    expect(agent.general!.permission).toEqual({ question: "deny" })
    expect(agent.summary!.permission).toEqual({ "*": "deny" })
    // explore: its own `*: deny` comes back first, then its allows as questions (an allow is asked, a deny stays)
    expect(Object.entries(agent.explore!.permission)[0]).toEqual(["*", "deny"])
    expect(agent.explore!.permission).toMatchObject({ shell: "ask", webfetch: "ask", execute: "ask", external_directory: "ask" })
    // `subagent` stays refused by the restored `*: deny`: no entry of its own
    expect(agent.explore!.permission.subagent).toBeUndefined()
    expect(agent.plan!.permission).toEqual({ edit: { "*": "deny", "/h/.opencode/plan/*": "ask" }, opencode_api: "deny" })
    expect(agent.build).toBeUndefined()
    expect(agent.compaction).toBeUndefined()
  })

  it("a line on a tool an agent allows or never refuses writes nothing for that agent", () => {
    const { env } = ask(undefined, ["webfetch"])
    // explore allows webfetch; plan, build and general never refused it; summary and title refuse everything, `*: deny`, so their webfetch refusal comes back
    expect(Object.keys(parse(env).agent).sort()).toEqual(["summary", "title"])
    expect(parse(env).agent.summary.permission).toEqual({ webfetch: "deny" })
  })

  it("an operator's allowance for the agent, or at the general level, beats the built-in refusal: it keeps its allowance, and our question applies", () => {
    // at the general level
    const general = ask(undefined, ["edit"], [f("g", { permission: { edit: "allow" } })])
    expect(parse(general.env).permission.edit).toBe("ask")
    expect(parse(general.env).agent?.explore).toBeUndefined()
    expect(parse(general.env).agent?.plan).toBeUndefined()
    // in the agent's own block
    const own = ask(undefined, ["edit"], [f("g", { agent: { explore: { permission: { edit: "allow" } } } })])
    expect(parse(own.env).agent.explore.permission).toEqual({ edit: "ask" })
    expect(own.report.restoredDeny?.explore).toBeUndefined()
  })

  it("an operator's refusal at the general level is not softened, and the built-in one is not restated over it", () => {
    const { env, report } = ask(undefined, ["edit"], [f("g", { permission: { edit: "deny" } })])
    expect(env).toBeUndefined()
    expect(report.keptDeny).toEqual(["edit"])
  })

  it("an agent the operator disabled is not written: a block would bring it back (measured)", () => {
    const { env } = ask(undefined, ["edit"], [f("g", { agent: { plan: { disable: true } } })])
    expect(parse(env).agent.plan).toBeUndefined()
    expect(parse(env).agent.explore).toBeDefined()
    // a stronger layer that enables it again counts
    const back = ask(undefined, ["edit"], [f("g", { agent: { plan: { disable: true } } }), f("p", { agent: { plan: { disable: false } } })])
    expect(parse(back.env).agent.plan).toBeDefined()
  })

  const mdFiles = (...names: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "oc-md-"))
    mkdirSync(join(dir, ".opencode", "agents"), { recursive: true })
    for (const n of names) writeFileSync(join(dir, ".opencode", "agents", `${n}.md`), "---\ndescription: mine\n---\nbody\n")
    return readOpencodeConfigs({ projectFiles: ["opencode.json", ".opencode/opencode.json"] } as never, dir, {})
  }

  it("a markdown file named like a built-in agent that has a refusal to put back: no line at all, the limit names the agent and the file", () => {
    const files = mdFiles("explore")
    const { env, report } = ask(undefined, ["edit"], files)
    expect(env).toBeUndefined()
    expect(report.written).toEqual([])
    expect(report.limit).toMatchObject({ kind: "builtin-agent-overridden", agents: ["explore"] })
    expect((report.limit as { files: string[] }).files[0]).toMatch(/explore\.md$/)
  })

  it("the same file when nothing is to be put back for that agent (explore allows shell): the lines stay written", () => {
    const { env, report } = ask(undefined, ["shell"], mdFiles("explore"))
    expect(parse(env).permission.shell).toBe("ask")
    expect(report.limit).toBeUndefined()
    expect(report.agentsNotWritten).toEqual(["explore"])
  })

  it("a markdown file with the name of no built-in agent, or an agent disabled in JSON: nothing changes", () => {
    const { env, report } = ask(undefined, ["edit"], mdFiles("zzmine"))
    expect(report.limit).toBeUndefined()
    // an agent known only by its markdown file is reported too
    expect(report.agentsNotWritten).toEqual(["zzmine"])
    expect(parse(env).agent.explore).toBeDefined()
    expect(parse(ask(undefined, ["edit"], [f("g", { agent: { explore: { disable: true } } })]).env).agent.explore).toBeUndefined()
  })

  it("a name that is neither a built-in nor defined by the operator is never created", () => {
    const files = [f("g", { agent: { mine: { description: "x", permission: { edit: "allow" } } } })]
    const { env } = ask(undefined, ["*", "edit"], files)
    expect(Object.keys(parse(env).agent).sort()).toEqual(["explore", "mine", "plan", "general", "summary", "title"].sort())
  })
})

describe("which written questions only our line raised, with the built-in agents in play", () => {
  it("an agent's built-in refusal asks nothing: the question on `edit`, born of our line (the plan folder's exception, asked), is releasable like any other", () => {
    expect(ask(undefined, ["edit"]).report.releasable).toEqual(["edit"])
    expect(ask(undefined, ["edit", "webfetch", "shell"]).report.releasable).toEqual(["edit", "webfetch", "shell"])
  })

  it("a question that existed without us is never released: an operator's ask, in the general block or in a built-in agent's own block", () => {
    expect(ask(undefined, ["edit"], [f("g", { permission: { edit: "ask" } })]).report.releasable).toEqual([])
    expect(ask(undefined, ["edit"], [f("g", { agent: { explore: { permission: { edit: "ask" } } } })]).report.releasable).toEqual([])
    expect(ask(undefined, ["edit"], [f("g", { agent: { plan: { permission: { edit: { "/x/*": "ask" } } } } })]).report.releasable).toEqual([])
  })

  it("`read` (asked for a `.env` by default) and a star line release nothing", () => {
    expect(ask(undefined, ["read"]).report.releasable).toEqual([])
    expect(ask(undefined, ["*"]).report.releasable).toEqual([])
  })
})

describe("a markdown agent may carry a question of its own, which is not read: nothing is released", () => {
  const md = (...names: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "oc-md-rel-"))
    mkdirSync(join(dir, ".opencode", "agents"), { recursive: true })
    for (const n of names) writeFileSync(join(dir, ".opencode", "agents", `${n}.md`), "---\ndescription: mine\n---\nbody\n")
    return readOpencodeConfigs({ projectFiles: ["opencode.json", ".opencode/opencode.json"] } as never, dir, {})
  }
  it("a built-in name and a name of no built-in: the line is written, releasable is empty, and the report says why", () => {
    for (const name of ["explore", "zzmine"]) {
      const { report } = ask(undefined, ["shell"], md(name))
      expect(report.written).toEqual(["shell"])
      expect(report.releasable).toEqual([])
      expect(report.releaseHeldBy).toBe("markdown-agents")
    }
  })
  it("the witness, with no markdown file: unchanged", () => {
    const { report } = ask(undefined, ["shell"], md())
    expect(report.releasable).toEqual(["shell"])
    expect(report.releaseHeldBy).toBeUndefined()
  })
})


// Each case is a synchronous walk that can take several seconds on a loaded CI machine (the first one fills the shared memos): the default 5 s is too short.
describe("crossing built-in agents, keys, operator layers and our lines, against an independent reader", { timeout: 60_000 }, () => {
  // The cases are synchronous: yield to the event loop after each one, or vitest's worker messaging times out ("Timeout calling onTaskUpdate") when they run back to back.
  afterEach(() => new Promise<void>(r => setImmediate(r)))

  // OpenCode's rule list, read from scratch: the measured built-in rules, then every general block (layer after layer), then every block of the agent
  // (layer after layer), then the two trailing denies; each block flattened in key order; the LAST rule that matches the tool and the resource decides.
  const canon = (k: string): string => (k === "bash" ? "shell" : k === "write" || k === "apply_patch" ? "edit" : k)
  const reCache = new Map<string, RegExp>()
  const re = (p: string): RegExp => {
    let r = reCache.get(p)
    if (r === undefined) { r = new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$"); reCache.set(p, r) }
    return r
  }
  // The generals and the owns are constants: their flattened rules are read once.
  const rulesMemo = new WeakMap<object, Array<[string, string, string]>>()
  const rulesOf = (block: unknown): Array<[string, string, string]> => {
    if (block && typeof block === "object") {
      const hit = rulesMemo.get(block)
      if (hit !== undefined) return hit
      const made = rulesOfRaw(block)
      rulesMemo.set(block, made)
      return made
    }
    return rulesOfRaw(block)
  }
  const rulesOfRaw = (block: unknown): Array<[string, string, string]> => {
    const out: Array<[string, string, string]> = []
    const b: B = typeof block === "string" ? { "*": block } : block && typeof block === "object" ? (block as B) : {}
    for (const [k, v] of Object.entries(b)) {
      if (typeof v === "string") out.push([canon(k), "*", v])
      else if (v && typeof v === "object") for (const [pat, act] of Object.entries(v as B)) out.push([canon(k), pat, String(act)])
    }
    return out
  }
  const decide = (rules: Array<[string, string, string]>, tool: string, resource: string): string => {
    let last = "ask"
    for (const [action, pat, effect] of rules) {
      // a glob key may name an alias of the tool (the cautious reading: it speaks about every member of the family)
      const names = tool === "shell" ? ["shell"] : tool === "edit" ? ["edit", "write", "apply_patch"] : [tool]
      const speaks = action === tool || (/[*?]/.test(action) && names.some(n => re(action).test(n)))
      if (speaks && re(pat).test(resource)) last = effect
    }
    return last
  }
  const probes: Array<[string, string]> = [
    ["shell", "zzb x"], ["shell", "ls"], ["edit", "/h/.opencode/plan/p.md"], ["edit", "/other/file"], ["read", "a.txt"], ["read", "a.env"], ["webfetch", "http://zzcible"],
    ["subagent", "x"], ["question", "q"], ["external_directory", "/x"], ["srv_x", "a"], ["browser", "x"], ["skill", "browser"], ["skill", "other"], ["glob", "*"], ["grep", "x"], ["websearch", "q"],
  ]
  const AGENTS = [...Object.keys(MEASURED), "mine"]

  // What the operator holds: general blocks and an agent's block, in a file and inline.
  const generals: B[] = [{}, { edit: "allow" }, { edit: "deny" }, { "*": "allow" }, { shell: "allow" }, { "*": "deny" }, { question: "allow" }, { edit: { "/other/*": "allow" } }, { "sh*": "deny" }, { write: "allow", bash: "deny" }, { subagent: "allow" }, { "*": "ask" }, { "*": { "*.env": "deny" } }, { "*": { "*": "allow", "*.env": "deny" } }]
  const owns: B[] = [{}, { edit: "allow" }, { edit: "deny" }, { shell: "deny" }, { "*": "allow" }, { question: "allow" }, { "*": "deny", shell: "allow" }, { webfetch: "allow" }, { "*": { "*.env": "deny" } }, { "*": { "*": "allow", "*.env": "deny" } }]
  const lineSets: string[][] = [["shell"], ["edit"], ["write"], ["*"], ["webfetch"], ["read"], ["shell", "write", "webfetch"], ["*", "edit"]]

  // What the operator held does not depend on what we write: its decisions are read once per case and shared by every set of lines.
  const wasMemo = new Map<string, string[]>()
  const tally = { "file-inline": 0, "global-pair": 0 }
  const run = (name: "global-pair" | "file-inline", lines: string[], only: string): number => {
    let checked = 0
    const build = (agent: string, gFile: B, gInl: B, oFile: B, oInl: B, lines: string[], second?: B) => {
      const fileBlocks: B[] = [{ ...(Object.keys(gFile).length ? { permission: gFile } : {}), ...(Object.keys(oFile).length ? { agent: { [agent]: { permission: oFile } } } : {}) }]
      const inline: B = { ...(Object.keys(gInl).length ? { permission: gInl } : {}), ...(Object.keys(oInl).length ? { agent: { [agent]: { permission: oInl } } } : {}) }
      // a custom agent exists because the operator defines it: give it a description
      if (agent === "mine") fileBlocks[0] = { ...fileBlocks[0], agent: { mine: { description: "x", ...((fileBlocks[0]!.agent as B | undefined)?.mine as B | undefined) } } }
      if (second) fileBlocks.push(second)
      const files = fileBlocks.map((v, i) => ({ file: `f${i}`, value: v, ...(name === "global-pair" ? { global: true as const } : {}) }))
      const out = withOpencodeAskLines(Object.keys(inline).length ? JSON.stringify(inline) : undefined, lines, files, known())
      return { files, inline, out }
    }
    const hasAllow = (v: unknown): boolean => v === "allow" || (!!v && typeof v === "object" && Object.values(v as B).includes("allow"))
    const verify = (caseKey: string, agent: string, orders: B[][], produced: B, inlineBefore: B): void => {
      // A value `allow` of a key our lines ask is written nowhere: only the operator's own entries, as they were, may still say it.
      const mine = (blk: B | undefined, before: B | undefined): void => {
        for (const [k, v] of Object.entries(blk ?? {})) {
          if (!hasAllow(v) || !(k === "*" || lines.includes("*") || lines.some(l => l === k || canon(l) === canon(k)))) continue
          if (before && JSON.stringify(before[k]) === JSON.stringify(v)) continue
          throw new Error(JSON.stringify({ allowWritten: k, v, agent, lines, produced, inlineBefore }))
        }
      }
      mine(produced.permission as B | undefined, inlineBefore.permission as B | undefined)
      for (const [n, def] of Object.entries((produced.agent as B | undefined) ?? {})) mine((def as B).permission as B | undefined, ((inlineBefore.agent as B | undefined)?.[n] as B | undefined)?.permission as B | undefined)
      for (const [oIdx, order] of orders.entries()) {
        const base = (agent in MEASURED ? MEASURED[agent]! : [["*", "*", "allow"]]) as Array<[string, string, string]>
        const layersOf = (blocks: B[], inl: B) => {
          const general = [...blocks.map(b => b.permission), inl.permission]
          const own = [...blocks.map(b => (b.agent as B | undefined)?.[agent] && ((b.agent as B)[agent] as B).permission), (inl.agent as B | undefined)?.[agent] && ((inl.agent as B)[agent] as B).permission]
          return [...base, ...general.flatMap(rulesOf), ...own.flatMap(rulesOf), ...TRAILING]
        }
        const wasKey = `${name}|${caseKey}|${oIdx}`
        let wasDecisions = wasMemo.get(wasKey)
        if (wasDecisions === undefined) {
          const was = layersOf(order, inlineBefore)
          wasDecisions = probes.map(([tool, res]) => decide(was, canon(tool), res))
          wasMemo.set(wasKey, wasDecisions)
        }
        const now = layersOf(order, produced)
        for (const [i, [tool, res]] of probes.entries()) {
          const a = wasDecisions[i]!
          const b = decide(now, canon(tool), res)
          if ((a === "deny") !== (b === "deny")) throw new Error(JSON.stringify({ agent, lines, tool, res, was: a, now: b, order, inlineBefore, produced }))
          checked++
        }
      }
    }
    if (name === "file-inline") {
      for (const agent of AGENTS.filter(a => a === only)) for (let gi = 0; gi < generals.length; gi++) for (let gj = 0; gj < generals.length; gj++) for (let oi = 0; oi < owns.length; oi++) for (let oj = 0; oj < owns.length; oj++) {
        if ((gi * 7 + gj * 3 + oi * 5 + oj) % 5 !== 0) continue
        const { files, inline, out } = build(agent, generals[gi]!, generals[gj]!, owns[oi]!, owns[oj]!, lines)
        verify(`${agent}|${gi}|${gj}|${oi}|${oj}`, agent, [files.map(x => x.value)], parse(out.env ?? JSON.stringify(inline)), inline)
      }
    } else {
      for (const agent of AGENTS.filter(a => a === only)) for (let gi = 0; gi < generals.length; gi++) for (let gj = 0; gj < generals.length; gj++) for (let oi = 0; oi < owns.length; oi++) {
        if ((gi * 5 + gj * 3 + oi) % 4 !== 0) continue
        const second: B = { ...(Object.keys(generals[gj]!).length ? { permission: generals[gj] } : {}), ...(oi % 2 ? { agent: { [agent]: { permission: owns[oi] } } } : {}) }
        const { files, inline, out } = build(agent, generals[gi]!, {}, owns[(oi + 3) % owns.length]!, {}, lines, second)
        const values = files.map(x => x.value)
        verify(`${agent}|${gi}|${gj}|${oi}`, agent, [values, [...values].reverse()], parse(out.env ?? JSON.stringify(inline)), inline)
      }
    }
    tally[name] += checked
    return checked
  }

  // One test per set of lines and per agent: no synchronous block lasts long. The totals below are the number of checks the single loops made before the split.
  const cells = lineSets.flatMap(lines => AGENTS.map(agent => [lines, agent] as const))
  it.each(cells)("a file and the inline value, lines %j, agent %s: every probe that was refused is refused, every one that was not is not", (lines, agent) => {
    expect(run("file-inline", [...lines], agent)).toBeGreaterThan(0)
  })

  it.each(cells)("two global files, in either order, lines %j, agent %s: the same, and when their order matters nothing is written", (lines, agent) => {
    expect(run("global-pair", [...lines], agent)).toBeGreaterThan(0)
  })

  it("nothing was lost by splitting: the same number of checks as the two single loops made", () => {
    expect(tally).toEqual({ "file-inline": 4264960, "global-pair": 1068416 })
  })

  it("the browser denies the agents end with stay after every line we write (measured: they come after the general block)", () => {
    const { env } = ask(undefined, ["*"])
    // our block holds no entry about `browser` or `skill`: the trailing denies are not ours to restate
    expect(JSON.stringify(parse(env))).not.toContain("browser")
  })
})
