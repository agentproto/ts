/**
 * Target identifiers: the shared grammar, prefix matching, the older-kind
 * mapping, and the mode principal derived from an approval origin.
 */

import { describe, expect, it } from "vitest"

import {
  actionTarget,
  appTarget,
  harnessTarget,
  importedTarget,
  isTargetId,
  nativeTarget,
  parseTargetId,
  policyTarget,
  targetMatches,
  targetOfKind,
  workflowTarget,
} from "../permissions/target-id.js"
import { principalOfOrigin } from "../approvals/origin.js"

describe("parseTargetId", () => {
  it("parses every space, keeping the canonical id and the scoped split", () => {
    expect(parseTargetId("agentproto/file_write")).toEqual({ target: "agentproto/file_write", space: "native", id: "agentproto/file_write", scope: "agentproto", name: "file_write" })
    expect(parseTargetId("app:crm/send_mail")).toEqual({ target: "app:crm/send_mail", space: "app", id: "crm/send_mail", scope: "crm", name: "send_mail" })
    expect(parseTargetId("action:mail:send")).toEqual({ target: "action:mail:send", space: "action", id: "mail:send" })
    expect(parseTargetId("policy:books-publish")).toEqual({ target: "policy:books-publish", space: "policy", id: "books-publish" })
    expect(parseTargetId("mail/send")).toEqual({ target: "mail/send", space: "imported", id: "mail/send", scope: "mail", name: "send" })
    expect(parseTargetId("harness:claude-code/Bash")).toEqual({ target: "harness:claude-code/Bash", space: "harness", id: "claude-code/Bash", scope: "claude-code", name: "Bash" })
    expect(parseTargetId("workflow:review/publish")).toEqual({ target: "workflow:review/publish", space: "workflow", id: "review/publish", scope: "review", name: "publish" })
  })

  it("splits an app-scoped id at the last slash, so a scoped app name keeps its own slash", () => {
    expect(parseTargetId("app:@scope/name/tool")).toMatchObject({ space: "app", scope: "@scope/name", name: "tool" })
  })

  it("refuses a malformed id", () => {
    for (const bad of ["", " ", "app:", "app:/tool", "app:crm/", "agentproto/", "/send", "mail/", "native:entry", "books:create", "app:crm/tool x", "app:crm"]) {
      expect(parseTargetId(bad)).toBeUndefined()
      expect(isTargetId(bad)).toBe(false)
    }
  })
})

describe("targetMatches", () => {
  it("matches an exact id and a trailing-star prefix", () => {
    expect(targetMatches("app:crm/send_mail", "app:crm/send_mail")).toBe(true)
    expect(targetMatches("app:crm/*", "app:crm/send_mail")).toBe(true)
    expect(targetMatches("mail/*", "mail/send")).toBe(true)
    expect(targetMatches("agentproto/*", "agentproto/file_write")).toBe(true)
  })

  it("does not match another space, another scope, or a non-prefix", () => {
    expect(targetMatches("app:crm/*", "app:other/send_mail")).toBe(false)
    expect(targetMatches("app:crm/send_mail", "app:crm/send_mail2")).toBe(false)
    expect(targetMatches("app:crm/send_mail", "app:crm/read")).toBe(false)
  })
})

describe("target constructors", () => {
  it("build the canonical id for each space", () => {
    expect(nativeTarget("file_write")).toBe("agentproto/file_write")
    expect(appTarget("crm", "send_mail")).toBe("app:crm/send_mail")
    expect(actionTarget("mail:send")).toBe("action:mail:send")
    expect(policyTarget("books-publish")).toBe("policy:books-publish")
    expect(importedTarget("mail", "send")).toBe("mail/send")
    expect(harnessTarget("claude-code", "Bash")).toBe("harness:claude-code/Bash")
    expect(workflowTarget("review", "publish")).toBe("workflow:review/publish")
  })

  it("each constructor emits an id the parser accepts", () => {
    for (const id of [nativeTarget("x"), appTarget("crm", "t"), actionTarget("a:b"), importedTarget("mail", "t"), harnessTarget("h", "t"), workflowTarget("w", "s")]) {
      expect(isTargetId(id)).toBe(true)
    }
  })
})

describe("targetOfKind", () => {
  it("maps the older app-tool, imported-tool and harness-tool kinds", () => {
    expect(targetOfKind("app-tool:crm/send_mail")).toBe("app:crm/send_mail")
    expect(targetOfKind("imported-tool:mail/send")).toBe("mail/send")
    expect(targetOfKind("harness-tool:claude-code/Bash")).toBe("harness:claude-code/Bash")
  })

  it("returns undefined for a kind that is not a tool target", () => {
    for (const kind of ["send", "spend", "bureau.recipe-write", "device_pairing", "created_tool_call", "followup.test-card", "message_send"]) {
      expect(targetOfKind(kind)).toBeUndefined()
    }
  })

  it("returns undefined for a target kind with no id after the prefix", () => {
    expect(targetOfKind("app-tool:")).toBeUndefined()
    expect(targetOfKind("imported-tool:")).toBeUndefined()
    expect(targetOfKind("harness-tool:")).toBeUndefined()
  })
})

describe("principalOfOrigin", () => {
  it("is the root of the lineage when the origin carries one", () => {
    expect(principalOfOrigin({ rootSessionId: "sess_root" })).toBe("sess_root")
    expect(principalOfOrigin({ rootSessionId: "sess_root" }, "sess_caller")).toBe("sess_root")
  })

  it("defaults to the daemon owner, or the given fallback", () => {
    expect(principalOfOrigin(undefined)).toBe("owner")
    expect(principalOfOrigin({})).toBe("owner")
    expect(principalOfOrigin(undefined, "sess_caller")).toBe("sess_caller")
    expect(principalOfOrigin({}, "sess_caller")).toBe("sess_caller")
  })
})
