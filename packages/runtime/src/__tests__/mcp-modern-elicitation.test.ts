import { describe, it, expect, afterEach } from "vitest"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type PendingPermission } from "../sessions/sessions.js"
import {
  buildPermissionElicitation,
  canonicalArgsHash,
  clientSupportsElicitation,
  createHumanGate,
  createMrtrStateStore,
  isSecretField,
  validateFlatFormSchema,
  type MrtrEntityKind,
} from "../mcp-modern/index.js"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentproto-mrtr-unit-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

it("reports an approval link refusal only while a configured console link is needed", async () => {
  let base: string | undefined
  let status = "pending"
  const gate = createHumanGate({
    sessions: createSessionsRegistry({ persist: false }),
    stateStore: createMrtrStateStore({ dir: makeTempDir() }),
    approvals: { get: id => ({ id, status }) },
    surfaces: () => ({ approvals: true, runs: false, ...(base ? { approvalsUiBaseUrl: base } : {}) }),
    approvalLinkRefusal: async () => "Open it in the paired browser.",
  })
  const original = { content: [{ type: "text", text: "Approval status" }] }
  const call = (forward = async () => original) => gate.handleToolCall({
    tool: "approval_wait",
    params: { arguments: { id: "apr_example" } },
    clientCapabilities: { elicitation: { url: {} } },
  }, forward)
  expect(await call()).toEqual(original)
  base = "https://console.example.test/approvals"
  expect(await call()).toMatchObject({ content: [...original.content, { text: "Open it in the paired browser." }] })
  expect(await call(async () => { status = "approved"; return original })).toEqual(original)
  expect(await call()).toEqual(original)
})

