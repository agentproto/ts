// @vitest-environment jsdom
/**
 * DOM-level coverage for the Sessions webview panel's shipped script (Design
 * B) — extracts and executes the REAL HTML/script via the exported `buildHtml`
 * (mirrors transcriptPanel.dom.test.ts's pattern) so a regression in the
 * rendered markup or the click/keydown/filter/rail/segment/section wiring
 * fails this suite, not a hand-rolled model of it.
 */
import type { DomDocument, DomElement, DomWindow } from "jsdom"
import { JSDOM } from "jsdom"
import { afterEach, describe, expect, it } from "vitest"

import { UNASSIGNED_COLOR_CSS, WORKSPACE_PALETTE, WORKSPACE_PALETTE_NAMES } from "./sessionsWebview.logic.js"
import { buildHtml } from "./sessionsWebviewPanel.js"

const PALETTE = [...WORKSPACE_PALETTE, UNASSIGNED_COLOR_CSS]
const PALETTE_NAMES = [...WORKSPACE_PALETTE_NAMES, "Unassigned gray"]

interface Panel {
  window: DomWindow
  document: DomDocument
  posted: unknown[]
}

const openWindows: DomWindow[] = []

function renderPanel(): Panel {
  const posted: unknown[] = []
  const dom = new JSDOM(buildHtml("test-nonce", "vscode-resource:"), {
    runScripts: "dangerously",
    url: "https://example.test/",
    beforeParse(window) {
      window.acquireVsCodeApi = () => ({
        postMessage: (msg: unknown) => posted.push(msg),
        getState: () => undefined,
        setState: () => {},
      })
    },
  })
  openWindows.push(dom.window)
  return { window: dom.window, document: dom.window.document, posted }
}

afterEach(() => {
  while (openWindows.length) openWindows.pop()!.close()
})

function htmlEl(element: DomElement | null): HTMLElement {
  return element as unknown as HTMLElement
}

function el(panel: Panel, id: string): DomElement {
  const found = panel.document.getElementById(id)
  if (!found) throw new Error(`#${id} missing from buildHtml output`)
  return found
}

function click(panel: Panel, element: DomElement): void {
  element.dispatchEvent(new panel.window.Event("click", { bubbles: true }))
}

function send(panel: Panel, data: unknown): void {
  panel.window.dispatchEvent(new panel.window.MessageEvent("message", { data }))
}

const ROW_A = {
  id: "s1",
  open: false,
  status: "working",
  name: "migration-lead",
  idMono: undefined,
  message: "Fanned out 3 executors.",
  tag: "Demo App",
  tagTitle: "/Code/studio · runs in-place",
  logo: { kind: "lettermark", text: "C" },
  model: "opus",
  ctxPercent: 71,
  cost: "$1.24",
  time: "now",
  unread: false,
  runs: undefined,
  approved: false,
  action: "stop",
  workspace: { slug: "studio", label: "Demo App", colorIndex: 0, css: "#c45c26" },
  archived: false,
}

const ROW_DONE = {
  id: "s2",
  open: false,
  status: "done",
  name: "sales-analysis",
  idMono: undefined,
  message: undefined,
  tag: "",
  tagTitle: undefined,
  logo: { kind: "lettermark", text: "C" },
  model: undefined,
  ctxPercent: undefined,
  cost: undefined,
  time: "2h ago",
  unread: false,
  runs: undefined,
  approved: false,
  action: "archive",
  workspace: undefined,
  archived: false,
}

const CRON_ROW = {
  ...ROW_DONE,
  id: "c1",
  name: "cron",
  idMono: "d8ee2e36",
  runs: 3,
  action: "archive",
}

// A parent row with a nested child in the group's row list — hasChildren,
// subtreeStatus and defaultExpanded are host-computed (subtreeRollup +
// defaultExpandedFor), same as the panel ships. This one's subtree is LIVE,
// so it arrives expanded.
const PARENT_ROW = {
  ...ROW_A,
  id: "p1",
  status: "idle",
  hasChildren: true,
  subtreeStatus: "working",
  defaultExpanded: true,
}

// Same shape, quiet subtree — the collapsed-by-default case.
const QUIET_PARENT_ROW = {
  ...PARENT_ROW,
  subtreeStatus: "idle",
  defaultExpanded: false,
}

const CHILD_ROW = {
  ...ROW_DONE,
  id: "c2",
  depth: 1,
  status: "idle",
  hasChildren: false,
  subtreeStatus: "idle",
  defaultExpanded: false,
}

function group(key: string, label: string, rows: unknown[], hint?: string) {
  return { key, label, hint, rows }
}

function modelMessage(
  overrides: {
    groups?: unknown[]
    lane?: string
    project?: string | null
    rail?: unknown[]
    laneCounts?: { agents: number; auto: number }
    summary?: string
    loading?: boolean
    hasMore?: boolean
    loadError?: string
    connection?: unknown
    showArchived?: boolean
    palette?: string[]
    paletteNames?: string[]
    focus?: unknown
  } = {},
) {
  return {
    type: "model",
    summary: overrides.summary ?? "2 loaded",
    connection: overrides.connection,
    lane: overrides.lane ?? "agents",
    project: overrides.project ?? null,
    rail: overrides.rail ?? [
      { slug: null, label: "All", css: undefined, colorIndex: undefined, count: 2, awaiting: false },
      { slug: "studio", label: "Demo App", css: "#c45c26", colorIndex: 0, count: 2, awaiting: true },
    ],
    laneCounts: overrides.laneCounts ?? { agents: 2, auto: 0 },
    groups: overrides.groups ?? [group("running", "Running", [ROW_A])],
    focus: overrides.focus,
    loading: overrides.loading ?? false,
    hasMore: overrides.hasMore ?? false,
    loadError: overrides.loadError ?? undefined,
    showArchived: overrides.showArchived ?? false,
    palette: overrides.palette ?? PALETTE,
    paletteNames: overrides.paletteNames ?? PALETTE_NAMES,
  }
}

