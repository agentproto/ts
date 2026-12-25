/**
 * `board-clerk` - the BOARD arm of the clerk hook: the pass that turns an
 * agent's turn into board rows.
 *
 * Covers the extraction rules (task / promise / blocker, French and English),
 * the duplicate diff against the board, a replayed pass, a failing ledger,
 * the board resolution, and the gate: with the hook off - the DEFAULT - and
 * for an existing configuration that never names the arm, nothing is written.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  CLERK_HOOK_DEFAULTS,
  boardItemKey,
  classifyBoardSentence,
  createClerkPassRunner,
  createClerkTurnEndController,
  extractBoardItems,
  isSameBoardItem,
  normalizeBoardTitle,
  parseAgentClerkHook,
  parseClerkHookLevel,
  resolveClerkHookConfig,
  runBoardClerkPass,
  type BoardClerkLedger,
  type BoardClerkTask,
  type BoardClerkTurn,
  type ClerkHookConfig,
  type ClerkTurnEndEvent,
} from "../index.js"

const MIN = 60_000

function boardConfig(overrides: Partial<ClerkHookConfig> = {}): ClerkHookConfig {
  return { ...CLERK_HOOK_DEFAULTS, enabled: true, debounceMs: 10 * MIN, run: { board: {} }, ...overrides }
}

type Write = { title: string; boardId?: string; meta?: Record<string, string>; idempotencyKey?: string }

/** A ledger fake that behaves like the real one on an idempotency key: an open
 *  row under the key is returned (`existing`), a closed one is refused. */