describe("MRTR state store (signed tokens, HMAC persistence, durability)", () => {
  it("mints, verifies, and single-use consumes a token; persists HMAC key with mode 0600", () => {
    const dir = makeTempDir()
    const store = createMrtrStateStore({ dir })
    const keyMode = statSync(join(dir, "hmac-key.json")).mode & 0o777
    expect(keyMode).toBe(0o600)

    const argsHash = canonicalArgsHash({ name: "permissions_list", arguments: { sessionId: "sess_1" } })
    const token = store.mint({
      kind: "permission",
      entityId: "perm-1",
      requestKey: "perm_perm-1",
      callerSessionId: "sess_parent",
      tool: "permissions_list",
      argsHash,
    })

    const ok = store.verifyAndConsume(token, {
      tool: "permissions_list",
      argsHash,
      callerSessionId: "sess_parent",
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.state.entityId).toBe("perm-1")
      expect(ok.state.kind).toBe("permission")
    }

    // Replaying the same nonce is refused.
    const replay = store.verifyAndConsume(token, {
      tool: "permissions_list",
      argsHash,
      callerSessionId: "sess_parent",
    })
    expect(replay).toMatchObject({ ok: false, reason: "replayed" })
  })

  it("refuses a correctly signed token whose kind is not a known surface", () => {
    const store = createMrtrStateStore({ dir: makeTempDir() })
    const argsHash = canonicalArgsHash({ name: "approval_get", arguments: { id: "apr_1" } })
    const forged = store.mint({ kind: "forged" as MrtrEntityKind, entityId: "apr_1", tool: "approval_get", argsHash })
    expect(store.verifyAndConsume(forged, { tool: "approval_get", argsHash })).toMatchObject({ ok: false, reason: "unsupported_kind" })
  })

  it("supports HMAC key rotation while keeping tokens signed by the previous key valid", () => {
    const dir = makeTempDir()
    const store = createMrtrStateStore({ dir })
    const argsHash = canonicalArgsHash({ name: "permissions_list", arguments: {} })
    const beforeRotation = store.mint({
      kind: "approval",
      entityId: "apr_1",
      tool: "approval_get",
      argsHash,
    })

    store.rotateKey()
    const afterRotation = store.mint({
      kind: "approval",
      entityId: "apr_2",
      tool: "approval_get",
      argsHash,
    })

    expect(store.verifyAndConsume(beforeRotation, { tool: "approval_get", argsHash }).ok).toBe(true)
    expect(store.verifyAndConsume(afterRotation, { tool: "approval_get", argsHash }).ok).toBe(true)
  })

  it("rejects single-byte tampering, expiry, and tool/args/caller mismatches", () => {
    let nowMs = 1_700_000_000_000
    const dir = makeTempDir()
    const store = createMrtrStateStore({ dir, now: () => nowMs, defaultTtlMs: 30_000 })
    const argsHash = canonicalArgsHash({ name: "permissions_list", arguments: { sessionId: "s1" } })

    const token = store.mint({
      kind: "permission",
      entityId: "perm-1",
      callerSessionId: "sess_a",
      tool: "permissions_list",
      argsHash,
    })

    // Tamper one character in the signature.
    const last = token.slice(-1)
    const tampered = token.slice(0, -1) + (last === "A" ? "B" : "A")
    expect(store.verifyAndConsume(tampered, { tool: "permissions_list", argsHash, callerSessionId: "sess_a" })).toMatchObject({
      ok: false,
      reason: "invalid_signature",
    })

    // Mismatched tool, args, or caller.
    expect(store.verifyAndConsume(token, { tool: "other_tool", argsHash, callerSessionId: "sess_a" })).toMatchObject({
      ok: false,
      reason: "mismatch",
    })
    expect(
      store.verifyAndConsume(token, {
        tool: "permissions_list",
        argsHash: canonicalArgsHash({ name: "permissions_list", arguments: { sessionId: "s2" } }),
        callerSessionId: "sess_a",
      }),
    ).toMatchObject({ ok: false, reason: "mismatch" })
    expect(store.verifyAndConsume(token, { tool: "permissions_list", argsHash, callerSessionId: "sess_b" })).toMatchObject({
      ok: false,
      reason: "mismatch",
    })

    // Expiry.
    nowMs += 31_000
    expect(store.verifyAndConsume(token, { tool: "permissions_list", argsHash, callerSessionId: "sess_a" })).toMatchObject({
      ok: false,
      reason: "expired",
    })
  })

  it("fails volatile permission/question tokens with input_unavailable across restart while keeping durable approval/run-input tokens valid", () => {
    const dir = makeTempDir()
    const argsHash = canonicalArgsHash({ name: "probe", arguments: {} })

    const beforeRestart = createMrtrStateStore({ dir, bootId: "boot-1" })
    const permToken = beforeRestart.mint({ kind: "permission", entityId: "p1", tool: "probe", argsHash })
    const questionToken = beforeRestart.mint({ kind: "question", entityId: "q1", tool: "probe", argsHash })
    const approvalToken = beforeRestart.mint({ kind: "approval", entityId: "a1", tool: "probe", argsHash })
    const runToken = beforeRestart.mint({ kind: "run-input", entityId: "r1", tool: "probe", argsHash })

    // Simulate daemon restart on the same persisted directory.
    const afterRestart = createMrtrStateStore({ dir, bootId: "boot-2" })
    expect(afterRestart.verifyAndConsume(permToken, { tool: "probe", argsHash })).toMatchObject({
      ok: false,
      reason: "input_unavailable",
    })
    expect(afterRestart.verifyAndConsume(questionToken, { tool: "probe", argsHash })).toMatchObject({
      ok: false,
      reason: "input_unavailable",
    })
    expect(afterRestart.verifyAndConsume(approvalToken, { tool: "probe", argsHash }).ok).toBe(true)
    expect(afterRestart.verifyAndConsume(runToken, { tool: "probe", argsHash }).ok).toBe(true)

    // Consumed durable nonce stays rejected across a third restart.
    const thirdBoot = createMrtrStateStore({ dir, bootId: "boot-3" })
    expect(thirdBoot.verifyAndConsume(approvalToken, { tool: "probe", argsHash })).toMatchObject({
      ok: false,
      reason: "replayed",
    })
  })
})