describe("sessions webview — boot", () => {
  it("posts ready on load", () => {
    const panel = renderPanel()
    expect(panel.posted).toEqual([{ type: "ready" }])
  })

  it("ships a full-height connecting state before the daemon replies", () => {
    const panel = renderPanel()
    expect(el(panel, "daemon-state").dataset["state"]).toBe("connecting")
    expect(el(panel, "daemon-title").textContent).toContain("Connecting to agentproto daemon")
  })
})

describe("sessions webview — daemon connection state", () => {
  it("replaces the list with an actionable setup screen when the daemon is unreachable", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ connection: "unreachable" }))
    expect(el(panel, "daemon-title").textContent).toContain("is not running")
    expect(el(panel, "daemon-state").textContent).toContain("agentproto serve")

    click(panel, el(panel, "daemon-state").querySelector("[data-refresh]")!)
    click(panel, el(panel, "daemon-state").querySelector("[data-docs]")!)
    click(panel, el(panel, "daemon-state").querySelector("[data-copy-claude]")!)
    expect(panel.posted).toEqual([
      { type: "ready" },
      { type: "refresh" },
      { type: "openDocs" },
      { type: "copyClaudePrompt" },
    ])
  })

  it("restores the normal session UI as soon as the daemon connects", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ connection: "connected" }))
    expect([...el(panel, "list").querySelectorAll(".row")]).toHaveLength(1)
  })
})