function fakeLedger(opts: { rows?: BoardClerkTask[]; boardId?: string } = {}) {
  const rows = [...(opts.rows ?? [])]
  const keys = new Map<string, BoardClerkTask>()
  const writes: Write[] = []
  const ledger: BoardClerkLedger = {
    list: () => rows,
    create: input => {
      const prior = input.idempotencyKey ? keys.get(input.idempotencyKey) : undefined
      if (prior) {
        return prior.status === "pending"
          ? { ok: true, existing: true }
          : { ok: false, error: "closed", code: "idempotency_key_closed" }
      }
      writes.push({
        title: input.title,
        ...(input.boardId !== undefined ? { boardId: input.boardId } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      })
      const row: BoardClerkTask = {
        taskId: `task_${writes.length}`,
        boardId: input.boardId ?? opts.boardId ?? "tree:root",
        title: input.title,
        status: "pending",
      }
      rows.push(row)
      if (input.idempotencyKey) keys.set(input.idempotencyKey, row)
      return { ok: true }
    },
    resolveBoardId: (_caller, explicit) => explicit ?? opts.boardId ?? "tree:root",
  }
  return { ledger, writes, rows, keys }
}

function createSessionEventBus() {
  const handlers = new Map<string, Set<(ev: ClerkTurnEndEvent) => void>>()
  return {
    on(type: "session:turn-end", handler: (ev: ClerkTurnEndEvent) => void): () => void {
      const set = handlers.get(type) ?? new Set()
      set.add(handler)
      handlers.set(type, set)
      return () => set.delete(handler)
    },
    emit(ev: ClerkTurnEndEvent): void {
      for (const handler of handlers.get(ev.type) ?? []) handler(ev)
    },
  }
}

const turnEnd = (sessionId: string): ClerkTurnEndEvent => ({ type: "session:turn-end", sessionId })

const REPORT_TURNS: BoardClerkTurn[] = [
  {
    role: "assistant",
    text: "Je m'engage à envoyer le rapport vendredi. La livraison est bloquée par le budget. TODO: relire la roadmap.",
  },
]

describe("board sentence classification", () => {
  it("reads a French blocker as a blocker", () => {
    expect(classifyBoardSentence("La livraison est bloquée par le budget")).toBe("blocker")
    expect(classifyBoardSentence("On est en attente de la validation du CTO")).toBe("blocker")
    expect(classifyBoardSentence("Je n'ai pas de réponse de l'équipeinfra")).toBe("blocker")
  })

  it("reads a French promise as a promise", () => {
    expect(classifyBoardSentence("Je m'engage à envoyer le rapport vendredi")).toBe("promise")
    expect(classifyBoardSentence("Je prends en charge le dossier de facturation")).toBe("promise")
    expect(classifyBoardSentence("Je vais merger la PR demain")).toBe("promise")
  })

  it("reads a French task as a task", () => {
    expect(classifyBoardSentence("TODO: relire la roadmap")).toBe("task")
    expect(classifyBoardSentence("Il faut revoir le planning")).toBe("task")
    expect(classifyBoardSentence("Prochaine étape: relancer le client")).toBe("task")
  })

  it("reads the English phrasings too", () => {
    expect(classifyBoardSentence("The release is blocked by the missing key")).toBe("blocker")
    expect(classifyBoardSentence("I will ship the report on Friday")).toBe("promise")
    expect(classifyBoardSentence("Next step: refactor the parser")).toBe("task")
  })

  it("leaves a sentence that states nothing alone", () => {
    expect(classifyBoardSentence("Bonjour, voici le resume de la semaine")).toBeUndefined()
  })
})

describe("phrases that start or end on an accented letter or an apostrophe", () => {
  it("reads \"à faire\" and \"à valider\" as tasks (\\b has no limit before \"à\")", () => {
    expect(classifyBoardSentence("Reste à faire: le déploiement")).toBe("task")
    expect(classifyBoardSentence("À faire demain")).toBe("task")
    expect(classifyBoardSentence("Le plan est à valider")).toBe("task")
    expect(classifyBoardSentence("À valider par le CTO")).toBe("task")
    // a decomposed "à" (a + combining grave) reads the same
    expect(classifyBoardSentence("Reste a\u0300 faire")).toBe("task")
  })

  it("accepts the typographic apostrophe as well as the typed one", () => {
    for (const [text, kind] of [
      ["I can’t reach the server", "blocker"],
      ["I can't reach the server", "blocker"],
      ["J’attends la réponse du client", "blocker"],
      ["j'attends la réponse du client", "blocker"],
      ["I’ll send the report", "promise"],
      ["Je m’engage à livrer lundi", "promise"],
      ["Je m’occupe de la facturation", "promise"],
      ["Je m'occupe de la facturation", "promise"],
    ] as const) {
      expect(classifyBoardSentence(text)).toBe(kind)
    }
  })

  it("keeps matching the accented endings, and stays off inside another word", () => {
    expect(classifyBoardSentence("Le chantier est bloqué")).toBe("blocker")
    expect(classifyBoardSentence("Les accès sont bloqués")).toBe("blocker")
    expect(classifyBoardSentence("Le service est débloqué")).toBeUndefined()
    expect(classifyBoardSentence("The reaction was fine")).toBeUndefined()
  })
})

describe("extractBoardItems", () => {
  it("reads only the agent's own turns", () => {
    const items = extractBoardItems([
      { role: "user", text: "TODO: peux-tu revoir la roadmap ?" },
      { role: "assistant", text: "Je m'engage à envoyer le rapport vendredi." },
    ])
    expect(items).toHaveLength(1)
    expect(items[0]?.kind).toBe("promise")
    expect(items[0]?.title).toBe("[promise] Je m'engage à envoyer le rapport vendredi.")
  })

  it("splits bullets and sentences", () => {
    const items = extractBoardItems([
      {
        role: "assistant",
        text: "- Bloqué par le budget\n- Je vais merger la PR\n- On mangera ensemble.",
      },
    ])
    expect(items.map(i => i.kind)).toEqual(["blocker", "promise"])
  })

  it("keeps one copy of an item stated twice", () => {
    const items = extractBoardItems([
      { role: "assistant", text: "Je m'engage à envoyer le rapport vendredi." },
      { role: "assistant", text: "Je m'engage à envoyer le rapport vendredi." },
    ])
    expect(items).toHaveLength(1)
  })

  it("honours the kinds filter", () => {
    const items = extractBoardItems(
      [{ role: "assistant", text: "TODO: relire la roadmap. La livraison est bloquée par le budget." }],
      { kinds: ["blocker"] },
    )
    expect(items.map(i => i.kind)).toEqual(["blocker"])
  })
})

describe("board title comparison", () => {
  it("sees the same item through its kind tag and its accent/case noise", () => {
    expect(normalizeBoardTitle("[promise] Envoyer le rapport")).toBe("envoyer le rapport")
    expect(isSameBoardItem(normalizeBoardTitle("[promise] Envoyer le rapport"), "envoyer le rapport")).toBe(
      true,
    )
  })

  it("keeps two different items apart", () => {
    expect(isSameBoardItem(normalizeBoardTitle("[task] Relire la roadmap"), "refaire la roadmap")).toBe(
      false,
    )
  })
})

describe("runBoardClerkPass", () => {
  it("writes the agent's items to the session's board", () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    const result = runBoardClerkPass({ sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger })

    expect(result.boardId).toBe("pm:sarah")
    expect(result.created).toBe(3)
    expect(result.errors).toEqual([])
    expect(writes.map(w => w.title)).toEqual([
      "[promise] Je m'engage à envoyer le rapport vendredi.",
      "[blocker] La livraison est bloquée par le budget.",
      "[task] TODO: relire la roadmap.",
    ])
    expect(writes[0]?.meta).toMatchObject({ source: "clerk-board", kind: "promise", sessionId: "sess_pm" })
    expect(writes[0]?.idempotencyKey).toBe(boardItemKey("sess_pm", result.items[0]!))
  })

  it("honours an explicit board in the config", () => {
    const { ledger, writes } = fakeLedger({ boardId: "tree:root" })
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: [{ role: "assistant", text: "TODO: relire la roadmap" }],
      config: boardConfig({ run: { board: { boardId: "pm:sarah" } } }),
      ledger,
    })
    expect(result.boardId).toBe("pm:sarah")
    expect(writes[0]?.boardId).toBe("pm:sarah")
  })

  it("does not write an item the board already carries, closed rows included", () => {
    const { ledger, writes } = fakeLedger({
      boardId: "pm:sarah",
      rows: [
        { taskId: "task_0", boardId: "pm:sarah", title: "[promise] Je m'engage à envoyer le rapport vendredi.", status: "done" },
      ],
    })
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: [{ role: "assistant", text: "Je m'engage à envoyer le rapport vendredi." }],
      config: boardConfig(),
      ledger,
    })
    expect(result.created).toBe(0)
    expect(result.skipped).toBe(1)
    expect(writes).toHaveLength(0)
  })

  it("caps the number of items one pass writes, and reports what it left for later", () => {
    const { ledger, writes } = fakeLedger()
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: [{ role: "assistant", text: "TODO: un. TODO: deux. TODO: trois. TODO: quatre." }],
      config: boardConfig({ run: { board: { maxItems: 2 } } }),
      ledger,
    })
    expect(result.created).toBe(2)
    expect(result.deferred).toBe(2)
    expect(result.skipped).toBe(0)
    expect(writes).toHaveLength(2)
  })

  it("a row already on the board does not spend the maxItems budget", () => {
    const { ledger, writes } = fakeLedger({
      boardId: "pm:sarah",
      rows: [{ taskId: "t0", boardId: "pm:sarah", title: "[task] TODO: un", status: "done" }],
    })
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: [{ role: "assistant", text: "TODO: un. TODO: deux. TODO: trois. TODO: quatre." }],
      config: boardConfig({ run: { board: { maxItems: 2 } } }),
      ledger,
    })
    expect(writes.map(w => w.title)).toEqual(["[task] TODO: deux.", "[task] TODO: trois."])
    expect(result.skipped).toBe(1)
    expect(result.deferred).toBe(1)
  })

  it("four items with maxItems 2: the second pass writes the last two, in transcript order", () => {
    const { ledger, writes } = fakeLedger()
    const input = {
      sessionId: "sess_pm",
      turns: [{ role: "assistant" as const, text: "TODO: un. TODO: deux. TODO: trois. TODO: quatre." }],
      config: boardConfig({ run: { board: { maxItems: 2 } } }),
      ledger,
    }
    runBoardClerkPass(input)
    const second = runBoardClerkPass(input)
    expect(writes.map(w => w.title)).toEqual(["[task] TODO: un.", "[task] TODO: deux.", "[task] TODO: trois.", "[task] TODO: quatre."])
    expect(second.created).toBe(2)
    expect(second.skipped).toBe(2)
    expect(second.deferred).toBe(0)
    const third = runBoardClerkPass(input)
    expect(third.created).toBe(0)
    expect(third.deferred).toBe(0)
  })

  it("an item stated twice in one pass is written once and spends one slot", () => {
    const { ledger, writes } = fakeLedger()
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: [
        { role: "assistant", text: "TODO: relire la roadmap" },
        { role: "assistant", text: "TODO: relire la roadmap. TODO: deux." },
      ],
      config: boardConfig({ run: { board: { maxItems: 2 } } }),
      ledger,
    })
    expect(writes).toHaveLength(2)
    expect(result.deferred).toBe(0)
  })


  it("reports a refused write instead of throwing", () => {
    const ledger: BoardClerkLedger = {
      list: () => [],
      create: () => ({ ok: false, error: "board \"pm:sarah\" is outside the caller's lineage" }),
      resolveBoardId: () => "pm:sarah",
    }
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: [{ role: "assistant", text: "TODO: relire la roadmap" }],
      config: boardConfig(),
      ledger,
    })
    expect(result.created).toBe(0)
    expect(result.errors).toHaveLength(1)
  })
})

