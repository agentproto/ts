import { describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readVoicePreferences, voicePreferencesPath, writeVoicePreferences } from "../preferences.js"

describe("voice preferences", () => {
  it("reads empty when missing and round-trips", async () => {
    const home = await mkdtemp(join(tmpdir(), "voice-prefs-"))
    try {
      expect(await readVoicePreferences(home)).toEqual({})
      const path = await writeVoicePreferences({ language: "fr", defaults: { dictation: "openai" } }, home)
      expect(path).toBe(voicePreferencesPath(home))
      expect(await readVoicePreferences(home)).toEqual({ language: "fr", defaults: { dictation: "openai" } })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("returns empty object for corrupted JSON", async () => {
    const home = await mkdtemp(join(tmpdir(), "voice-prefs-"))
    try {
      const { mkdir, writeFile } = await import("node:fs/promises")
      await mkdir(home, { recursive: true })
      await writeFile(join(home, "voice-preferences.json"), "{not json", "utf8")
      expect(await readVoicePreferences(home)).toEqual({})
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