describe("sessions webview — render", () => {
  it("renders each group as a collapsible header + its rows", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("needs-you", "Needs you", [ROW_A]), group("earlier", "Earlier", [ROW_DONE], "last 24 h")] }))
    const heads = [...el(panel, "list").querySelectorAll(".ghead")]
    expect(heads.map(h => htmlEl(h).getAttribute("data-key"))).toEqual(["needs-you", "earlier"])
    expect(el(panel, "list").innerHTML).toContain("last 24 h")
    expect([...el(panel, "list").querySelectorAll(".row")]).toHaveLength(2)
  })

  it("renders the eye badge with the waiter count and the origin chip (#session-visibility)", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, watcherCount: 2, originLabel: "vscode" }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    const eye = row.querySelector(".eye")!
    expect(eye.textContent).toContain("2")
    expect(htmlEl(eye).getAttribute("title")).toContain("waiters attached via the daemon")
    // Origin chip lives in the metadata line (bottom), not the title line.
    expect(row.querySelector(".name .origin")).toBeNull()
    const origin = row.querySelector(".meta .origin")!
    expect(origin.textContent).toBe("vscode")
  })

  it("omits the eye badge when nothing is watching", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, watcherCount: 0 }])] }))
    expect(el(panel, "list").querySelector('[data-id="s1"] .eye')).toBeNull()
  })

  it("renders the ⚠ stalled badge with the daemon's tooltip when the turn-liveness watchdog flagged the row", () => {
    const panel = renderPanel()
    const stallTooltip = "no adapter activity for 6min mid-turn — stream may be dead"
    send(panel, modelMessage({ groups: [group("attention", "Attention", [{ ...ROW_A, stallTooltip }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    const badge = row.querySelector(".stall")!
    expect(badge.textContent).toContain("⚠")
    expect(htmlEl(badge).getAttribute("title")).toBe(stallTooltip)
  })

  it("omits the stalled badge when the row isn't flagged", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, stallTooltip: undefined }])] }))
    expect(el(panel, "list").querySelector('[data-id="s1"] .stall')).toBeNull()
  })

  it("renders the delegating '⟳ N children' badge with an active dot (#session-visibility)", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, status: "delegating", childrenBusy: 3 }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    const deleg = row.querySelector(".deleg")!
    expect(deleg.textContent).toContain("3")
    expect(row.querySelector(".dot.delegating")).toBeTruthy()
    // Background work (childrenBusy) colors the dot amber via the .bg modifier.
    expect(row.querySelector(".dot.bg")).toBeTruthy()
  })

  it("renders a starting session with a .dot.starting outline dot and a starting chip, not .dot.working", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, status: "starting" }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    // The dot is the pulsing-outline starting variant, never the busy pulse.
    expect(row.querySelector(".dot.starting")).toBeTruthy()
    expect(row.querySelector(".dot.working")).toBeNull()
    // A short in-line chip says it in words on the row's title line.
    const chip = row.querySelector(".name .chip-starting")!
    expect(chip.textContent).toBe("starting")
  })

  it("renders a 'last turn failed' chip and dot tooltip for an errored-turn row, apart from a stall", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("attention", "Attention", [{ ...ROW_A, status: "errored-turn", statusLabel: "last turn failed" }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    expect(row.querySelector(".dot.errored-turn")).toBeTruthy()
    expect(row.querySelector(".name .chip-failed-turn")!.textContent).toBe("last turn failed")
    expect(htmlEl(row.querySelector(".dot")).getAttribute("title")).toBe("last turn failed")
  })

  it("renders a 'Waiting on …  +N' line whose session link opens that session without opening the row", () => {
    const panel = renderPanel()
    const waiting = {
      text: "Waiting on reviewer",
      more: 2,
      tooltip: "reviewer (subagent)\nPR #9 (watch)\nnightly (schedule)",
      link: { kind: "session", sessionId: "child-1" },
    }
    send(panel, modelMessage({ groups: [group("waiting", "Waiting", [{ ...ROW_A, status: "waiting-passive", waiting }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    const line = row.querySelector(".waiting")!
    expect(line.textContent).toContain("Waiting on reviewer")
    expect(line.querySelector(".wait-more")!.textContent).toBe("+2")
    expect(htmlEl(line).getAttribute("title")).toContain("PR #9")
    panel.posted.length = 0
    click(panel, row.querySelector("[data-wait-session]")!)
    expect(panel.posted).toEqual([{ type: "open", id: "child-1" }])
  })

  it("posts openUrl for a url target and renders a plain line (no link) for other target types", () => {
    const panel = renderPanel()
    send(panel, modelMessage({
      groups: [group("waiting", "Waiting", [
        { ...ROW_A, status: "waiting-passive", waiting: { text: "Waiting on PR #9", more: 0, tooltip: "PR #9", link: { kind: "url", url: "https://example.test/pr/9" } } },
        { ...ROW_A, id: "s2", status: "waiting-passive", waiting: { text: "Waiting on build", more: 0, tooltip: "build", link: undefined } },
      ])],
    }))
    const list = el(panel, "list")
    panel.posted.length = 0
    click(panel, list.querySelector('[data-id="s1"] [data-wait-url]')!)
    expect(panel.posted).toEqual([{ type: "openUrl", url: "https://example.test/pr/9" }])
    const plain = list.querySelector('[data-id="s2"] .waiting')!
    expect(plain.textContent).toBe("Waiting on build")
    expect(plain.querySelector("[data-wait-session], [data-wait-url]")).toBeNull()
  })

  it("renders a small pulsing dot (no icon/count) after cost for pending background tasks, dot uses its own bg-unwatched color", () => {
    const panel = renderPanel()
    // bg-unwatched sessions share the same "quiet" list as everything else —
    // no dedicated section/group of their own.
    send(panel, modelMessage({ groups: [group("quiet", "Quiet", [{ ...ROW_A, status: "bg-unwatched", pendingBgTasks: 2 }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    const chip = row.querySelector(".bgdot")!
    expect(chip.textContent).toBe("")
    expect(chip.querySelector("img, svg")).toBeNull()
    expect(htmlEl(chip).getAttribute("title")).toBe("2 background tasks pending")
    // No standalone badge/pill class anymore, and no loud overlay dot class —
    // the dedicated .dot.bg-unwatched CSS rule supplies the amber color.
    expect(row.querySelector(".bgtasks")).toBeNull()
    expect(row.querySelector(".dot.bg")).toBeNull()
    expect(row.querySelector(".dot.bg-unwatched")).toBeTruthy()
    // Lives in the metadata line, right after cost — not the title line,
    // not a separate bottom-right badge.
    expect(row.querySelector(".meta .bgdot")).toBeTruthy()
    expect(row.querySelector(".name .bgdot")).toBeNull()
    expect(row.querySelector(".right .bgdot")).toBeNull()

    click(panel, chip)
    expect(panel.posted).toContainEqual({ type: "open", id: "s1" })
  })

  it("shows the workspace as the location tag with the path on hover, and no line when empty", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [ROW_A, ROW_DONE])] }))
    const list = el(panel, "list")
    const loc = list.querySelector('[data-id="s1"] .meta-loc .loc')!
    expect(loc.textContent).toBe("Demo App")
    expect(loc.getAttribute("title")).toBe("/Code/studio · runs in-place")
    // ROW_DONE has an empty tag (in-place, unknown workspace) — no line at all.
    expect(list.querySelector('[data-id="s2"] .meta-loc')).toBeNull()
  })

  it("leaves the dot alone (no .bg) when the row is actively working or awaiting, even with bg work pending", () => {
    const panel = renderPanel()
    send(
      panel,
      modelMessage({
        groups: [
          group("running", "Running", [
            { ...ROW_A, id: "s1", status: "working", pendingBgTasks: 2 },
            { ...ROW_A, id: "s3", status: "awaiting", childrenBusy: 1 },
          ]),
        ],
      }),
    )
    const list = el(panel, "list")
    expect(list.querySelector('[data-id="s1"] .dot.bg')).toBeNull()
    expect(list.querySelector('[data-id="s3"] .dot.bg')).toBeNull()
  })

  it("omits the bg dot when no background tasks are pending", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [ROW_A])] }))
    expect(el(panel, "list").querySelector('[data-id="s1"] .bgdot')).toBeNull()
  })

  it("marks the row whose transcript tab is open with .open", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, open: true }])] }))
    const openRow = el(panel, "list").querySelector('[data-id="s1"]')!
    expect(openRow.className).toContain(" open")
    expect(openRow.querySelector(".dot.working")).toBeTruthy()
  })

  it("shows the empty state when every group is empty, hides it otherwise", () => {
    const panel = renderPanel()
    expect(el(panel, "empty").hidden).toBe(true)
    send(panel, modelMessage({ groups: [] }))
    expect(el(panel, "empty").hidden).toBe(false)
    send(panel, modelMessage())
    expect(el(panel, "empty").hidden).toBe(true)
  })

  it("uses an archived-specific empty message in the archived-only view", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [] }))
    expect(htmlEl(el(panel, "empty")).textContent).toBe("No sessions match.")
    send(panel, modelMessage({ groups: [], showArchived: true }))
    expect(htmlEl(el(panel, "empty")).textContent).toBe("No archived sessions.")
  })

  it("writes the host-computed summary line verbatim into the footer", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ summary: "3 of 20 shown" }))
    expect(el(panel, "summary").textContent).toBe("3 of 20 shown")
  })

  it("renders the workspace color on the dot via --ws CSS variable", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    const dot = htmlEl(el(panel, "list").querySelector('[data-id="s1"] .dot'))
    expect(dot.getAttribute("style")).toContain("--ws")
    expect(dot.getAttribute("style")).toContain("#c45c26")
  })

  it("omits --ws on the dot when no workspace is attached", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("earlier", "Earlier", [ROW_DONE])] }))
    const dot = htmlEl(el(panel, "list").querySelector('[data-id="s2"] .dot'))
    expect(dot.getAttribute("style")).toBeNull()
  })

  it("renders a collapsed cron row's split id and run count", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ lane: "auto", groups: [group("cron", "Crons", [CRON_ROW])] }))
    const row = el(panel, "list").querySelector('[data-id="c1"]')!
    expect(row.querySelector(".name .id")?.textContent).toBe("· d8ee2e36")
    expect(row.querySelector(".name .runs")?.textContent).toBe("×3")
  })

  it("styles archived rows with reduced opacity", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("earlier", "Earlier", [{ ...ROW_DONE, archived: true, action: "unarchive" }])] }))
    expect(el(panel, "list").querySelector('[data-id="s2"]')!.className).toContain(" archived")
  })

  it("reflects segmented-control lane + counts", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ lane: "auto", laneCounts: { agents: 4, auto: 7 } }))
    const auto = el(panel, "seg").querySelector('[data-lane="auto"]')!
    const agents = el(panel, "seg").querySelector('[data-lane="agents"]')!
    expect(auto.className).toContain("on")
    expect(agents.className).not.toContain("on")
    expect(agents.querySelector(".n")?.textContent).toBe("4")
    expect(auto.querySelector(".n")?.textContent).toBe("7")
  })

  it("renders the project rail with counts and an ochre awaiting dot", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    const chips = [...el(panel, "rail").querySelectorAll(".pchip")]
    expect(chips.map(c => htmlEl(c).getAttribute("data-slug"))).toEqual(["", "studio"])
    expect(chips[0]!.className).toContain("on") // All selected by default
    expect(chips[1]!.querySelector(".adot")).toBeTruthy()
  })

  it("shows/hides load-more and the loading indicator", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ hasMore: true, loading: true }))
    expect(el(panel, "load-more").hidden).toBe(false)
    expect(el(panel, "spinner").hidden).toBe(false)
    expect((htmlEl(el(panel, "load-more")) as HTMLButtonElement).disabled).toBe(true)
    send(panel, modelMessage({ hasMore: false, loading: false }))
    expect(el(panel, "load-more").hidden).toBe(true)
  })

  it("shows a footer error when loadError is set", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ loadError: "daemon unreachable" }))
    expect(el(panel, "footer-error").hidden).toBe(false)
    expect(el(panel, "footer-error").textContent).toBe("daemon unreachable")
  })
})

