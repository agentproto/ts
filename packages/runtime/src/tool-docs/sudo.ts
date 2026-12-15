import { defineToolFamilyDoc } from "./types.js"

export const sudoToolDoc = defineToolFamilyDoc({
  family: "sudo",
  title: "Machine package requests",
  summary: "Register and inspect exact WinGet operations under the daemon's sudo policy.",
  whenToUse: [
    "Request installation of a specific machine-wide package version.",
    "Read the status of an existing package request.",
  ],
  workflow: [
    "Call `sudo_request` with the exact operation, package ID, source, version and target.",
    "Keep the returned request ID and use the same target when calling `sudo_status`.",
  ],
  cliCommands: [
    { verb: "sudo", command: "agentproto sudo request --target local winget install --id Git.Git --version 2.51.0", note: "Register a local request." },
    { verb: "sudo", command: "agentproto sudo status <request-id> --target local", note: "Inspect the request on its original target." },
  ],
  seeAlso: ["approvals", "devices"],
  tools: {
    sudo_request: {
      effect: "write",
      examples: [{
        label: "Request a pinned WinGet install",
        args: { target: "pc", operation: "install", id: "Git.Git", source: "winget", version: "2.51.0" },
        outcome: "The configured peer checks its policy and returns a request ID.",
      }],
      returns: "Request ID, resolved machine, exact package operation and registration status.",
      humanGate: {
        when: "always for an authority-backed request",
        action: "The configured operator approves the exact package and machine on the authority’s Telegram card.",
      },
      pitfalls: [
        "An authority-backed request waits for the operator’s Telegram decision. A remote request fails if the paired target cannot handle it.",
        "Available only in the sudo profile for an authenticated agent listed in sudo.agents.",
        "A peer request is accepted only when the receiving host lists the controller's pairing fingerprint in sudo.incomingPeers (otherwise peer_not_authorized).",
      ],
    },
    sudo_status: {
      effect: "read",
      examples: [{
        label: "Read a request on the paired machine",
        args: { target: "pc", id: "95415db1-82cd-4547-9560-00e945c74f99" },
        outcome: "The target returns the registration status for that ID.",
      }],
      returns: "The request receipt with its decision status. On an authority-backed request the first poll after approval consumes the approval and returns the signed `ticket`; keep it, a later poll reports it expired. On a Windows target the ticket is queued for the broker instead.",
      pitfalls: [
        "Polling an approved authority request is one-shot: the first poll mints and consumes the ticket.",
        "On a Windows target, a status call queues the verified approval ticket for the broker.",
      ],
    },
  },
})
