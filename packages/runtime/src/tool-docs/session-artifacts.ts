import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (the four tools), `session-artifacts.ts` (store).
 */
export const sessionArtifactsToolDoc = defineToolFamilyDoc({
  family: "session-artifacts",
  title: "Session artifacts: durable files attached to a session",
  summary:
    "Attach documents, images, sites and other files to a session so they show as cards, survive restarts, are versioned, and can be pinned into the session outcome.",
  whenToUse: [
    "You produced a file the operator should keep and see as an inline card, not just mention in text.",
    "Publish a new version of a document you already attached.",
    "Read back one artifact, or list what a session produced.",
  ],
  workflow: [
    "`session_artifact_add` with `sourcePath` (or `bytes`) and a stable `key`; re-add the same `key` for a new version.",
    "`session_artifact_list` returns every key with its version history.",
    "`session_artifact_get` reads one version; `session_artifact_pin` promotes the key into the session outcome.",
  ],
  cliCommands: [],
  seeAlso: ["session-observe", "ap-read-output"],
  tools: {
    session_artifact_add: {
      effect: "write",
      examples: [
        {
          label: "Attach an existing file",
          args: { sourcePath: "/path/to/report.pdf", key: "report", label: "Weekly report" },
          outcome: "A card appears in the conversation and in the session's Artifacts section.",
        },
        {
          label: "Attach generated content",
          args: { bytes: "SGVsbG8gd29ybGQ=", name: "notes.txt", mimeType: "text/plain" },
          outcome: "Stored under a key derived from `name`.",
        },
        {
          label: "Attach a built site directory",
          args: { sourcePath: "/path/to/dist", key: "preview-site", kind: "site" },
          outcome: "The directory is copied in as a `site` artifact.",
        },
      ],
      returns: "The artifact key and version.",
      pitfalls: [
        "Give `bytes` or `sourcePath`, not both. `sourcePath` must be absolute and inside a directory configured in `sessions.artifactAllowedDirs`.",
        "Re-adding the same `key` with different content makes a new version; identical bytes are a no-op.",
        "Without `key` it is derived from `name`, else the content hash: pass an explicit `key` to keep versioning one artifact.",
      ],
    },
    session_artifact_list: {
      effect: "read",
      examples: [
        {
          label: "What did this session attach",
          args: { sessionId: "sess_abc123" },
          outcome: "Each key with its current label, kind and pin plus the full version history; an empty array when none.",
        },
      ],
      returns: "`key` values for the two tools below.",
    },
    session_artifact_get: {
      effect: "read",
      examples: [
        {
          label: "Read the latest version",
          args: { sessionId: "sess_abc123", key: "report" },
          outcome: "Metadata plus the file content, capped at 512 KiB.",
        },
        {
          label: "An older version, smaller cap",
          args: { sessionId: "sess_abc123", key: "report", version: 1, maxBytes: 65536 },
          outcome: "Version 1 with at most 64 KiB of content.",
        },
      ],
      returns: "Metadata and `content`; `truncated: true` when the cap cut it.",
      pitfalls: ["A `site` artifact returns metadata only; browse it over the session's artifact HTTP route."],
    },
    session_artifact_pin: {
      effect: "write",
      examples: [
        {
          label: "Surface an artifact in the session outcome",
          args: { sessionId: "sess_abc123", key: "report", pinned: true },
          outcome: "The ended block of the outcome lists it as a `file` reference.",
        },
      ],
      returns: "The updated artifact entry.",
      pitfalls: ["Pinning changes only the outcome: an unpinned artifact still appears in `session_artifact_list`."],
    },
  },
})