describe("sessions webview — interactions", () => {
  it("clicking a row posts open with that row's id", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-id="s1"]')!)
    expect(panel.posted).toEqual([{ type: "open", id: "s1" }])
  })

  it("renders accessible lifecycle action buttons in a stable slot", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    const stopBtn = htmlEl(el(panel, "list").querySelector('[data-stop="s1"]'))
    expect(stopBtn.getAttribute("aria-label")).toBe("Stop session")
    expect(stopBtn.className).toContain("abtn")
    expect(stopBtn.className).toContain("stop")
  })

  it("clicking stop posts stop and optimistically shows a Stopping… spinner", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-stop="s1"]')!)
    expect(panel.posted).toEqual([{ type: "stop", id: "s1" }])
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    expect(row.querySelector(".spin")).toBeTruthy()
    expect(row.querySelector(".msg")?.textContent).toBe("Stopping…")
  })

  it("clicking archive posts archive and slides the row away", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("earlier", "Earlier", [ROW_DONE])] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-archive="s2"]')!)
    expect(panel.posted).toEqual([{ type: "archive", id: "s2" }])
    expect(el(panel, "list").querySelector('[data-id="s2"]')!.className).toContain("gone")
  })

  it("clicking unarchive posts unarchive with the row's id", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("earlier", "Earlier", [{ ...ROW_DONE, archived: true, action: "unarchive" }])] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-unarchive="s2"]')!)
    expect(panel.posted).toEqual([{ type: "unarchive", id: "s2" }])
  })

  it("renders an unpinned row's pin button alongside its lifecycle action, not in place of it", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, pinned: false }])] }))
    const row = el(panel, "list").querySelector('[data-id="s1"]')!
    const pinBtn = htmlEl(row.querySelector('[data-pin="s1"]'))
    expect(pinBtn.getAttribute("aria-label")).toBe("Pin session")
    expect(pinBtn.className).toContain("abtn")
    expect(pinBtn.className).toContain("pin")
    expect(pinBtn.className).not.toContain("on")
    // The stop action button is still present — pin is additive, not exclusive.
    expect(row.querySelector('[data-stop="s1"]')).toBeTruthy()
  })

  it("renders a pinned row's button as the filled/unpin variant", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("pinned", "Pinned", [{ ...ROW_A, pinned: true }])] }))
    const unpinBtn = htmlEl(el(panel, "list").querySelector('[data-unpin="s1"]'))
    expect(unpinBtn.getAttribute("aria-label")).toBe("Unpin session")
    expect(unpinBtn.className).toContain("pin")
    expect(unpinBtn.className).toContain("on")
    expect(el(panel, "list").querySelector('[data-pin="s1"]')).toBeNull()
  })

  it("clicking pin posts {type:'pin', id, pinned:true}", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, pinned: false }])] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-pin="s1"]')!)
    expect(panel.posted).toEqual([{ type: "pin", id: "s1", pinned: true }])
  })

  it("clicking unpin posts {type:'pin', id, pinned:false}", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("pinned", "Pinned", [{ ...ROW_A, pinned: true }])] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-unpin="s1"]')!)
    expect(panel.posted).toEqual([{ type: "pin", id: "s1", pinned: false }])
  })

  describe("pinned reorder controls", () => {
    const pinnedRoots = (): Record<string, unknown>[] => [
      { ...ROW_A, id: "p1", pinned: true, depth: 0 },
      { ...ROW_A, id: "p2", pinned: true, depth: 0 },
      { ...ROW_A, id: "p3", pinned: true, depth: 0 },
    ]

    it("first pinned root has no move-up, last has no move-down, middle has both", () => {
      const panel = renderPanel()
      send(panel, modelMessage({ groups: [group("pinned", "Pinned", pinnedRoots())] }))
      const list = el(panel, "list")
      expect(list.querySelector('[data-id="p1"] [data-move-up]')).toBeNull()
      expect(list.querySelector('[data-id="p1"] [data-move-down]')).toBeTruthy()
      expect(list.querySelector('[data-id="p2"] [data-move-up]')).toBeTruthy()
      expect(list.querySelector('[data-id="p2"] [data-move-down]')).toBeTruthy()
      expect(list.querySelector('[data-id="p3"] [data-move-up]')).toBeTruthy()
      expect(list.querySelector('[data-id="p3"] [data-move-down]')).toBeNull()
    })

    it("renders no move buttons outside the Pinned group or on nested pinned rows", () => {
      const panel = renderPanel()
      send(
        panel,
        modelMessage({
          groups: [
            group("pinned", "Pinned", [
              { ...ROW_A, id: "p1", pinned: true, depth: 0 },
              { ...ROW_A, id: "child", pinned: true, depth: 1 },
              { ...ROW_A, id: "p2", pinned: true, depth: 0 },
            ]),
            group("running", "Running", [{ ...ROW_A, id: "r1", pinned: false }]),
          ],
        }),
      )
      const list = el(panel, "list")
      expect(list.querySelector('[data-id="child"] [data-move-up]')).toBeNull()
      expect(list.querySelector('[data-id="child"] [data-move-down]')).toBeNull()
      expect(list.querySelector('[data-id="r1"] [data-move-up]')).toBeNull()
      expect(list.querySelector('[data-id="r1"] [data-move-down]')).toBeNull()
      // The nested child doesn't count as a root: p2 is the last root.
      expect(list.querySelector('[data-id="p2"] [data-move-down]')).toBeNull()
      expect(list.querySelector('[data-id="p2"] [data-move-up]')).toBeTruthy()
    })

    it("clicking move-down / move-up posts {type:'movePinned', id, direction}", () => {
      const panel = renderPanel()
      send(panel, modelMessage({ groups: [group("pinned", "Pinned", pinnedRoots())] }))
      panel.posted.length = 0
      click(panel, el(panel, "list").querySelector('[data-id="p2"] [data-move-down]')!)
      click(panel, el(panel, "list").querySelector('[data-id="p2"] [data-move-up]')!)
      expect(panel.posted).toEqual([
        { type: "movePinned", id: "p2", direction: "down" },
        { type: "movePinned", id: "p2", direction: "up" },
      ])
    })
  })

  it("renders a dedicated Pinned group header distinct from the attention sections", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("pinned", "Pinned", [{ ...ROW_A, pinned: true }]), group("running", "Running", [ROW_A])] }))
    const heads = [...el(panel, "list").querySelectorAll(".ghead")]
    expect(heads.map(h => htmlEl(h).getAttribute("data-key"))).toEqual(["pinned", "running"])
    expect(heads[0]!.textContent).toContain("Pinned")
  })

  it("clicking a segment posts the lane switch", () => {
    const panel = renderPanel()
    click(panel, el(panel, "seg").querySelector('[data-lane="auto"]')!)
    expect(panel.posted.at(-1)).toEqual({ type: "lane", lane: "auto" })
  })

  it("clicking a project chip posts the project selection (empty slug → null)", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    panel.posted.length = 0
    click(panel, el(panel, "rail").querySelector('[data-slug="studio"]')!)
    expect(panel.posted.at(-1)).toEqual({ type: "project", slug: "studio" })
    click(panel, el(panel, "rail").querySelector('[data-slug=""]')!)
    expect(panel.posted.at(-1)).toEqual({ type: "project", slug: null })
  })

  it("clicking a section header collapses and re-expands its rows", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [ROW_A])] }))
    const head = el(panel, "list").querySelector('.ghead[data-key="running"]')!
    const body = el(panel, "list").querySelector('.gbody[data-body="running"]')!
    expect(htmlEl(body).hidden).toBe(false)
    click(panel, head)
    expect(htmlEl(body).hidden).toBe(true)
    expect(head.className).toContain("closed")
    click(panel, head)
    expect(htmlEl(body).hidden).toBe(false)
  })

  it("typing in the filter posts a filter message with the trimmed text", async () => {
    const panel = renderPanel()
    const q = el(panel, "q")
    ;(q as unknown as HTMLInputElement).value = "  sales  "
    q.dispatchEvent(new panel.window.Event("input", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(panel.posted.at(-1)).toEqual({ type: "filter", search: "sales" })
  })

  it("clicking load-more posts a loadMore message", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ hasMore: true }))
    panel.posted.length = 0
    click(panel, el(panel, "load-more"))
    expect(panel.posted).toEqual([{ type: "loadMore" }])
  })

  it("clicking the archived toggle posts toggleArchived and reflects showArchived as an archived-only view switch", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    expect(htmlEl(el(panel, "arch-toggle")).getAttribute("title")).toBe("Show archived only")
    expect(htmlEl(el(panel, "arch-toggle")).getAttribute("aria-label")).toBe("Show archived only")
    panel.posted.length = 0
    click(panel, el(panel, "arch-toggle"))
    expect(panel.posted).toEqual([{ type: "toggleArchived" }])
    send(panel, modelMessage({ showArchived: true }))
    expect(el(panel, "arch-toggle").classList.contains("on")).toBe(true)
    expect(htmlEl(el(panel, "arch-toggle")).getAttribute("aria-pressed")).toBe("true")
    expect(htmlEl(el(panel, "arch-toggle")).getAttribute("title")).toBe("Show active sessions")
    expect(htmlEl(el(panel, "arch-toggle")).getAttribute("aria-label")).toBe("Show active sessions")
  })

  it("renders the archived toggle as an archive-box icon, not the stop-lookalike glyph", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    const toggle = el(panel, "arch-toggle")
    expect(toggle.querySelector("svg")).toBeTruthy()
    expect(toggle.textContent).not.toContain("▣")
    const stopSvg = htmlEl(el(panel, "list").querySelector('[data-stop="s1"]'))!.querySelector("svg")!
    expect(toggle.querySelector("svg")!.innerHTML).not.toBe(stopSvg.innerHTML)
  })
})

