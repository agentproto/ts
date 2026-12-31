import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { ModelCard } from "../card.js"
import type { LocalSynthesisInput, LocalTtsEngine } from "../engine.js"
import { LocalTtsError } from "../errors.js"

export interface CommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  opts?: { signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>

export interface PttsEngineOptions {
  /** Executable name or path. Default: `PTTS_BIN` or `ptts`. */
  command?: string
  /** Arguments placed before the ptts flags, e.g. `["-m", "ptts"]` with `command: "python"`. */
  prefixArgs?: readonly string[]
  /** Quantization passed as `--quant`. Default: `q8`. */
  quant?: string
  /** Directory holding prepared-model markers. Default: `~/.cache/agentproto/voice-local`. */
  stateDir?: string
  /** Child-process seam for tests. Default: spawned `ptts`. */
  runner?: CommandRunner
  /** Environment for child processes. Default: `process.env`. */
  env?: NodeJS.ProcessEnv
}

const defaultRunner: CommandRunner = (command, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", reject)
    child.on("close", code => resolve({ exitCode: code, stdout, stderr }))
  })

function isMissingBinary(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTFOUND"
}

function tail(text: string, max = 300): string {
  const clean = text.trim().replace(/\s+/g, " ")
  return clean.length > max ? clean.slice(clean.length - max) : clean
}

function defaultStateDir(): string {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache")
  return join(cache, "agentproto", "voice-local")
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError"
}

function abortError(): Error {
  const err = new Error("The operation was aborted")
  err.name = "AbortError"
  return err
}

function markerFingerprint(card: ModelCard, quant: string): string {
  const payload = {
    engine: card.engine,
    model: card.id,
    quant,
    languages: [...card.languages],
    voices: card.voices.map(v => ({ label: v.label, id: v.id ?? null })),
  }
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16)
}

function markerName(card: ModelCard, quant: string): string {
  const safeId = card.id.replace(/[^a-zA-Z0-9._-]+/g, "__")
  return `${card.engine}--${safeId}--${markerFingerprint(card, quant)}.ready`
}

/**
 * Engine adapter for `ptts`, the PyPI / Rust Phonon runtime
 * (https://pypi.org/project/ptts/). It shells out to the `ptts` CLI, keeps no
 * weights in this package, and requires an explicit `prepare()` before
 * synthesis so the user downloads a model only after seeing its card.
 */
