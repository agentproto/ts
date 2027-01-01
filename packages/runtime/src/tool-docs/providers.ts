import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `voice-billing-adapters.ts` (voice, billing), `sandbox-adapters.ts`,
 * `tunnels/adapters.ts`, `eval-reporter-tools.ts`, `preset-tools.ts`
 * (provider presets), `@agentproto/provider-kit` `family.ts` and
 * `mcp-tools.ts` (list and setup factories). `list_sentinel_adapters` and
 * `setup_sentinel_provider` are documented with the sentinel family.
 */
export const providersToolDoc = defineToolFamilyDoc({
  family: "providers",
  title: "Provider families: voice, billing, sandbox, tunnel, eval reporters, gateway presets",
  summary:
    "List the known providers of each family with their readiness, and return configuration guidance without ever returning a secret.",
  whenToUse: [
    "See which voice, billing, sandbox, tunnel or eval-reporter providers exist and which are ready to use.",
    "Get the owner-side command or environment variable that makes a provider ready.",
    "Find the API key variable that makes an LLM gateway preset ready.",
  ],
  workflow: [
    "Call the family's `list_*` tool and read each entry's `slug` and `status` (`supported`, `available` or `ready`).",
    "For a provider that is not ready, call the family's `setup_*` tool with its `slug` for configuration guidance (billing/sandbox/tunnel store env-backed credentials when writable; `setup_voice_provider` is diagnostic-only and never stores secrets — the owner runs `agentproto voice setup <slug>`).",
    "Call `list_*` again after the owner configures it: the entry should become `ready`. A refusal comes back as `ok: false` with a `hint`, not as a tool error.",
  ],
  cliCommands: [
    {
      verb: "provider-preset",
      command: "agentproto provider-preset list --json",
      note: "Same as `list_provider_presets`. Presets have no setup tool: set the listed key variable on the host.",
    },
    {
      verb: "tunnel",
      command: "agentproto tunnel --help",
      note: "Tunnel commands on the CLI (the tunnel tools are documented with their own skill).",
    },
  ],
  seeAlso: ["sentinel", "auth-profile", "ap-tunnels"],
  tools: {
    list_voice_providers: {
      effect: "read",
      examples: [{ label: "All voice providers", args: {}, outcome: "Returns an array of entries with `slug`, `name`, `status`, `version`, the stages each implements (`stt`, `tts`, `realtime`) and the API key variable it reads." }],
      returns: "`slug` and `status` per provider.",
      pitfalls: ["Credentials are never returned. Credentials come from the owner's local voice credential store; host environment variables (`<SLUG>_API_KEY`) are read as a transition fallback."],
    },
    voice_transcribe: {
      effect: "read",
      examples: [
        { label: "Transcribe a dictated clip", args: { audioBase64: "<base64>", mimeType: "audio/webm", language: "fr" }, outcome: "Returns `{ ok: true, provider, text }`, or `{ ok: false, error }` with `isError`." },
        { label: "Transcribe a local file as a tracked job", args: { filePath: "/abs/path/call.wav" }, outcome: "Returns `{ ok: true, jobId, state, progress, provider, ... }`; read it back with `{ jobId }`, or `{ jobId, action: \"cancel\" }` to abort the in-flight request." },
      ],
      returns: "Extract mode: `ok`, the `provider` that ran and the transcribed `text`. File mode: a tracked job (`jobId`, `state`, `progress`, `provider`, `cost`, and `text` once done).",
      pitfalls: [
        "Needs a ready file-STT provider (configured with `agentproto voice setup <slug>` or via a host `<SLUG>_API_KEY` transition fallback); without one it answers an error naming the setup command.",
        "Extract mode caps the clip at about 25 MB; bigger audio goes through file mode (`filePath`), which streams from disk instead of buffering or base64-encoding it.",
        "File mode only reads under the caller's session directory or the workspace, refuses secret files, and never resends a job after a daemon restart (an interrupted job is reported as failed with an unknown result).",
        "Starting the same file again returns the same job while it is queued, running or done; once it failed or was cancelled, a start retries it as a new job.",
      ],
    },
    voice_speak: {
      effect: "write",
      examples: [
        {
          label: "Read a short text aloud",
          args: { text: "The nightly build is green.", language: "en" },
          outcome: "Writes a playable audio file under the daemon's voice output directory and returns `{ ok: true, provider, model, voice, language, characters, durationSeconds, cost, file }`.",
        },
        {
          label: "A named voice, a chosen provider, a chosen file",
          args: { text: "Bonjour, la recette est terminée.", provider: "elevenlabs", voice: "<voice id>", language: "fr", outputPath: "/abs/path/reply.mp3" },
          outcome: "Synthesizes once with that provider and writes to `outputPath`, which must be inside the caller's allowed directories.",
        },
        {
          label: "Speak a markdown report",
          args: { text: "## Résumé\n- **3** échecs → voir le journal", spokenText: true },
          outcome: "Markdown, arrows and emoji are stripped; with a known content language (fr, en) digits, dates and money are spoken as words.",
        },
      ],
      returns:
        "`ok`, the `provider` and `model` that ran, the resolved `voice` and `language`, `characters` sent, `durationSeconds`, `cost` (`amount`, `currency`, `status`), and `file` (`path`, `mimeType`, `bytes`, `sha256`).",
      pitfalls: [
        "One request carries at most 4000 characters: split longer text, there is no automatic continuation.",
        "Needs a ready speech provider (`agentproto voice setup <slug>`); without one it answers an error naming the setup command, and nothing is synthesized or billed.",
        "Without `provider`, the owner's `synthesis` preference wins, else the first ready one of openai, elevenlabs, assemblyai, mistral, local — the on-device voice is last, the no-key fallback.",
        "`cost.status` is `unknown` when the vendor reports no price; `0` appears only for a run that really costs nothing (on-device synthesis).",
        "`outputPath` must be inside the caller's session directory or the workspace: an outside path is refused before any provider call, and a protected path is refused before writing.",
        "`spokenText` rewrites numbers, dates and money only for a known content language (fr, en); with no `language` or another one, it strips the tokens and leaves digits as digits rather than reading them with the rules of a language the text is not in.",
        "No retry: a failed synthesis is reported as such, a second paid call is the caller's decision.",
      ],
    },
    setup_voice_provider: {
      effect: "read",
      examples: [
        {
          label: "Diagnose a provider",
          args: { slug: "openai" },
          outcome: "Returns `{ ok, slug, status, stages, configuredBy, command, envFallback, note }` with the owner-side setup command. No secret is accepted or written.",
        },
      ],
      returns: "`ok`, `slug`, `status`, `stages`, and the owner-side `command` to configure credentials.",
      pitfalls: [
        "Diagnostic only: this tool never accepts or stores secrets. Credential writes are owner-only (`agentproto voice setup <slug>` on the host).",
        "An unknown slug is rejected with the list of valid ones.",
      ],
    },
    list_billing_providers: {
      effect: "read",
      examples: [{ label: "All billing providers", args: {}, outcome: "Returns entries with `slug`, `status`, `version`, the secret, webhook and mode variables each reads, and whether it can refund or sync a catalog." }],
      returns: "`slug` and `status` per provider.",
      pitfalls: ["Credentials are never returned."],
    },
    setup_billing_provider: {
      effect: "write",
      examples: [
        {
          label: "Try to configure a billing rail",
          args: { slug: "stripe", value: "sk-placeholder" },
          outcome: "Returns `{ ok, slug, hint }`; with a read-only store `ok` is false and `hint` names the variables to set (`<RAIL>_SECRET_KEY`, `<RAIL>_WEBHOOK_SECRET`).",
        },
      ],
      returns: "`ok`, `slug` and `hint`; the value is never echoed.",
      pitfalls: ["Same read-only behavior as `setup_voice_provider`: secrets for settlement rails belong in the host environment."],
    },
    list_sandbox_providers: {
      effect: "read",
      examples: [{ label: "All sandbox providers", args: {}, outcome: "Returns entries with `slug`, `status`, `version` and capabilities (`networkEgress`, `mounts`, `lifecyclePause`, `readOnly`, `wake`, `timeoutAction`, `maxSessionMs`)." }],
      returns: "`slug` and `status` per provider.",
      pitfalls: [
        "Credentials are never returned.",
        "Capabilities are declared, not probed. `wake` is the strongest mode the provider supports: e2b wakes on inbound HTTP only when `config.autoResume` is set.",
      ],
    },
    setup_sandbox_provider: {
      effect: "write",
      examples: [
        {
          label: "Store a sandbox provider's key",
          args: { slug: "e2b", value: "placeholder-key" },
          outcome: "Returns `{ ok: true, slug, hint }` and writes the credential 0600 under the daemon's home; the value is never echoed.",
        },
      ],
      returns: "`ok`, `slug` and `hint`; the hint states the provider's declared `wake`, `timeoutAction` and `maxSessionMs`.",
      pitfalls: [
        "The fields it accepts are built when the daemon starts from the configurable providers it can load: with none declared it takes `slug` and `value`, otherwise one string per declared field. Read the live schema.",
        "Re-running setup keeps stored optional fields you do not resend.",
      ],
    },
    list_tunnel_adapters: {
      effect: "read",
      examples: [{ label: "All tunnel providers", args: {}, outcome: "Returns entries with `slug`, `status`, `version` and capabilities (`stableUrl`, `autostart`, `customDomain`, `requiresAuth`, `hasApi`)." }],
      returns: "`slug` and `status` per provider.",
      pitfalls: ["Credentials are never returned."],
    },
    setup_tunnel_provider: {
      effect: "write",
      examples: [
        {
          label: "Store an ngrok authtoken",
          args: {
            slug: "ngrok",
            hostname: "",
            tunnelId: "",
            credentialsFile: "",
            zones: "",
            zoneTokens: "",
            provisionerUrl: "",
            apiKey: "",
            oidcIssuer: "",
            oidcClientId: "",
            oidcScopes: "",
            authToken: "placeholder-authtoken",
            domain: "",
          },
          outcome: "Returns `{ ok: true, slug, hint }`; only the fields the provider declares are stored (0600), none is echoed.",
        },
      ],
      returns: "`ok`, `slug` and `hint`.",
      pitfalls: [
        "The schema lists the fields of every tunnel provider and all keys are present: send an empty string for the ones your provider does not use.",
        "A missing required field of the chosen provider comes back as `ok: false` with `missing required field(s)`.",
        "`zones` and `zoneTokens` (cloudflare-managed) are JSON text inside a string.",
      ],
    },
    list_eval_reporters: {
      effect: "read",
      examples: [{ label: "All eval reporters", args: {}, outcome: "Returns entries such as `langfuse`, `stderr` and `array` with their status; credentials are never returned." }],
      returns: "`slug` and `status` per reporter.",
    },
    setup_eval_reporter: {
      effect: "write",
      examples: [
        {
          label: "Store Langfuse credentials",
          args: {
            slug: "langfuse",
            publicKey: "pk-placeholder",
            secretKey: "sk-placeholder",
            baseUrl: "https://langfuse.example.com",
            environment: "staging",
          },
          outcome: "Returns `{ ok: true, slug, hint }`; the keys are stored 0600 and never echoed.",
        },
      ],
      returns: "`ok`, `slug` and `hint`.",
      pitfalls: ["`environment` is an optional label but the key must be present: send an empty string to leave it unset."],
    },
    list_provider_presets: {
      effect: "read",
      examples: [{ label: "Gateway presets", args: {}, outcome: "Returns entries with `slug`, `name`, `status` and `info` (`baseUrl`, `schemaFlavor`, `keyEnv`, `defaultModel?`)." }],
      returns: "`slug`, `status` and `info.keyEnv`.",
      pitfalls: [
        "A preset is `ready` only when its key variable is set in the daemon's own environment, else `available`.",
        "Presets are static data with no setup tool and no credential store; set the variable on the host.",
        "Do not confuse them with harness presets (`harness_preset_list`) or user presets (`user_preset_list`).",
      ],
    },
  },
})