describe("sessions webview — watched + nesting (items 5, 6)", () => {
  it("renders a watched indicator for a kept-alive row", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...ROW_A, watched: true }])] }))
    expect(el(panel, "list").querySelector(".name .watch")).not.toBeNull()
  })

  it("indents a nested subagent row by its depth", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [ROW_A, { ...ROW_DONE, depth: 1 }])] }))
    const rows = [...el(panel, "list").querySelectorAll(".row")]
    const nested = rows.find(r => htmlEl(r).classList.contains("nested"))!
    expect(nested).toBeTruthy()
    expect(htmlEl(nested).getAttribute("style")).toContain("padding-left")
    expect(htmlEl(nested).querySelector(".lineage")).not.toBeNull()
  })
})

describe("sessions webview — row disclosure triangle (subtree collapse)", () => {
  it("omits the triangle on a leaf row", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [ROW_A])] }))
    expect(el(panel, "list").querySelector('[data-id="s1"] .rtw')).toBeNull()
  })

  it("renders a collapsed triangle on a QUIET row with nested children, hiding the descendant", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [QUIET_PARENT_ROW, CHILD_ROW])] }))
    const parent = el(panel, "list").querySelector('[data-id="p1"]')!
    const child = el(panel, "list").querySelector('[data-id="c2"]')!
    const triangle = htmlEl(parent.querySelector(".rtw"))
    expect(triangle).toBeTruthy()
    expect(triangle.className).toContain("closed")
    expect(triangle.getAttribute("aria-expanded")).toBe("false")
    expect(htmlEl(child).hidden).toBe(true)
  })

  it("arrives EXPANDED when the subtree holds live work, so a running child is never invisible", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [PARENT_ROW, CHILD_ROW])] }))
    const parent = el(panel, "list").querySelector('[data-id="p1"]')!
    const triangle = htmlEl(parent.querySelector(".rtw"))
    expect(triangle.className).not.toContain("closed")
    expect(triangle.getAttribute("aria-expanded")).toBe("true")
    expect(htmlEl(el(panel, "list").querySelector('[data-id="c2"]')!).hidden).toBe(false)
  })

  it("clicking the triangle expands a quiet row, revealing its child and flipping the dot back to its own status", () => {
    const panel = renderPanel()
    const liveSubtreeParent = { ...QUIET_PARENT_ROW, subtreeStatus: "working" }
    send(panel, modelMessage({ groups: [group("running", "Running", [liveSubtreeParent, CHILD_ROW])] }))
    // Collapsed dot rolls up to the busiest subtree state, not the parent's own idle status.
    expect(el(panel, "list").querySelector('[data-id="p1"] .dot.working')).toBeTruthy()
    click(panel, el(panel, "list").querySelector('[data-id="p1"] .rtw')!)
    const parent = el(panel, "list").querySelector('[data-id="p1"]')!
    const child = el(panel, "list").querySelector('[data-id="c2"]')!
    expect(htmlEl(child).hidden).toBe(false)
    const triangle = htmlEl(parent.querySelector(".rtw"))
    expect(triangle.className).not.toContain("closed")
    expect(triangle.getAttribute("aria-expanded")).toBe("true")
    expect(parent.querySelector(".dot.idle")).toBeTruthy()
    expect(parent.querySelector(".dot.working")).toBeNull()
  })

  it("clicking the triangle toggles the row, not the session (no 'open' message posted)", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [QUIET_PARENT_ROW, CHILD_ROW])] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-id="p1"] .rtw')!)
    expect(panel.posted).toEqual([])
  })

  it("keeps a row's expand/collapse state across a live re-render of the same rows", () => {
    const panel = renderPanel()
    const payload = modelMessage({ groups: [group("running", "Running", [QUIET_PARENT_ROW, CHILD_ROW])] })
    send(panel, payload)
    click(panel, el(panel, "list").querySelector('[data-id="p1"] .rtw')!) // expand
    send(panel, payload) // a live status tick re-renders the same rows
    expect(htmlEl(el(panel, "list").querySelector('[data-id="c2"]')!).hidden).toBe(false)
  })

  it("an explicit collapse of a LIVE subtree survives re-render — the default never re-opens it", () => {
    const panel = renderPanel()
    const payload = modelMessage({ groups: [group("running", "Running", [PARENT_ROW, CHILD_ROW])] })
    send(panel, payload)
    click(panel, el(panel, "list").querySelector('[data-id="p1"] .rtw')!) // collapse, against the default
    expect(htmlEl(el(panel, "list").querySelector('[data-id="c2"]')!).hidden).toBe(true)
    send(panel, payload)
    expect(htmlEl(el(panel, "list").querySelector('[data-id="c2"]')!).hidden).toBe(true)
  })
})

