/**
 * claude-plugin installer — Claude Code skills are installed as a plugin
 * (the whole pack bundle), not individual skill drops. We copy the plugin
 * pack to `opts.outDir` and create a .zip archive, then print install
 * guidance. Generalized from the original `installToClaudeCode` — the
 * pack dir and output dir now travel through `opts.packDir` / `opts.outDir`
 * instead of re-resolving the legacy default pack internally, so any
 * `--pack` and any adapter declaring
 * `metadata.skills = { format: "claude-plugin", unit: "whole-pack", outDir: "..." }`
 * can reuse it.
 *
 * This format installs the WHOLE PACK, once — callers doing skill
 * fan-out across multiple requested slugs must dedupe and call this
 * exactly once per adapter, not once per skill.
 */

import { cp, mkdir, realpath } from "node:fs/promises"
import { relative } from "node:path"
import {
  INSTALL_RECORD_FILE,
  listFilesRelative,
  pathExists,
  promptOverwrite,
  readInstallRecord,
  removeStaleEntries,
  writeInstallRecord,
} from "./shared.js"
import { zipPackDir } from "./zip-pack.js"
import type { SkillInstallHandler } from "./types.js"

export const installClaudePlugin: SkillInstallHandler = async (skill, opts, target) => {
  const packDir = opts.packDir
  const outDir = opts.outDir
  if (!packDir || !outDir) {
    throw new Error(`installClaudePlugin: missing 'packDir'/'outDir' for target '${target}'`)
  }

  const exists = await pathExists(outDir)

  if (opts.dryRun) {
    let detail = `[dry-run] would emit plugin to ${outDir}`
    if (opts.slug !== "agentproto-pack") {
      detail += ` (whole pack; a plugin is the install unit)`
    }
    return {
      target,
      status: "dry-run",
      label: "agentproto plugin",
      detail,
    }
  }

  if (exists) {
    const overwrite =
      opts.force || (await promptOverwrite(target, "agentproto plugin"))
    if (!overwrite) {
      return {
        target,
        status: "skipped",
        label: "agentproto plugin",
        detail: `already exists at ${outDir}`,
      }
    }
  }

  // Copy the whole plugin bundle
  await mkdir(outDir, { recursive: true })
  // Copy from the real path: a node_modules-resolved pack is usually a
  // (pnpm) symlink, and `fs.cp` copies a symlink source as a link — which
  // can't overwrite an existing plugin dir (ENOTDIR on every re-install).
  // A workspace pack also carries its own node_modules/.turbo (symlinks into
  // the monorepo that `zip -r` then follows): never part of a plugin bundle.
  // Matched relative to the pack root, so a pack that itself lives under a
  // global node_modules still copies.
  const source = await realpath(packDir)
  const isExcluded = (rel: string): boolean =>
    /(^|[\\/])(node_modules|\.turbo)([\\/]|$)/.test(rel) || rel === INSTALL_RECORD_FILE
  await cp(source, outDir, {
    recursive: true,
    force: true,
    filter: (src) => !isExcluded(relative(source, src)),
  })

  // Create a .zip of the plugin (best-effort — the plugin dir is the
  // canonical artifact; the archive is a convenience, and `zip` may be
  // absent on minimal/Windows environments).
  const { zipped, zipPath } = await zipPackDir(outDir)
  if (!zipped) {
    process.stderr.write(
      "agentproto install skill: warning — 'zip' failed or is not on PATH; emitted the plugin dir without an archive.\n",
    )
  }

  // Record what we placed (after the zip, so the archive does not carry it),
  // and remove what an earlier install of THIS pack placed that left it. Only
  // recorded files are candidates: anything else in the target (a skill added
  // by hand, a file from another pack) stays.
  const placed = await listFilesRelative(source, isExcluded)
  const previous = await readInstallRecord(outDir)
  const samePack = previous !== null && previous.pack !== null && previous.pack === (opts.packId ?? null)
  if (previous && samePack) await removeStaleEntries(outDir, previous.entries, new Set(placed))
  await writeInstallRecord(outDir, {
    version: 1,
    pack: opts.packId ?? null,
    packVersion: opts.packVersion ?? null,
    installedAt: new Date().toISOString(),
    entries: previous && !samePack ? [...new Set([...previous.entries, ...placed])].sort() : placed,
  })

  // Print guidance
  const suffix =
    opts.slug !== "agentproto-pack"
      ? " (whole pack emitted — a Claude Code plugin is the install unit)"
      : ""

  process.stdout.write(
    `\nPlugin bundle written to: ${outDir}${suffix}\n` +
      (zipped ? `Archive: ${zipPath}\n` : "") +
      `\n` +
      `To install in Claude Code:\n` +
      `  NOTE: Claude Code plugin installation is via the /plugin marketplace.\n` +
      `  Run \`claude\` interactively, then:\n` +
      `    /plugin marketplace add ${outDir}\n` +
      `  Or if a local plugin path is supported:\n` +
      `    /plugin install ${outDir}\n` +
      `\n` +
      `  Consult Claude Code docs for the exact command — plugin CLI flags\n` +
      `  may vary by version.\n`,
  )

  return {
    target,
    status: exists ? "overwritten" : "created",
    label: "agentproto plugin",
    detail: outDir,
  }
}
