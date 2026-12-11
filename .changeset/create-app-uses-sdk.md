---
"create-agentproto-app": minor
---

The `react-ts` template now depends on `@agentproto/sdk` and imports the app bridge client from `@agentproto/sdk/client` and the React hooks from `@agentproto/sdk/client/react`, instead of `@agentproto/app-client`. The scaffolded `ui/package.json` pins the SDK version this scaffolder was built against. `create-agentproto-app` itself no longer depends on `@agentproto/app-client`.