describe("a replayed pass (the durable reaction retries a pass that threw)", () => {
  it("writes nothing the second time", () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    const input = { sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger }
    expect(runBoardClerkPass(input).created).toBe(3)
    const again = runBoardClerkPass(input)
    expect(again.created).toBe(0)
    expect(again.errors).toEqual([])
    expect(writes).toHaveLength(3)
  })

  it("writes nothing the second time even when the board cannot be read back", () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    const blind: BoardClerkLedger = { ...ledger, list: () => [] }
    const input = { sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger: blind }
    expect(runBoardClerkPass(input).created).toBe(3)
    const again = runBoardClerkPass(input)
    expect(again.created).toBe(0)
    expect(again.skipped).toBe(3)
    expect(writes).toHaveLength(3)
  })

  it("does not recreate an item whose row was closed since", () => {
    const { ledger, writes, rows } = fakeLedger({ boardId: "pm:sarah" })
    const blind: BoardClerkLedger = { ...ledger, list: () => [] }
    const input = { sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger: blind }
    runBoardClerkPass(input)
    for (const r of rows) r.status = "done"
    const again = runBoardClerkPass(input)
    expect(again.created).toBe(0)
    expect(again.errors).toEqual([])
    expect(writes).toHaveLength(3)
  })

  it("after a pass that died halfway, the replay writes only the missing items", () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    let calls = 0
    const dying: BoardClerkLedger = {
      ...ledger,
      create: (input, caller) => {
        if (++calls === 2) throw new Error("disk full")
        return ledger.create(input, caller)
      },
    }
    const first = runBoardClerkPass({ sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger: dying })
    expect(first.created).toBe(2)
    const replay = runBoardClerkPass({ sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger })
    expect(replay.created).toBe(1)
    expect(writes.map(w => w.title)).toEqual([
      "[promise] Je m'engage à envoyer le rapport vendredi.",
      "[task] TODO: relire la roadmap.",
      "[blocker] La livraison est bloquée par le budget.",
    ])
  })

  it("keys differ across sessions and kinds", () => {
    const [item] = extractBoardItems([{ role: "assistant", text: "TODO: relire la roadmap" }])
    expect(boardItemKey("sess_a", item!)).not.toBe(boardItemKey("sess_b", item!))
  })
})

