# @agentproto/auth

AIP-50 `AUTH.md` reference implementation. An auth-provider doctype: a markdown +
frontmatter (or TS-literal) manifest that declares, for one API server, **how** a
CLI tool or agent authenticates and **where** to call the AIP-19 provision
endpoints. It holds configuration, never credentials — the flow engine reads or
prompts credentials at runtime.

Aligned to the WorkOS [auth.md](https://github.com/workos/auth.md) open standard:
two-hop `.well-known` discovery, the `agent_auth` metadata block, and the
service-auth claim ceremony (`urn:workos:agent-auth:grant-type:claim`).

> **Status: 0.2.0-alpha.** Two flows specified in v1 (`pat`, `service-auth`);
> `id-jag` (agentproto-as-IdP) is reserved.

Spec: <https://agentproto.sh/docs/aip-50> · Standard: <https://github.com/workos/auth.md>

## Install

```bash
pnpm add @agentproto/auth
```

## Two authoring paths, one validated shape

A single Zod schema (`./schema.ts`) backs both paths, so a malformed literal and
a malformed `.md` fail with the same diagnostic.

### TS literal

```ts
import { defineAuthProvider } from "@agentproto/auth"

export const acme = defineAuthProvider({
  id: "acme",
  description: "Acme AI company platform — browser-approve, no key to paste.",
  apiBase: "https://api.example.com",
  auth: {
    flow: "service-auth",
    clientId: "agentproto-cli",
    tokenStore: { keychain: "browser-acme", account: "{server}" },
  },
  install: {
    sealKey: "/acme/api/v1/connectors/seal-key",
    secretBacked: "/acme/api/v1/guilds/{guildId}/connectors/secret-backed",
  },
})
```

### `.md` manifest

A host reads its own vendor-shipped `*.auth.md` and registers it without editing
this package — the manifest parser is the extension seam.

```md
---
id: acme
description: ACME API — paste a personal access token.
apiBase: https://api.acme.example
auth:
  flow: pat
  tokenStore:
    keychain: acme-cli
    account: "{server}"
---

# ACME

Human/LLM-facing prose about how to obtain a token lives in the body.
```

```ts
import { parseAuthProviderManifest, registerAuthProvider } from "@agentproto/auth"

const acme = parseAuthProviderManifest(await readFile("acme.auth.md", "utf8"))
registerAuthProvider(acme)
```

## Running a flow

`runAuthFlow` resolves the provider, attempts discovery, and dispatches to the
engine selected by `provider.auth.flow` — no `if`/`switch` chains at call sites.

```ts
import { getAuthProvider, runAuthFlow } from "@agentproto/auth"

const provider = getAuthProvider("acme")!
const result = await runAuthFlow(provider, { server: "https://api.example.com" })
// → { accessToken: "oat_…", tokenKind: "oat" }
```

### `pat` flow

Read an existing token from the platform Keychain, or prompt for one
interactively. No browser, no ceremony — the legacy-compatible path for servers
that issue personal access keys.

### `service-auth` flow

The auth.md claim ceremony:

1. `POST {identity_endpoint}` with `{ type: "service_auth", client_id }` →
   `claim_token` + `claim.{ user_code, verification_uri, expires_in }`.
2. Open the browser at `verification_uri`; the user approves.
3. Poll `POST {token_endpoint}` with
   `grant_type=urn:workos:agent-auth:grant-type:claim` and `claim_token` until
   `access_token` is returned (`authorization_pending` / `slow_down` /
   `expired_token` / `access_denied` are handled per RFC 8628).
4. On success, store the **`identity_assertion` JWT** in the Keychain — per
   AIP-50, the assertion is the durable credential; the `access_token` is
   ephemeral and is **never persisted**, and the `claim_token` stays in memory
   only.

On a subsequent run the ceremony is skipped when possible: the stored assertion
is exchanged at the token endpoint via
`urn:ietf:params:oauth:grant-type:jwt-bearer` for a fresh `access_token` ("this
IS the refresh path" — no refresh token). Only when the assertion is expired or
rejected (`invalid_grant`) does a new browser ceremony start.

## Discovery

`discoverEndpoints(apiBase)` performs the two-hop chain and **throws
`DiscoveryError`** when a server predates auth.md. Callers catch it and fall back
to the static manifest config — discovery failure must never block a static flow.

```
GET {apiBase}/.well-known/oauth-protected-resource     → authorization_servers[0]
GET {authServerBase}/.well-known/oauth-authorization-server
                                  → token_endpoint + agent_auth.identity_endpoint
```

Every request (discovery, ceremony, refresh) is bounded by a per-request
timeout (`DEFAULT_HTTP_TIMEOUT_MS`, override via `discoverEndpoints(base,
{ timeoutMs })`) and honours a caller `AbortSignal` (`{ signal }` /
`FlowRunOptions.signal`), so a hung server can never stall the CLI. Responses
are Zod-validated at the boundary rather than trusted.

## Token storage

`token-store.ts` is the platform switch and **guards the platform** —
`readKeychainToken` / `writeKeychainToken` throw a clear error where no backend
exists rather than silently returning `undefined` (which would re-prompt every
run). macOS wraps the `security` CLI; Windows (recap D7) seals one
DPAPI-protected file per slot under `~/.agentproto/keychain-dpapi/` via .NET
`ProtectedData` at `CurrentUser` scope through PowerShell — per-user
encryption, zero npm dependencies, and nothing beyond stock Windows
(Get-StoredCredential is NOT required). Linux uses libsecret through
`secret-tool` (the Secret Service over D-Bus) when a keyring is reachable,
and otherwise falls back to a 0600 JSON file under
`~/.agentproto/keychain-file/` (headless servers, containers, CI) with a
one-time notice that the secrets are not OS-encrypted at rest — note that
OAuth bearer tokens therefore land in plaintext (0600) on a headless Linux
host by default; `FileStore` with `AGENTPROTO_STORE_KEY` remains the
encrypted option. `activeSecretBackend()` names the resolved backend for
`agentproto doctor`.
`resolveAccount(account, server)` expands the `{server}` template in a
`tokenStore.account` spec.

## Credential store

Flow engines never touch a concrete backend — they depend on the
`CredentialStore` interface, so the same `pat` / `service-auth` flow runs
against the macOS Keychain in a CLI, an in-memory map in a test, or an
encrypted file on a headless host.

```ts
interface CredentialStore {
  read(ref: StoreRef): Promise<StoredCredential | undefined>
  write(ref: StoreRef, cred: StoredCredential): Promise<void>
  delete?(ref: StoreRef): Promise<void>   // optional — backend permitting
}

interface StoreRef { path: string; account?: string }      // where it lives
interface StoredCredential {                               // what's stored
  value: string
  kind: "pat" | "assertion" | "oat"
  expiresAt?: string
  metadata?: Record<string, unknown>
}
```

`resolveStoreRef(tokenStore, server)` maps a provider's `tokenStore` spec
(expanding the `{server}` template) to a `StoreRef` — so a token **written**
under a ref resolves under the **same** ref on read.

| Backend | Use |
| --- | --- |
| `KeychainStore` | platform key store: macOS `security` CLI, Windows DPAPI file, Linux libsecret / 0600 file fallback — the interactive-CLI default |
| `MemoryStore` | ephemeral, for tests |
| `FileStore` | AES-256-GCM at rest; key from `AGENTPROTO_STORE_KEY`, **no plaintext fallback** — for headless hosts with no Keychain |

A host can implement the interface over its own vault (Acme backs it with an
AAD-bound, per-user secrets service). The flow engine is none the wiser.

## Credential broker — `resolveHeaders`

The broker is the "Agent.pw parity" surface: give it a **path**, get back
ready-to-use HTTP auth headers, with a *fresh* token resolved at call-time. It
turns a stored credential (or a full flow run) into
`{ Authorization: "Bearer …" }` without the caller knowing which.

```ts
import { CredentialBroker } from "@agentproto/auth"

const broker = new CredentialBroker({ store, getProvider: getAuthProvider })

const headers = await broker.resolveHeaders({
  path: "acme",              // "<providerId>" or "<providerId>/<account>"
  server: "https://api.example.com", // optional; defaults to provider.apiBase
  signal,                      // optional AbortSignal
})
// → { Authorization: "Bearer oat_…" }
```

`resolveHeaders`:

1. parses `path` → `providerId` (+ optional `account`) and resolves the
   provider via `getProvider`; **throws** on an unknown provider;
2. reads the store at the resolved ref — if a stored bearer credential is
   still **fresh** (past a 60s skew), returns it directly;
3. otherwise runs the provider's flow (`runAuthFlow`, threading the same
   `store` + `signal`) — for `service-auth`, that's the assertion →
   `jwt-bearer` exchange — and returns the minted token;
4. throws if the flow yields no usable access token.

**Fresh-per-call, no long-lived header cache.** This is the headless/cron
payoff: a scheduled agent re-resolves a valid `Authorization` at connect-time
with no human re-auth, as long as a durable credential (a PAT, or a
`service-auth` assertion) sits in the store.

> **Runnable example:** `src/__tests__/broker.example.test.ts` is a
> zero-mock, copy-pasteable wire-up (provider → store → broker →
> `resolveHeaders`) you can lift verbatim.

### Feeding an MCP transport

`@agentproto/secrets/exposure` declares a **structural** `McpHeaderResolver`
(`resolveHeaders({ path, server?, signal? })`) that `CredentialBroker`
satisfies with no adapter — so a connector can declare an `mcp-header`
exposure and have `resolveMcpHeaderExposure(exposure, broker)` lay brokered
headers onto the transport. `secrets` keeps **zero dependency** on `auth`
through that structural seam. See `@agentproto/secrets`' README.

## Sub-accounts

An *account* (a login or billing identity) can have *sub-accounts* — orgs,
workspaces, projects — each with its own quota. A profile pins one with the
optional `subaccount` field, so every pin is a distinct, truthful wallet:

```jsonc
{ "id": "acme-ws01", "endpoint": "<endpoint>", "method": "api-key",
  "source": "<account-source>", "subaccount": { "kind": "org", "id": "org_01ABC", "name": "Ws01" } }
```

`kind` is `[a-z][a-z0-9-]*`; `id` is opaque; `name` is a display label used in
usage-limit tags. The field is optional and the on-disk store format is
unchanged. CLI: `agentproto auth profile create <id> --subaccount <kind>:<id>`
and `agentproto auth subaccounts list <profile|account> [--create [--prefix]]`.

How a pin is *applied* belongs to a provider, never to this package or the
runtime. A provider implements `SubaccountProvider` and is added with
`registerSubaccountProvider`:

| Member | Purpose |
| --- | --- |
| `id`, `source?`, `endpoints?`, `kinds` | identity, and which accounts it owns (by `source` name, else by endpoint) |
| `list(account)` | discovery: `{ account, subaccounts: [{kind, id, name}] }` |
| `resolve(profile, { credential? })` | spawn time: `{ credential?, credentialEnvOverride?, env?, isolateDataHome? }` |
| `migrateLegacySource?(source)` | read-time migration of a pre-pin provider-encoded `source` into the pin |

A provider throws `SubaccountError` when a pin cannot be listed or resolved; the
runtime fails the spawn loudly rather than falling back to the account's default
scope. Providers ship with their adapter and the host registers them (the CLI
does so for the built-ins).

The registry is process-global and starts EMPTY: a host that uses
`@agentproto/auth` outside the CLI must call `registerSubaccountProvider` for
each provider it needs BEFORE creating, reading or spawning pinned profiles.
Until then, creating a profile with a legacy `opencode-console:<orgId>` source is
rejected, and a spawn on a pinned profile whose provider is not registered fails
with `auth_source_unresolved` (it never runs on the account's default scope). A
pin on a credential-backed profile is accepted at create time even when no
provider owns its endpoint yet; the clear error comes at spawn time.

## API surface

| Export | Purpose |
| --- | --- |
| `defineAuthProvider(def)` | TS-literal authoring → frozen handle |
| `parseAuthProviderManifest(src)` | `.md` authoring → frozen handle |
| `registerAuthProvider` / `getAuthProvider` / `listAuthProviders` / `listAuthProviderIds` | module-level registry (pre-seeded with builtins) |
| `discoverEndpoints` / `DiscoveryError` | two-hop `.well-known` discovery |
| `runAuthFlow` | resolve → discover → dispatch |
| `FLOW_ENGINES` | registered flow engines (`pat`, `service-auth`) |
| `CredentialBroker` / `CredentialBrokerOptions` | path → fresh `resolveHeaders` |
| `eligibleProfiles` | `(adapter × route) → vendor + profile eligibility predicate` |
| `CredentialStore` / `StoreRef` / `StoredCredential` | pluggable-store interface + shapes |
| `KeychainStore` / `MemoryStore` / `FileStore` / `resolveStoreRef` | built-in backends + ref resolver |
| `readKeychainToken` / `writeKeychainToken` / `resolveAccount` | Keychain helpers |
| `BUILTIN_AUTH_PROVIDERS` | shipped builtins (empty: hosts register their own) |
| `registerSubaccountProvider` / `findSubaccountProvider` / `listSubaccountProviders` | sub-account provider registry |
| `SubaccountProvider` / `SubaccountPin` / `SubaccountError` / `parseSubaccountPin` | sub-account contract |

## License

MIT — see [LICENSE](./LICENSE).