describe("sessions webview — section header counts painted rows", () => {
  function headCount(panel: Panel): string {
    return htmlEl(el(panel, "list").querySelector('.ghead[data-key="running"] .n')).textContent ?? ""
  }

  it("counts only painted rows, with folded descendants as a separate +N", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [QUIET_PARENT_ROW, CHILD_ROW])] }))
    // Two rows in the group, one folded under the collapsed parent.
    expect(headCount(panel)).toBe("1+1")
    const count = htmlEl(el(panel, "list").querySelector('.ghead[data-key="running"] .n'))
    expect(count.getAttribute("title")).toBe("1 shown · 1 nested (collapsed)")
  })

  it("counts every row and shows no +N once nothing is folded", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [PARENT_ROW, CHILD_ROW])] }))
    expect(headCount(panel)).toBe("2")
    expect(el(panel, "list").querySelector('.ghead[data-key="running"] .n .nested')).toBeNull()
  })

  it("follows the operator's own collapse — the count drops as rows fold away", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [PARENT_ROW, CHILD_ROW])] }))
    click(panel, el(panel, "list").querySelector('[data-id="p1"] .rtw')!)
    expect(headCount(panel)).toBe("1+1")
  })
})

describe("sessions webview — mission view (focus mode)", () => {
  // The exited child sits in "Earlier" outside focus mode; in focus mode the
  // whole tree renders, terminated rows included (dimmed but legible).
  const FOCUS_PAYLOAD = {
    rootId: "p1",
    rootLabel: "migration-lead",
    counts: "3 sessions · 1 running · 1 done",
    rows: [
      PARENT_ROW,
      { ...ROW_DONE, depth: 1, hasChildren: false, subtreeStatus: "done", defaultExpanded: false },
      { ...ROW_A, hasChildren: false, subtreeStatus: "working", defaultExpanded: false },
    ],
  }

  it("offers the mission-view affordance on a focusable depth-0 row only, in the shared .acts slot", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...QUIET_PARENT_ROW, focusable: true }, CHILD_ROW, ROW_A])] }))
    const parentBtn = htmlEl(el(panel, "list").querySelector('[data-id="p1"] [data-focus="p1"]'))
    expect(parentBtn.getAttribute("aria-label")).toContain("mission view")
    expect(parentBtn.className).toContain("abtn")
    // A child row and a childless root get no affordance.
    expect(el(panel, "list").querySelector('[data-id="c2"] [data-focus]')).toBeNull()
    expect(el(panel, "list").querySelector('[data-id="s1"] [data-focus]')).toBeNull()
  })

  it("clicking the affordance posts focus (not open) and keeps the row unopened", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [{ ...QUIET_PARENT_ROW, focusable: true }])] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector('[data-id="p1"] [data-focus="p1"]')!)
    expect(panel.posted).toEqual([{ type: "focus", id: "p1" }])
  })

  it("entering focus paints the header + whole tree, no sections, and dims the exited child", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ focus: FOCUS_PAYLOAD, groups: [] }))
    const list = el(panel, "list")
    expect(list.querySelector(".mtitle")!.textContent).toContain("Mission · migration-lead")
    expect(list.querySelector(".mcounts")!.textContent).toBe("3 sessions · 1 running · 1 done")
    expect([...list.querySelectorAll(".ghead")]).toHaveLength(0)
    expect([...list.querySelectorAll(".row")]).toHaveLength(3)
    // Terminated child rows render dimmed but fully legible (present, not .gone).
    const doneRow = htmlEl(list.querySelector('[data-id="s2"]')!)
    expect(doneRow.className).toContain(" ended")
    expect(doneRow.hidden).toBe(false)
    // Rail, lane control, filter and footer are suspended while focused.
    expect((panel.document as DomDocument & { body: DomElement }).body.className).toContain("focus-mode")
  })

  it("the breadcrumb posts unfocus and leaving focus restores the sections and clears the dimming", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ focus: FOCUS_PAYLOAD, groups: [] }))
    panel.posted.length = 0
    click(panel, el(panel, "list").querySelector("[data-unfocus]")!)
    expect(panel.posted).toEqual([{ type: "unfocus" }])
    send(panel, modelMessage({ groups: [group("earlier", "Earlier", [ROW_DONE])] }))
    const list = el(panel, "list")
    expect(list.querySelector(".mhead")).toBeNull()
    expect([...list.querySelectorAll(".ghead")]).toHaveLength(1)
    expect(htmlEl(list.querySelector('[data-id="s2"]')!).className).not.toContain(" ended")
    expect((panel.document as DomDocument & { body: DomElement }).body.className).not.toContain("focus-mode")
  })

  it("survives a live re-render while focused, like the sectioned list does", () => {
    const panel = renderPanel()
    const payload = modelMessage({ focus: FOCUS_PAYLOAD, groups: [] })
    send(panel, payload)
    send(panel, payload)
    expect([...el(panel, "list").querySelectorAll(".row")]).toHaveLength(3)
  })

  it("leaves the #1262 painted-row counters untouched — focus adds no +N or header of its own", () => {
    const panel = renderPanel()
    send(panel, modelMessage({ groups: [group("running", "Running", [QUIET_PARENT_ROW, CHILD_ROW])] }))
    expect((htmlEl(el(panel, "list").querySelector('.ghead[data-key="running"] .n')).textContent ?? "")).toBe("1+1")
    send(panel, modelMessage({ focus: { ...FOCUS_PAYLOAD, counts: "2 sessions" }, groups: [] }))
    expect(el(panel, "list").querySelector(".ghead .n")).toBeNull()
  })
})

