# `agentproto models`

```text
agentproto models [adapter] [--json]
```

Lists every model declared by installed agent adapters, annotating each
with its provider and whether a provider API key was found (✓ key found,
✗ no key). Prices — when known — come from
`@agentproto/model-catalog` ($ per 1M input/output tokens).

A ✓ only means a key for the model's provider is set in your shell
environment (e.g. `ANTHROPIC_API_KEY`) or stored in
`~/.agentproto/providers.json` (for `copilot-cli`, which handles its own
login, ✓ means the adapter is ready). It is not a launch check: a subscription
login is not counted, and some adapters never read a key from the shell
(claude-code needs the credential setup described in
[Getting started](../getting-started.md#4-give-claude-code-a-credential)).

If no installed adapter declares a model list, the command prints
`no adapters installed — try: agentproto install claude-code`.

The point: `--model anthropic/claude-opus-4-8` fails at runtime with
"no ANTHROPIC_API_KEY" if you haven't set a key. This surfaces the issue up
front so you pick a model your environment is ready for.

## Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | `false` | Emit structured JSON instead of a table. |
| `--providers` | `false` | Under each model, list the hosting providers its route publishes, with that host's price and the date the panel was last observed to change. |
| `--help`, `-h` | — | Print usage. |

## Output

Without `--json`, prints one adapter block per installed adapter with
its status, then one model per line:

```text
mastra-agent  (installed)
  ✓ openrouter/z-ai/glm-5.2                 openrouter $0/$0 per 1M
  ✓ openrouter/deepseek/deepseek-v4-pro     openrouter $0/$0 per 1M
  ✗ openai/gpt-5                            openai     $?/$? per 1M

✗ = no provider key. Set one:
    agentproto auth provider set openai <api-key>
```

With `--json`, emits (plus `contextWindow` / `maxOutput` per model, when
the live-synced CONTEXT_WINDOWS table knows them):

```json
{
  "adapters": [
    {
      "adapter": "mastra-agent",
      "status": "installed",
      "models": [
        {
          "id": "openrouter/z-ai/glm-5.2",
          "provider": "openrouter",
          "runnable": true,
          "inputPer1M": null,
          "outputPer1M": null,
          "contextWindow": 1000000,
          "maxOutput": 128000
        },
        {
          "id": "openrouter/deepseek/deepseek-v4-pro",
          "provider": "openrouter",
          "runnable": true,
          "inputPer1M": null,
          "outputPer1M": null
        },
        {
          "id": "openai/gpt-5",
          "provider": "openai",
          "runnable": false,
          "inputPer1M": null,
          "outputPer1M": null
        }
      ]
    }
  ]
}
```

## Hosting providers per model (`--providers`)

A model can be served by many hosting providers at different prices — the same
OpenRouter route is often offered by a dozen of them, several times apart. The
catalog already carries those rows (`LLMPricing.endpoints`: provider name,
routing tag, input/output price, cache multipliers, quantization, availability);
`--providers` prints them under each model:

```text
  ✓ openrouter/z-ai/glm-5.2                 openrouter $0/$0 per 1M
      4 hosting providers, as of 2027-01-01:
        deepinfra/fp4                $0.30/$1.20 per 1M  fp8
        fireworks                    $0.35/$1.40 per 1M  fp8
        together/fp8                 $1.50/$6.00 per 1M  fp8  (unavailable)
```

The date is the last time those rows were observed to CHANGE, not the date of
the last sync run: a panel that has not moved keeps its committed date, so an
old date is a real warning about age. `unknown date` means the source publishes
no date for that route. In `--json`, the same data rides on each model as
`providers[]` (`provider`, `tag`?, `inPer1M`, `outPer1M`, `quantization`?,
`available`) plus `providersAsOf`.

`tag` is the **host key**: OpenRouter's routing tag (`deepinfra/fp4`) or, on
Hugging Face, the pin slug (`cerebras`) — the same string the router accepts
after a colon and the one a per-host data-policy entry matches on. `provider`
is its display name, and the fallback when a source publishes no tag. It is provider-agnostic: whichever source
fills `endpoints[]` for a route shows up here, and a route with none prints
`no per-hosting-provider prices in the catalog for this route`.

## Provider key sources

A model is marked runnable (✓) when its provider has a key available from
either:

1. The current process environment — `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
   `OPENROUTER_API_KEY`, etc.
2. The stored provider key file (`agentproto auth provider set …`).

## `catalog_models` (MCP) — the route/vendor/profile-aware catalog

`agentproto models` lists what each **adapter** declares. For the broader view —
every model this host can reach, widened beyond any one adapter's list via
OpenRouter / Requesty / HuggingFace routing — the daemon exposes the read-only
`catalog_models` MCP tool (backed by `GET /catalog/models`):

- entries are keyed by **vendor** / **product** and carry one entry per **route**
  (endpoint rail: `anthropic`, `openrouter`, `requesty`, …);
- each route has a **profile-aware `runnable` flag** — true only when an auth
  profile eligible for that `(adapter × route)` is actually configured on the
  host, so it answers "what is spawnable *right now*", not just "what key env var
  exists";
- filter with `adapter`, `vendor`, `route`, and `runnableOnly`.

Use it before `agent_start` to pick a `(model, route)` pair the host can run, and
alongside the [`access` config axis](./sessions.md#config-axes-mcphttp) (named
auth profiles) that decides which profile pays.

## Examples

```bash
# All adapters, all models
agentproto models

# One adapter in detail
agentproto models mastra-agent

# Machine-readable
agentproto models --json | jq '.adapters[].models[] | select(.runnable) | .id'
```

## See also

- [`auth.md`](./auth.md) — set provider keys with `agentproto auth provider set`
- [`run.md`](./run.md) — pass `--model` to a one-shot turn
- [`chat.md`](./chat.md) — pass `--model` to an interactive session
- [`concepts/harnesses.md`](../concepts/harnesses.md) — how harnesses declare models