export function makePttsEngine(options: PttsEngineOptions = {}): LocalTtsEngine {
  const command = options.command ?? process.env.PTTS_BIN ?? "ptts"
  const prefixArgs = options.prefixArgs ?? []
  const quant = options.quant ?? "q8"
  const stateDir = options.stateDir ?? defaultStateDir()
  const runner = options.runner ?? defaultRunner
  const baseEnv = options.env ?? process.env

  const markerPath = (card: ModelCard): string => join(stateDir, markerName(card, quant))

  const assertCard = (card: ModelCard): void => {
    if (card.engine !== "ptts") {
      throw new LocalTtsError(
        "INVALID_CARD",
        `model card "${card.id}" names engine "${card.engine}", not "ptts"`,
      )
    }
  }

  const isPrepared = async (card: ModelCard): Promise<boolean> => {
    try {
      await access(markerPath(card), fsConstants.F_OK)
      return true
    } catch {
      return false
    }
  }

  const run = async (
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<CommandResult> => {
    try {
      return await runner(command, [...prefixArgs, ...args], {
        env,
        ...(signal ? { signal } : {}),
      })
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err
      if (isMissingBinary(err)) {
        throw new LocalTtsError(
          "ENGINE_MISSING",
          `ptts engine missing: install it with "pip install ptts" or put ptts on PATH (looked for "${command}")`,
          { cause: err },
        )
      }
      throw new LocalTtsError("ENGINE_FAILED", `ptts engine could not run: ${(err as Error).message}`, {
        cause: err,
      })
    }
  }

  const synthArgs = (
    card: ModelCard,
    language: string,
    voiceLabel: string,
    inputFile: string,
    outputFile: string,
  ): string[] => [
    "--model",
    `hf://${card.id}`,
    "--lang",
    language,
    "--quant",
    quant,
    "--voice",
    voiceLabel,
    "--file",
    inputFile,
    "-o",
    outputFile,
  ]

  return {
    id: "ptts",

    async checkInstall(): Promise<void> {
      const result = await run(["--version"], baseEnv)
      if (result.exitCode !== 0) {
        const detail = tail(result.stderr || result.stdout)
        throw new LocalTtsError(
          "ENGINE_FAILED",
          `ptts engine check failed (exit ${result.exitCode ?? "signal"})${detail ? `: ${detail}` : ""}`,
        )
      }
    },

    async prepare(card: ModelCard, opts?: { signal?: AbortSignal }): Promise<void> {
      assertCard(card)
      if (opts?.signal?.aborted) throw abortError()
      if (await isPrepared(card)) return

      const language = card.languages[0]!
      const dir = await mkdtemp(join(tmpdir(), "voice-local-ptts-"))
      const inputFile = join(dir, "input.txt")
      const outputFile = join(dir, "speech.wav")
      try {
        await writeFile(inputFile, "Bonjour.", "utf8")
        // Prepare every listed voice so synthesis never has to reach the Hub later.
        for (const voice of card.voices) {
          if (opts?.signal?.aborted) throw abortError()
          const args = synthArgs(card, language, voice.label, inputFile, outputFile)
          const result = await run(args, baseEnv, opts?.signal)
          if (result.exitCode !== 0) {
            const detail = tail(result.stderr || result.stdout)
            const hint = card.gated
              ? ` accept the terms at ${card.sourceUrl} and set HF_TOKEN or run "hf auth login";`
              : ""
            throw new LocalTtsError(
              "ENGINE_FAILED",
              `ptts could not download model "${card.id}" (exit ${result.exitCode ?? "signal"}):${hint}${detail ? ` ${detail}` : ""}`,
            )
          }
        }
        await mkdir(stateDir, { recursive: true })
        await writeFile(
          markerPath(card),
          JSON.stringify(
            {
              engine: "ptts",
              model: card.id,
              quant,
              languages: [...card.languages],
              sourceUrl: card.sourceUrl,
              license: card.license,
              voices: card.voices.map(v => v.label),
              fingerprint: markerFingerprint(card, quant),
              preparedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          "utf8",
        )
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },

    async synthesize(input: LocalSynthesisInput): Promise<Uint8Array> {
      const { card, language, voice } = input
      assertCard(card)
      if (input.signal?.aborted) throw abortError()
      if (!(await isPrepared(card))) {
        throw new LocalTtsError(
          "MODEL_NOT_DOWNLOADED",
          `model "${card.id}" (${card.downloadSizeMb} MB, ${card.license}) is not downloaded; show describeModelCard() to the user and call prepare({ acknowledge: true })`,
        )
      }
      const dir = await mkdtemp(join(tmpdir(), "voice-local-ptts-"))
      const inputFile = join(dir, "input.txt")
      const outputFile = join(dir, "speech.wav")
      try {
        await writeFile(inputFile, input.text, "utf8")
        const args = synthArgs(card, language, voice.label, inputFile, outputFile)
        // Synthesis runs offline from the cache prepared above: no implicit downloads at call time.
        const env: NodeJS.ProcessEnv = { ...baseEnv, HF_HUB_OFFLINE: "1" }
        const result = await run(args, env, input.signal)
        if (result.exitCode !== 0) {
          const detail = tail(result.stderr || result.stdout)
          throw new LocalTtsError(
            "ENGINE_FAILED",
            `ptts synthesis failed (exit ${result.exitCode ?? "signal"})${detail ? `: ${detail}` : ""}`,
          )
        }
        try {
          const bytes = await readFile(outputFile)
          return new Uint8Array(bytes)
        } catch (err) {
          throw new LocalTtsError("ENGINE_FAILED", `ptts wrote no WAV output for "${card.id}"`, {
            cause: err,
          })
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}