describe("elicitation schema builder, flat schema guard, and secret guard", () => {
  it("parses clientCapabilities.elicitation per 2026-07-28 rules", () => {
    expect(clientSupportsElicitation(undefined, "form")).toBe(false)
    expect(clientSupportsElicitation({}, "form")).toBe(false)
    expect(clientSupportsElicitation({ elicitation: {} }, "form")).toBe(true)
    expect(clientSupportsElicitation({ elicitation: {} }, "url")).toBe(false)
    expect(clientSupportsElicitation({ elicitation: { form: {}, url: {} } }, "form")).toBe(true)
    expect(clientSupportsElicitation({ elicitation: { form: {}, url: {} } }, "url")).toBe(true)
    expect(clientSupportsElicitation({ elicitation: { url: {} } }, "form")).toBe(false)
    expect(clientSupportsElicitation({ elicitation: { url: {} } }, "url")).toBe(true)
  })

  it("rejects non-flat schemas and secret fields in form mode", () => {
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { nested: { type: "object", properties: { a: { type: "string" } } } },
      }).ok,
    ).toBe(false)
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { list: { type: "array", items: { type: "string" } } },
      }).ok,
    ).toBe(false)
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { api_key: { type: "string" } },
      }).ok,
    ).toBe(false)
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { value: { type: "string", description: "Enter your password" } },
      }).ok,
    ).toBe(false)
    expect(isSecretField("access_token")).toBe(true)
    expect(isSecretField("username", "Your GitHub handle")).toBe(false)
  })

  it("builds a form schema from multi-field question.fields (single, multi, text, boolean, number)", () => {
    const pending: PendingPermission = {
      id: "q-1",
      sessionId: "sess_child",
      toolCallId: "q-1",
      text: "Deployment configuration",
      options: [],
      requestedAt: new Date().toISOString(),
      request: "question",
      question: {
        prompt: "Choose deployment settings",
        choices: [],
        allowFreeText: false,
        fields: [
          {
            id: "env",
            input: "single",
            prompt: "Target environment",
            required: true,
            choices: [
              { value: "staging", label: "Staging" },
              { value: "prod", label: "Production" },
            ],
          },
          {
            id: "regions",
            input: "multi",
            prompt: "Regions",
            choices: [
              { value: "eu", label: "Europe" },
              { value: "us", label: "US" },
            ],
          },
          { id: "note", input: "text", prompt: "Release note" },
          { id: "dryRun", input: "boolean", prompt: "Dry run?" },
          { id: "replicas", input: "number", prompt: "Replica count" },
        ],
      },
    }

    const built = buildPermissionElicitation(pending)
    expect(built).not.toBeNull()
    expect(built?.kind).toBe("question")
    expect(built?.request.params.mode).toBe("form")
    expect(built?.request.params.requestedSchema.required).toEqual(["env"])
    expect(built?.request.params.requestedSchema.properties.env?.oneOf).toEqual([
      { const: "staging", title: "Staging" },
      { const: "prod", title: "Production" },
    ])
    expect(built?.request.params.requestedSchema.properties.regions?.type).toBe("array")
    expect(built?.request.params.requestedSchema.properties.note?.type).toBe("string")
    expect(built?.request.params.requestedSchema.properties.dryRun?.type).toBe("boolean")
    expect(built?.request.params.requestedSchema.properties.replicas?.type).toBe("number")
  })

  it("refuses to build a form elicitation when a question field asks for a secret", () => {
    const pending: PendingPermission = {
      id: "q-secret",
      sessionId: "sess_child",
      toolCallId: "q-secret",
      text: "Credentials",
      options: [],
      requestedAt: new Date().toISOString(),
      request: "question",
      question: {
        prompt: "Provide credentials",
        choices: [],
        allowFreeText: false,
        fields: [{ id: "api_key", input: "text", prompt: "Your API key", required: true }],
      },
    }
    expect(buildPermissionElicitation(pending)).toBeNull()
  })

  it("includes scope enum only when allow_always is offered", () => {
    const withAlways: PendingPermission = {
      id: "p-always",
      sessionId: "sess_1",
      toolCallId: "p-always",
      toolName: "Write",
      text: "Allow Write?",
      options: [
        { optionId: "o1", name: "Allow once", kind: "allow_once" },
        { optionId: "o2", name: "Allow always", kind: "allow_always" },
        { optionId: "o3", name: "Reject", kind: "reject_once" },
      ],
      requestedAt: new Date().toISOString(),
    }
    const onceOnly: PendingPermission = {
      ...withAlways,
      id: "p-once",
      options: [
        { optionId: "o1", name: "Allow once", kind: "allow_once" },
        { optionId: "o3", name: "Reject", kind: "reject_once" },
      ],
    }

    expect(buildPermissionElicitation(withAlways)?.request.params.requestedSchema.properties).toHaveProperty("scope")
    expect(buildPermissionElicitation(onceOnly)?.request.params.requestedSchema.properties).not.toHaveProperty("scope")
  })
})