describe("a failing ledger never breaks the pass", () => {
  it("keeps writing the other items when one write throws", () => {
    const { ledger, writes } = fakeLedger()
    let calls = 0
    const flaky: BoardClerkLedger = {
      ...ledger,
      create: (input, caller) => {
        if (++calls === 1) throw new Error("ledger offline")
        return ledger.create(input, caller)
      },
    }
    const result = runBoardClerkPass({ sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig(), ledger: flaky })
    expect(result.created).toBe(2)
    expect(result.errors).toEqual(["create: ledger offline"])
    expect(writes).toHaveLength(2)
  })

  it("still writes when the board cannot be read", () => {
    const { ledger, writes } = fakeLedger()
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: REPORT_TURNS,
      config: boardConfig(),
      ledger: { ...ledger, list: () => { throw new Error("read failed") } },
    })
    expect(result.created).toBe(3)
    expect(result.errors).toEqual(["list: read failed"])
    expect(writes).toHaveLength(3)
  })

  it("returns a report, not an exception, when the board cannot be resolved", () => {
    const { ledger, writes } = fakeLedger()
    const result = runBoardClerkPass({
      sessionId: "sess_pm",
      turns: REPORT_TURNS,
      config: boardConfig(),
      ledger: { ...ledger, resolveBoardId: () => { throw new Error("no such session") } },
    })
    expect(result.created).toBe(0)
    expect(result.errors).toEqual(["board: no such session"])
    expect(writes).toHaveLength(0)
  })

  it("through the runner: a ledger that throws does not reject the pass", async () => {
    const throwing: BoardClerkLedger = {
      list: () => { throw new Error("down") },
      create: () => { throw new Error("down") },
      resolveBoardId: () => { throw new Error("down") },
    }
    const runPass = createClerkPassRunner({
      runBoardClerk: input =>
        runBoardClerkPass({ sessionId: input.sessionId, turns: REPORT_TURNS, config: input.config, ledger: throwing }),
    })
    const out = (await runPass({ sessionId: "sess_pm", session: { id: "sess_pm", kind: "agent-cli" }, config: boardConfig() })) as {
      created: number
    }
    expect(out.created).toBe(0)
  })
})

