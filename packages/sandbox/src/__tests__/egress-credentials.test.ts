import { expect, test } from "vitest"
import {
  requireSandboxEgressCredentials,
  SandboxEgressCredentialUnsupportedError,
} from "../egress-credentials.js"

test("refuses providers without an egress credential capability", () => {
  expect(() => requireSandboxEgressCredentials({})).toThrow(
    SandboxEgressCredentialUnsupportedError,
  )
  expect(() => requireSandboxEgressCredentials({})).toThrow(
    expect.objectContaining({ code: "sandbox_egress_credential_unsupported" }),
  )
})