// AIP-45 "MCP transport of a question": a question without `fields` and a plan approval.
describe("question without fields and plan approval (AIP-45 MCP transport of a question)", () => {
  const choiceQuestion: PendingPermission = {
    id: "q-choice",
    sessionId: "sess_child",
    toolCallId: "q-choice",
    text: "Which colour?",
    options: [
      { optionId: "answer:0", name: "Red", kind: "allow_once" },
      { optionId: "answer:1", name: "Blue", kind: "allow_once" },
      { optionId: "decline", name: "Decline to answer", kind: "reject_once" },
    ],
    requestedAt: new Date().toISOString(),
    request: "question",
    question: {
      prompt: "Which colour?",
      choices: [
        { optionId: "answer:0", label: "Red" },
        { optionId: "answer:1", label: "Blue" },
      ],
      allowFreeText: false,
    },
  }
  const freeTextQuestion: PendingPermission = {
    ...choiceQuestion,
    id: "q-free",
    toolCallId: "q-free",
    text: "Say something",
    options: [
      { optionId: "answer", name: "Answer", kind: "allow_once" },
      { optionId: "decline", name: "Decline to answer", kind: "reject_once" },
    ],
    question: { prompt: "Say something", choices: [], allowFreeText: true, freeTextOptionId: "answer" },
  }
  const planApproval: PendingPermission = {
    id: "plan-1",
    sessionId: "sess_child",
    toolCallId: "plan-1",
    text: "Approve the plan?",
    options: [
      { optionId: "other", name: "Something else", kind: "allow_once" },
      { optionId: "keep", name: "Always", kind: "allow_always" },
      { optionId: "plan-reject-first", name: "Not this one", kind: "reject_once" },
      { optionId: "plan-approve", name: "Approve plan", kind: "allow_once" },
      { optionId: "plan-reject", name: "Reject plan", kind: "reject_once" },
    ],
    requestedAt: new Date().toISOString(),
    request: "plan-approval",
    planApproval: { plan: "1. do it", approveOptionId: "plan-approve", rejectOptionId: "plan-reject" },
  }
  const toolPermission: PendingPermission = {
    id: "p-tool",
    sessionId: "sess_child",
    toolCallId: "p-tool",
    toolName: "Write",
    text: "Allow Write?",
    options: [
      { optionId: "o1", name: "Allow once", kind: "allow_once" },
      { optionId: "o2", name: "Allow always", kind: "allow_always" },
      { optionId: "o3", name: "Reject", kind: "reject_once" },
    ],
    requestedAt: new Date().toISOString(),
  }

  /** A gate over one parked prompt; records what reaches `respondPermission`. */
  function gateOver(pending: PendingPermission) {
    const responded: Array<Record<string, unknown>> = []
    let parked = true
    const gate = createHumanGate({
      sessions: {
        get: () => undefined,
        listPendingPermissions: () => (parked ? [pending] : []),
        respondPermission: async (_id: string, input: Record<string, unknown>) => {
          responded.push(input)
          parked = false
          return { ok: true, permission: pending, decision: input.decision as "approve" | "deny" }
        },
      } as unknown as Parameters<typeof createHumanGate>[0]["sessions"],
      stateStore: createMrtrStateStore({ dir: makeTempDir() }),
    })
    const answer = (requestKey: string, response: unknown) =>
      gate.applyResponsesForSession(pending.sessionId, undefined, { [requestKey]: response })
    return { responded, answer, isParked: () => parked }
  }

  it("writes a choice question as one `answer` property with a oneOf of its choices", () => {
    const built = buildPermissionElicitation(choiceQuestion)
    expect(built?.kind).toBe("question")
    expect(built?.requestKey).toBe("question_q-choice")
    expect(built?.request.params.message).toBe("Which colour?")
    expect(built?.request.params.requestedSchema).toEqual({
      type: "object",
      properties: {
        answer: {
          type: "string",
          title: "Answer",
          description: "Which colour?",
          oneOf: [
            { const: "answer:0", title: "Red" },
            { const: "answer:1", title: "Blue" },
          ],
        },
      },
      required: ["answer"],
    })
  })

  it("writes a free-text question as one plain string `answer`", () => {
    const schema = buildPermissionElicitation(freeTextQuestion)?.request.params.requestedSchema
    expect(schema?.properties).toEqual({ answer: { type: "string", title: "Answer", description: "Say something" } })
    expect(schema?.properties).not.toHaveProperty("decision")
  })

  it("does not project a question without fields that asks for a secret, or that names an unknown option", () => {
    expect(buildPermissionElicitation({ ...freeTextQuestion, question: { ...freeTextQuestion.question!, prompt: "Type your password" } })).toBeNull()
    expect(
      buildPermissionElicitation({
        ...choiceQuestion,
        question: { ...choiceQuestion.question!, choices: [{ optionId: "answer:0", label: "My password" }] },
      }),
    ).toBeNull()
    expect(
      buildPermissionElicitation({
        ...choiceQuestion,
        question: { ...choiceQuestion.question!, choices: [{ optionId: "answer:9", label: "Green" }] },
      }),
    ).toBeNull()
    expect(
      buildPermissionElicitation({ ...freeTextQuestion, question: { ...freeTextQuestion.question!, freeTextOptionId: undefined } }),
    ).toBeNull()
  })

  it("resolves a choice answer with its own optionId, not the first allow option", async () => {
    const g = gateOver(choiceQuestion)
    await g.answer("question_q-choice", { action: "accept", content: { answer: "answer:1" } })
    expect(g.responded).toEqual([{ decision: "approve", optionId: "answer:1" }])
  })

  it("resolves a free-text answer with the free-text option and the text as feedback", async () => {
    const g = gateOver(freeTextQuestion)
    await g.answer("question_q-free", { action: "accept", content: { answer: "bonjour" } })
    expect(g.responded).toEqual([{ decision: "approve", optionId: "answer", feedback: "bonjour" }])
  })

  it("writes a question with choices and free text as a plain string, and still resolves a typed choice by its optionId", async () => {
    const mixed: PendingPermission = {
      ...choiceQuestion,
      id: "q-mixed",
      toolCallId: "q-mixed",
      options: [...choiceQuestion.options, { optionId: "other", name: "Other", kind: "allow_once" }],
      question: { ...choiceQuestion.question!, allowFreeText: true, freeTextOptionId: "other" },
    }
    // AIP-45: a closed oneOf would refuse the free text the harness accepts.
    expect(buildPermissionElicitation(mixed)?.request.params.requestedSchema.properties.answer).not.toHaveProperty("oneOf")
    const choice = gateOver(mixed)
    await choice.answer("question_q-mixed", { action: "accept", content: { answer: "answer:1" } })
    expect(choice.responded).toEqual([{ decision: "approve", optionId: "answer:1" }])
    const typed = gateOver(mixed)
    await typed.answer("question_q-mixed", { action: "accept", content: { answer: "Green" } })
    expect(typed.responded).toEqual([{ decision: "approve", optionId: "other", feedback: "Green" }])
  })

  it("leaves a question without fields parked on an empty, absent or off-list answer, and never sends answers", async () => {
    const free = gateOver(freeTextQuestion)
    await free.answer("question_q-free", { action: "accept", content: { answer: "" } })
    await free.answer("question_q-free", { action: "accept", content: {} })
    await free.answer("question_q-free", { action: "accept", content: { decision: "approve" } })
    expect(free.responded).toEqual([])
    expect(free.isParked()).toBe(true)

    const choice = gateOver(choiceQuestion)
    await choice.answer("question_q-choice", { action: "accept", content: { answer: "Purple" } })
    expect(choice.responded).toEqual([])
  })

  it("declines a question without fields as the reject option does, and leaves it parked on cancel", async () => {
    const cancelled = gateOver(choiceQuestion)
    await cancelled.answer("question_q-choice", { action: "cancel" })
    expect(cancelled.responded).toEqual([])
    const declined = gateOver(choiceQuestion)
    await declined.answer("question_q-choice", { action: "decline" })
    expect(declined.responded).toEqual([{ decision: "deny" }])
  })

  it("offers no scope on a plan approval", () => {
    const built = buildPermissionElicitation(planApproval)
    expect(built?.kind).toBe("permission")
    expect(built?.request.params.requestedSchema.properties).toHaveProperty("decision")
    expect(built?.request.params.requestedSchema.properties).not.toHaveProperty("scope")
  })

  it("approves a plan with approveOptionId even when another allow option comes first, whatever the scope", async () => {
    const once = gateOver(planApproval)
    await once.answer("perm_plan-1", { action: "accept", content: { decision: "approve" } })
    expect(once.responded).toEqual([{ decision: "approve", optionId: "plan-approve" }])
    const always = gateOver(planApproval)
    await always.answer("perm_plan-1", { action: "accept", content: { decision: "approve", scope: "always" } })
    expect(always.responded).toEqual([{ decision: "approve", optionId: "plan-approve" }])
  })

  it("rejects a plan with rejectOptionId on deny and on decline", async () => {
    const denied = gateOver(planApproval)
    await denied.answer("perm_plan-1", { action: "accept", content: { decision: "deny" } })
    expect(denied.responded).toEqual([{ decision: "deny", optionId: "plan-reject" }])
    const declined = gateOver(planApproval)
    await declined.answer("perm_plan-1", { action: "decline" })
    expect(declined.responded).toEqual([{ decision: "deny", optionId: "plan-reject" }])
  })

  it("keeps the selection by kind when planApproval is malformed or names an option that is not offered", async () => {
    for (const bad of [undefined, "plan", { approveOptionId: "plan-approve" }, { approveOptionId: "nope", rejectOptionId: "plan-reject" }]) {
      const g = gateOver({ ...planApproval, planApproval: bad })
      expect(buildPermissionElicitation({ ...planApproval, planApproval: bad })?.request.params.requestedSchema.properties).toHaveProperty("scope")
      await g.answer("perm_plan-1", { action: "accept", content: { decision: "approve" } })
      expect(g.responded).toEqual([{ decision: "approve" }])
    }
  })

  it("keeps the tool-permission form and answer unchanged", async () => {
    const built = buildPermissionElicitation(toolPermission)
    expect(built?.kind).toBe("permission")
    expect(built?.requestKey).toBe("perm_p-tool")
    expect(built?.request.params.message).toBe("[Write] Allow Write?")
    expect(built?.request.params.requestedSchema).toEqual({
      type: "object",
      properties: {
        decision: {
          type: "string",
          title: "Decision",
          description: "Approve or deny this tool request",
          oneOf: [
            { const: "approve", title: "Approve" },
            { const: "deny", title: "Deny" },
          ],
        },
        scope: {
          type: "string",
          title: "Scope",
          description: "Apply approval once or always for this session",
          oneOf: [
            { const: "once", title: "Once" },
            { const: "always", title: "Always" },
          ],
          default: "once",
        },
      },
      required: ["decision"],
    })
    const g = gateOver(toolPermission)
    await g.answer("perm_p-tool", { action: "accept", content: { decision: "approve", scope: "always" } })
    expect(g.responded).toEqual([{ decision: "approve", scope: "always" }])
  })
})