describe("the board arm in the configuration", () => {
  it("naming `board` with no option still picks the arm, through the parser", () => {
    expect(parseClerkHookLevel({ run: { board: {} } }).run).toEqual({ board: {} })
    const agent = parseAgentClerkHook({ hooks: { clerk: { run: { board: {} } } } })
    const resolved = resolveClerkHookConfig({ daemon: parseClerkHookLevel({ enabled: true, run: { routine: "session-steward-hourly" } }), agent })
    expect(resolved.config.run.board).toEqual({})
    expect(resolved.config.run.routine).toBeUndefined()
    expect(resolved.sources.run).toBe("agent")
  })

  it("an empty board at a workspace level replaces an inherited command", () => {
    const resolved = resolveClerkHookConfig({
      daemon: parseClerkHookLevel({ run: { command: "echo", args: ["x"] } }),
      workspace: parseClerkHookLevel({ run: { board: {} } }),
    })
    expect(resolved.config.run.command).toBeUndefined()
    expect(resolved.config.run.args).toBeUndefined()
    expect(resolved.config.run.board).toEqual({})
  })

  it("a `kinds` with only unknown values writes nothing and says so, never everything", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const level = parseClerkHookLevel({ run: { board: { kinds: ["taks", "blockers"] } } })
      expect(level.run?.board?.kinds).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain("run.board.kinds")
      const { ledger, writes } = fakeLedger()
      runBoardClerkPass({ sessionId: "sess_pm", turns: REPORT_TURNS, config: boardConfig({ run: level.run! }), ledger })
      expect(writes).toHaveLength(0)
    } finally {
      warn.mockRestore()
    }
  })

  it("keeps the valid kinds of a partly wrong list, and a non-list `kinds` writes nothing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(parseClerkHookLevel({ run: { board: { kinds: ["task", "oops"] } } }).run?.board?.kinds).toEqual(["task"])
      expect(parseClerkHookLevel({ run: { board: { kinds: "task" } } }).run?.board?.kinds).toEqual([])
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it("valid kinds do not warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(parseClerkHookLevel({ run: { board: { kinds: ["task", "promise"] } } }).run?.board?.kinds).toEqual(["task", "promise"])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it("replaces the inherited routine arm (the arms are exclusive)", () => {
    const agent = parseAgentClerkHook({ hooks: { clerk: { run: { board: { boardId: "pm:sarah" } } } } })
    const resolved = resolveClerkHookConfig({ daemon: { run: { routine: "session-steward-hourly" } }, agent })
    expect(resolved.config.run.routine).toBeUndefined()
    expect(resolved.config.run.board).toEqual({ boardId: "pm:sarah" })
    expect(resolved.sources.run).toBe("agent")
  })

  it("merges the board options per field", () => {
    const workspace = { run: { board: { boardId: "pm:sarah", maxItems: 3 } } }
    const agent = parseAgentClerkHook({ hooks: { clerk: { run: { board: { maxItems: 1 } } } } })
    const resolved = resolveClerkHookConfig({ workspace, agent })
    expect(resolved.config.run.board).toEqual({ boardId: "pm:sarah", maxItems: 1 })
  })

  it("keeps the board arm off by default", () => {
    const resolved = resolveClerkHookConfig({})
    expect(resolved.config.enabled).toBe(false)
    expect(resolved.config.run.board).toBeUndefined()
  })
})