describe("sessions webview — workspace color picker", () => {
  function openStudioPopover(panel: Panel): DomElement {
    send(panel, modelMessage())
    panel.posted.length = 0
    click(panel, el(panel, "rail").querySelector('[data-color-trigger][data-slug="studio"]')!)
    return el(panel, "color-popover")
  }

  function isHidden(element: DomElement): boolean {
    return htmlEl(element).hidden
  }

  it("renders a swatch trigger on the chip, separate from the project-select label", () => {
    const panel = renderPanel()
    send(panel, modelMessage())
    const trigger = htmlEl(el(panel, "rail").querySelector('[data-color-trigger][data-slug="studio"]'))
    expect(trigger.tagName).toBe("BUTTON")
    expect(trigger.getAttribute("aria-label")).toContain("Demo App")
    expect(trigger.querySelector(".psq")?.getAttribute("style")).toContain("#c45c26")
    // The "All" chip has no css — no swatch trigger for it.
    expect(el(panel, "rail").querySelector('[data-color-trigger][data-slug=""]')).toBeNull()
  })

  it("clicking the swatch trigger opens the popover without also selecting the project", () => {
    const panel = renderPanel()
    const popover = openStudioPopover(panel)
    expect(isHidden(popover)).toBe(false)
    expect(panel.posted).toEqual([])
  })

  it("the popover renders every palette swatch plus the reset affordance, marking the active one", () => {
    const panel = renderPanel()
    const popover = openStudioPopover(panel)
    const swatches = [...popover.querySelectorAll(".swatch")]
    expect(swatches).toHaveLength(PALETTE.length)
    expect(htmlEl(swatches[0]!).className).toContain("active") // ROW colorIndex 0
    expect(htmlEl(swatches[0]!).getAttribute("aria-checked")).toBe("true")
    expect(htmlEl(swatches[1]!).getAttribute("aria-checked")).toBe("false")
    expect(htmlEl(swatches.at(-1)!).getAttribute("aria-label")).toBe("Unassigned gray")
    expect(el(panel, "swatch-reset").textContent).toBe("Reset to auto")
  })

  it("clicking a swatch posts setColor with the workspace slug + index, and closes the popover", () => {
    const panel = renderPanel()
    const popover = openStudioPopover(panel)
    const swatches = [...popover.querySelectorAll(".swatch")]
    click(panel, swatches[3]!)
    expect(panel.posted).toEqual([{ type: "setColor", slug: "studio", index: 3 }])
    expect(isHidden(popover)).toBe(true)
  })

  it("clicking reset posts setColor with a null index", () => {
    const panel = renderPanel()
    openStudioPopover(panel)
    click(panel, el(panel, "swatch-reset"))
    expect(panel.posted).toEqual([{ type: "setColor", slug: "studio", index: null }])
  })

  it("arrow-key navigation moves the roving tabindex, Enter selects the focused swatch", () => {
    const panel = renderPanel()
    const popover = openStudioPopover(panel)
    const swatches = [...popover.querySelectorAll(".swatch")]
    expect(panel.document.activeElement).toBe(swatches[0])
    swatches[0]!.dispatchEvent(new panel.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    expect(panel.document.activeElement).toBe(swatches[1])
    expect(htmlEl(swatches[1]!).getAttribute("tabindex")).toBe("0")
    expect(htmlEl(swatches[0]!).getAttribute("tabindex")).toBe("-1")
    swatches[1]!.dispatchEvent(new panel.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(panel.posted).toEqual([{ type: "setColor", slug: "studio", index: 1 }])
  })

  it("Escape closes the popover and restores focus to the trigger", () => {
    const panel = renderPanel()
    const popover = openStudioPopover(panel)
    const trigger = el(panel, "rail").querySelector('[data-color-trigger][data-slug="studio"]')!
    panel.document.dispatchEvent(new panel.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    expect(isHidden(popover)).toBe(true)
    expect(panel.document.activeElement).toBe(trigger)
  })

  it("clicking outside the popover dismisses it without posting a message", () => {
    const panel = renderPanel()
    const popover = openStudioPopover(panel)
    click(panel, el(panel, "list"))
    expect(isHidden(popover)).toBe(true)
    expect(panel.posted).toEqual([])
  })

  it("hydrates the swatch grid from the host-posted palette/paletteNames rather than a hardcoded copy", () => {
    const panel = renderPanel()
    send(
      panel,
      modelMessage({
        palette: ["#111111", "#222222"],
        paletteNames: ["Custom One", "Custom Two"],
        rail: [
          { slug: null, label: "All", css: undefined, colorIndex: undefined, count: 1, awaiting: false },
          { slug: "studio", label: "Demo App", css: "#111111", colorIndex: 0, count: 1, awaiting: false },
        ],
      }),
    )
    click(panel, el(panel, "rail").querySelector('[data-color-trigger][data-slug="studio"]')!)
    const swatches = [...el(panel, "color-popover").querySelectorAll(".swatch")]
    expect(swatches).toHaveLength(2)
    expect(htmlEl(swatches[1]!).getAttribute("aria-label")).toBe("Custom Two")
  })
})
