import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/apps v0.1.0
 * Ready-made agentproto apps (teams of agents + workflows) built on app.
 */`,
  entry: {
    index: "src/index.ts",
    "code-team": "src/code-team/index.ts",
    "content-team": "src/content-team/index.ts",
    "mail-triage": "src/mail-triage/index.ts",
    "media-viewer": "src/media-viewer/index.ts",
    "ops-panel": "src/ops-panel/index.ts",
    "config": "src/config/index.ts",
    "session-viewer": "src/session-viewer/index.ts",
    "sessions-panel": "src/sessions-panel/index.ts",
    "agents-overview": "src/agents-overview/index.ts",
    "bureau-sessions": "src/bureau-sessions/index.ts",
    "session-story": "src/session-story/index.ts",
    "live-session": "src/live-session/index.ts",
    "session-chat": "src/session-chat/index.ts",
    "work-board": "src/work-board/index.ts",
    "review-panel": "src/review-panel/index.ts",
    "store": "src/store/index.ts",
    // HTML-only entries — no `@agentproto/app` (and therefore
    // `@mastra/core`) reachable from these, unlike the entries above. A
    // consumer that only needs the panel HTML (packages/vscode's
    // storyPanel.ts) imports one of these subpaths instead, so its own
    // bundler never has a reason to trace into app/mastra at all.
    "sessions-panel/panel": "src/sessions-panel/panel.ts",
    "agents-overview/panel": "src/agents-overview/panel.ts",
    "bureau-sessions/panel": "src/bureau-sessions/panel.ts",
    "session-story/panel": "src/session-story/panel.ts",
    "live-session/panel": "src/live-session/panel.ts",
    "session-chat/panel": "src/session-chat/panel.ts",
    "renamed-apps": "src/renamed-apps.ts",
    "work-board/panel": "src/work-board/panel.ts",
    "review-panel/panel": "src/review-panel/panel.ts",
    "store/panel": "src/store/panel.ts",
    "bin/sync": "src/bin/sync.ts",
  },
  format: ["esm"],
  splitting: false,
  // dts emitted by `tsc -p tsconfig.build.json` instead — @mastra/core's own
  // .d.ts (pulled transitively via app) has generic-variance issues that
  // break rollup-plugin-dts even when external (same trick app/mastra use).
  dts: false,
  external: [
    "@agentproto/app",
    "@agentproto/agent",
    "@agentproto/workflow",
    "@agentproto/bridge",
    "@mastra/core",
    "@mastra/core/agent",
    "zod",
  ],
  noExternal: [],
})