// AIP-45 "No secret in a form" / AIP-77 "Flat forms, no secrets": a compound secret term written
// with a space ("API key", "access token") is the same ask as "api_key" or "apikey".
describe("secret hints: compound terms with a space, hyphen, underscore or nothing between the words", () => {
  const COMPOUND_TERMS: ReadonlyArray<readonly [string, string]> = [
    ["api", "key"],
    ["access", "token"],
    ["auth", "token"],
    ["refresh", "token"],
    ["private", "key"],
    ["credit", "card"],
    ["card", "number"],
    ["bearer", "token"],
  ]

  // Space forms: not caught before the fix (the separator was `[_-]?`).
  describe.each(COMPOUND_TERMS)("%s %s (space)", (a, b) => {
    it("is a secret hint in a prompt", () => {
      expect(isSecretField("value", `Paste your ${a} ${b} here`)).toBe(true)
      expect(isSecretField("value", `${a.toUpperCase()} ${b}`)).toBe(true)
    })
    it("is a secret hint with several spaces or a no-break space", () => {
      expect(isSecretField("value", `Your ${a}  ${b}`)).toBe(true)
      expect(isSecretField("value", `Your ${a}\u00a0${b}`)).toBe(true)
    })
    it("is a secret hint across a line break or a tab (whitespace run, fail-safe)", () => {
      expect(isSecretField("value", `Paste your ${a}\n${b}`)).toBe(true)
      expect(isSecretField("value", `Paste your ${a}\t${b}`)).toBe(true)
    })
  })

  // Guards: hyphen, underscore and glued forms were already caught and must stay caught.
  describe.each(COMPOUND_TERMS)("%s %s (guard: hyphen, underscore, glued)", (a, b) => {
    it.each([`${a}-${b}`, `${a}_${b}`, `${a}${b}`])("%s stays a secret hint", form => {
      expect(isSecretField(form)).toBe(true)
      expect(isSecretField("value", `Paste your ${form}`)).toBe(true)
    })
  })

  // Guards: ordinary text that shares a word with a compound term is not a secret ask.
  it.each([
    "What is the key point of this release?",
    "Can you access the dashboard?",
    "Join the private beta?",
    "Pick a card game",
    "A token of thanks",
    "Should I refresh the page?",
    "Which auth flow do you prefer?",
    "Which access level should the bot get?",
    "Number of cards to draw",
    "Use the public API",
    "Private repository or public?",
    "Pass the api keyboard layout",
  ])("guard: %j is not a secret hint", text => {
    expect(isSecretField("value", text)).toBe(false)
  })

  it("validateFlatFormSchema refuses a property whose description or title asks for a token with a space", () => {
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { value: { type: "string", description: "Your access token" } },
      }).ok,
    ).toBe(false)
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { value: { type: "string", title: "Private key" } },
      }).ok,
    ).toBe(false)
  })

  function fieldsQuestion(prompt: string, fieldPrompt: string): PendingPermission {
    return {
      id: "q-space",
      sessionId: "sess_child",
      toolCallId: "q-space",
      text: "Setup",
      options: [],
      requestedAt: new Date().toISOString(),
      request: "question",
      question: {
        prompt,
        choices: [],
        allowFreeText: false,
        fields: [{ id: "value", input: "text", prompt: fieldPrompt, required: true }],
      },
    }
  }

  it("does not project a question with fields whose field prompt says 'Paste your API key'", () => {
    expect(buildPermissionElicitation(fieldsQuestion("Finish setup", "Release note"))).not.toBeNull()
    expect(buildPermissionElicitation(fieldsQuestion("Finish setup", "Paste your API key"))).toBeNull()
  })

  it("does not project a question with fields whose prompt says 'Paste your API key'", () => {
    expect(buildPermissionElicitation(fieldsQuestion("Paste your API key", "Value"))).toBeNull()
  })

  function noFieldsQuestion(prompt: string, labels: readonly string[] = ["Red", "Blue"]): PendingPermission {
    return {
      id: "q-nofields",
      sessionId: "sess_child",
      toolCallId: "q-nofields",
      text: "Question",
      options: [
        ...labels.map((name, i) => ({ optionId: `answer:${i}`, name, kind: "allow_once" as const })),
        { optionId: "decline", name: "Decline to answer", kind: "reject_once" as const },
      ],
      requestedAt: new Date().toISOString(),
      request: "question",
      question: {
        prompt,
        choices: labels.map((label, i) => ({ optionId: `answer:${i}`, label })),
        allowFreeText: false,
      },
    }
  }

  it("does not project a question without fields whose prompt says 'Paste your API key'", () => {
    expect(buildPermissionElicitation(noFieldsQuestion("Which colour?"))?.kind).toBe("question")
    expect(buildPermissionElicitation(noFieldsQuestion("Paste your API key"))).toBeNull()
  })

  it("does not project a question without fields whose choice label names a refresh token", () => {
    expect(buildPermissionElicitation(noFieldsQuestion("Which one?", ["My refresh token", "Skip"]))).toBeNull()
  })
})