describe("the board arm is off unless asked for", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("is not part of the built-in defaults, nor of a configuration that never names it", () => {
    expect(CLERK_HOOK_DEFAULTS.enabled).toBe(false)
    expect(CLERK_HOOK_DEFAULTS.run).toEqual({})
    // A level that names an arm replaces the arm below it (the arms are exclusive):
    // the workspace's command wins over the daemon's routine, and no board appears.
    const overridden = resolveClerkHookConfig({
      daemon: parseClerkHookLevel({ enabled: true, run: { routine: "session-steward-hourly" } }),
      workspace: parseClerkHookLevel({ run: { command: "echo", args: ["x"], timeoutMs: 5 } }),
    }).config
    expect(overridden.run.board).toBeUndefined()
    expect(overridden.run.routine).toBeUndefined()
    expect(overridden.run.command).toBe("echo")
    expect(overridden.run.args).toEqual(["x"])
    expect(overridden.run.timeoutMs).toBe(5)
    // Only the daemon names the routine: it is kept, and still no board.
    const kept = resolveClerkHookConfig({
      daemon: parseClerkHookLevel({ enabled: true, run: { routine: "session-steward-hourly" } }),
    }).config
    expect(kept.run.routine).toBe("session-steward-hourly")
    expect(kept.run.board).toBeUndefined()
    expect(kept.run.command).toBeUndefined()
    expect(resolveClerkHookConfig({}).config).toEqual(CLERK_HOOK_DEFAULTS)
  })

  it("an existing routine or command arm never reaches the board runner", async () => {
    const runBoardClerk = vi.fn()
    const triggerRoutine = vi.fn().mockResolvedValue("ok")
    const runPass = createClerkPassRunner({ runBoardClerk, triggerRoutine })
    const session = { id: "sess_pm", kind: "agent-cli" }
    await runPass({ sessionId: "sess_pm", session, config: { ...boardConfig(), run: { routine: "session-steward-hourly" } } })
    await runPass({ sessionId: "sess_pm", session, config: { ...boardConfig(), run: {} } })
    expect(triggerRoutine).toHaveBeenCalledTimes(1)
    expect(runBoardClerk).not.toHaveBeenCalled()
  })

  it("a programmatic config carrying several arms runs the routine, then the board, then the command", async () => {
    const runBoardClerk = vi.fn().mockResolvedValue("board")
    const triggerRoutine = vi.fn().mockResolvedValue("routine")
    const allowCommand = vi.fn().mockResolvedValue(true)
    const spawnCommand = vi.fn().mockResolvedValue({ code: 0 })
    const runPass = createClerkPassRunner({ runBoardClerk, triggerRoutine, allowCommand, spawnCommand })
    const session = { id: "sess_pm", kind: "agent-cli" }
    const all = { routine: "r", board: {}, command: "echo" }
    expect(await runPass({ sessionId: "sess_pm", session, config: { ...boardConfig(), run: all } })).toBe("routine")
    expect(await runPass({ sessionId: "sess_pm", session, config: { ...boardConfig(), run: { board: {}, command: "echo" } } })).toBe("board")
    expect(triggerRoutine).toHaveBeenCalledTimes(1)
    expect(runBoardClerk).toHaveBeenCalledTimes(1)
    expect(allowCommand).not.toHaveBeenCalled()
    expect(spawnCommand).not.toHaveBeenCalled()
  })

  it("the parser drops the lower arms in the same order", () => {
    expect(parseClerkHookLevel({ run: { routine: "r", board: {}, command: "echo" } }).run).toEqual({ routine: "r" })
    expect(parseClerkHookLevel({ run: { board: {}, command: "echo", args: ["x"] } }).run).toEqual({ board: {} })
  })

  it("the arm is refused, never skipped, when the host wired no board clerk", async () => {
    const runPass = createClerkPassRunner({})
    await expect(
      runPass({ sessionId: "sess_pm", session: { id: "sess_pm", kind: "agent-cli" }, config: boardConfig() }),
    ).rejects.toThrow(/no board clerk is wired/)
  })

  it("writes nothing when the resolved config says disabled (the default)", async () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    const bus = createSessionEventBus()
    const controller = createClerkTurnEndController({
      registry: { get: () => ({ id: "sess_pm", kind: "agent-cli" }) },
      sessionEvents: bus,
      resolveConfig: session => resolveClerkHookConfig({ agent: session.clerkHook }).config,
      runPass: createClerkPassRunner({
        runBoardClerk: input =>
          runBoardClerkPass({ sessionId: input.sessionId, turns: REPORT_TURNS, config: input.config, ledger }),
      }),
    })
    bus.emit(turnEnd("sess_pm"))
    vi.advanceTimersByTime(30 * MIN)
    await vi.waitFor(() => expect(controller.pendingIds()).toEqual([]))
    expect(writes).toHaveLength(0)
    controller.dispose()
  })

  it("enabled without naming the board arm still writes nothing", async () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    const bus = createSessionEventBus()
    const controller = createClerkTurnEndController({
      registry: { get: () => ({ id: "sess_pm", kind: "agent-cli" }) },
      sessionEvents: bus,
      resolveConfig: () => ({ ...CLERK_HOOK_DEFAULTS, enabled: true }),
      runPass: createClerkPassRunner({
        runBoardClerk: input =>
          runBoardClerkPass({ sessionId: input.sessionId, turns: REPORT_TURNS, config: input.config, ledger }),
      }),
    })
    bus.emit(turnEnd("sess_pm"))
    vi.advanceTimersByTime(30 * MIN)
    await vi.waitFor(() => expect(controller.pendingIds()).toEqual([]))
    expect(writes).toHaveLength(0)
    controller.dispose()
  })

  it("writes to the board once the hook is enabled and names the arm", async () => {
    const { ledger, writes } = fakeLedger({ boardId: "pm:sarah" })
    const bus = createSessionEventBus()
    const controller = createClerkTurnEndController({
      registry: { get: () => ({ id: "sess_pm", kind: "agent-cli" }) },
      sessionEvents: bus,
      resolveConfig: () => boardConfig(),
      runPass: createClerkPassRunner({
        runBoardClerk: input =>
          runBoardClerkPass({
            sessionId: input.sessionId,
            turns: [{ role: "assistant", text: "Je m'engage à envoyer le rapport vendredi." }],
            config: input.config,
            ledger,
          }),
      }),
    })
    bus.emit(turnEnd("sess_pm"))
    vi.advanceTimersByTime(10 * MIN)
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]?.title).toBe("[promise] Je m'engage à envoyer le rapport vendredi.")
    controller.dispose()
  })
})