// AIP-45 "No secret in a form" / AIP-77 "Flat forms, no secrets": a plural ("Paste your API keys",
// "passwords") asks for the same secret as the singular. The final word boundary used to stop a
// trailing "s" from matching.
describe("secret hints: plural forms", () => {
  const SINGLE_PLURALS = ["passwords", "passwds", "passphrases", "secrets", "payments"] as const

  // Not caught before the fix.
  it.each(SINGLE_PLURALS)("%s is a secret hint", word => {
    expect(isSecretField(word)).toBe(true)
    expect(isSecretField("value", `Paste your ${word} here`)).toBe(true)
    expect(isSecretField("value", word.toUpperCase())).toBe(true)
  })

  const COMPOUND_PLURALS: ReadonlyArray<readonly [string, string]> = [
    ["api", "keys"],
    ["access", "tokens"],
    ["auth", "tokens"],
    ["refresh", "tokens"],
    ["private", "keys"],
    ["credit", "cards"],
    ["card", "numbers"],
    ["bearer", "tokens"],
  ]

  // Not caught before the fix, in every separator form.
  describe.each(COMPOUND_PLURALS)("%s %s", (a, b) => {
    it("is a secret hint with a space", () => {
      expect(isSecretField("value", `Paste your ${a} ${b} here`)).toBe(true)
      expect(isSecretField("value", `${a.toUpperCase()} ${b.toUpperCase()}`)).toBe(true)
    })
    it.each([`${a}_${b}`, `${a}-${b}`, `${a}${b}`])("%s is a secret hint", form => {
      expect(isSecretField(form)).toBe(true)
      expect(isSecretField("value", `Paste your ${form}`)).toBe(true)
    })
  })

  // Guard: "credentials" was already written out in the term list and stays caught.
  it("credentials stays a secret hint", () => {
    expect(isSecretField("credentials")).toBe(true)
    expect(isSecretField("value", "Enter your credentials")).toBe(true)
  })

  // Guards: an optional trailing "s" must not reach into a longer word, and a plural of a single
  // word from a compound term is not a secret ask.
  it.each([
    // the final boundary still applies after the "s": a longer word is not a term
    "Hire a secretary",
    "Plan a secretsanta",
    "Enable passwordless login",
    "Open the paymentsystem docs",
    // plural of one word of a compound term, without the other word
    "Iterate over the keys of the map",
    "A few tokens of thanks",
    "Pick card games for the party",
    "Number of cards to draw",
  ])("guard: %j is not a secret hint", text => {
    expect(isSecretField("value", text)).toBe(false)
  })

  function fieldsQuestion(prompt: string, fieldPrompt: string): PendingPermission {
    return {
      id: "q-plural",
      sessionId: "sess_child",
      toolCallId: "q-plural",
      text: "Setup",
      options: [],
      requestedAt: new Date().toISOString(),
      request: "question",
      question: {
        prompt,
        choices: [],
        allowFreeText: false,
        fields: [{ id: "value", input: "text", prompt: fieldPrompt, required: true }],
      },
    }
  }

  function noFieldsQuestion(prompt: string): PendingPermission {
    const labels = ["Red", "Blue"]
    return {
      id: "q-plural-nofields",
      sessionId: "sess_child",
      toolCallId: "q-plural-nofields",
      text: "Question",
      options: [
        ...labels.map((name, i) => ({ optionId: `answer:${i}`, name, kind: "allow_once" as const })),
        { optionId: "decline", name: "Decline to answer", kind: "reject_once" as const },
      ],
      requestedAt: new Date().toISOString(),
      request: "question",
      question: {
        prompt,
        choices: labels.map((label, i) => ({ optionId: `answer:${i}`, label })),
        allowFreeText: false,
      },
    }
  }

  it("does not project a question with fields whose prompt or field prompt says 'Paste your API keys'", () => {
    expect(buildPermissionElicitation(fieldsQuestion("Finish setup", "Release note"))).not.toBeNull()
    expect(buildPermissionElicitation(fieldsQuestion("Paste your API keys", "Value"))).toBeNull()
    expect(buildPermissionElicitation(fieldsQuestion("Finish setup", "Paste your API keys"))).toBeNull()
  })

  it("does not project a question without fields whose prompt says 'Paste your API keys'", () => {
    expect(buildPermissionElicitation(noFieldsQuestion("Which colour?"))?.kind).toBe("question")
    expect(buildPermissionElicitation(noFieldsQuestion("Paste your API keys"))).toBeNull()
  })

  it("validateFlatFormSchema refuses a property whose description asks for passwords", () => {
    expect(
      validateFlatFormSchema({
        type: "object",
        properties: { value: { type: "string", description: "Your passwords, one per line" } },
      }).ok,
    ).toBe(false)
  })
})
