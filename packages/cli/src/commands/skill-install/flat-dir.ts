/**
 * flat-dir installer — copies a single skill's directory into a target
 * skills directory, one subdirectory per skill (e.g. hermes's
 * `~/.hermes/skills/<name>/`). Generalized from the original
 * `installToHermes` — the destination base directory now travels through
 * `opts.dir` instead of being hardcoded, so any adapter declaring
 * `metadata.skills = { format: "flat-dir", dir: "..." }` can reuse it.
 */

import { cp, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  freshCopyDir,
  isSafeToRemove,
  isSymlink,
  pathExists,
  promptOverwrite,
  readInstallRecord,
  removeStaleEntries,
  writeInstallRecord,
} from "./shared.js"
import type { SkillInstallHandler, SkillInstallHandlerOpts } from "./types.js"

/** Add `name` to the target's install record, owned by the installing pack. */
async function recordPlaced(dir: string, name: string, opts: SkillInstallHandlerOpts): Promise<void> {
  const prev = await readInstallRecord(dir)
  const entries = new Set(prev?.entries ?? [])
  entries.add(name)
  const owners = { ...(prev?.owners ?? {}) }
  if (opts.packId) owners[name] = opts.packId
  else delete owners[name]
  await writeInstallRecord(dir, {
    version: 1,
    pack: opts.packId ?? prev?.pack ?? null,
    packVersion: opts.packVersion ?? prev?.packVersion ?? null,
    installedAt: new Date().toISOString(),
    entries: [...entries].sort(),
    owners,
  })
}

/**
 * After a whole-pack install: remove the skills THIS pack placed earlier that
 * are no longer in it. Candidates are record entries owned by `packId`, so a
 * skill added by hand, or installed from another pack, is never touched.
 * Returns the skill names removed (or that would be, on a dry run).
 */
export async function pruneFlatDir(
  dir: string,
  packSkillNames: readonly string[],
  opts: { dryRun: boolean; packId: string | null },
): Promise<string[]> {
  const prev = await readInstallRecord(dir)
  if (!prev || !opts.packId) return []
  const keep = new Set(packSkillNames)
  const candidates = prev.entries.filter((e) => prev.owners?.[e] === opts.packId && !keep.has(e))
  if (opts.dryRun) {
    const out: string[] = []
    for (const e of candidates) if (await isSafeToRemove(dir, e)) out.push(e)
    return out
  }
  const removed = await removeStaleEntries(dir, candidates, keep)
  const drop = new Set(candidates)
  const owners = { ...(prev.owners ?? {}) }
  for (const e of drop) delete owners[e]
  // A candidate left alone (a symlink, already gone) is no longer tracked.
  await writeInstallRecord(dir, {
    ...prev,
    entries: prev.entries.filter((e) => !drop.has(e)),
    owners,
  })
  return removed
}

export const installFlatDir: SkillInstallHandler = async (skill, opts, target) => {
  if (!opts.dir) {
    throw new Error(`installFlatDir: missing 'dir' for target '${target}'`)
  }
  const destDir = join(opts.dir, skill.name)

  // A symlinked skill is a deliberate dev link (edit-in-repo). Never clobber
  // it — `fs.cp` can't overwrite a symlink with a directory anyway
  // (ERR_FS_CP_DIR_TO_NON_DIR). Leave it and tell the user how to replace it.
  if (await isSymlink(destDir)) {
    return {
      target,
      status: "skipped",
      label: skill.name,
      detail: `symlinked at ${destDir} — left untouched (remove the link and re-run to replace)`,
    }
  }

  const exists = await pathExists(destDir)
  if (exists) {
    if (opts.dryRun) {
      return {
        target,
        status: "dry-run",
        label: skill.name,
        detail: `[dry-run] would overwrite ${destDir}`,
      }
    }
    const overwrite = opts.force || (await promptOverwrite(target, skill.name))
    if (!overwrite) {
      return {
        target,
        status: "skipped",
        label: skill.name,
        detail: `already exists at ${destDir}`,
      }
    }
    await freshCopyDir(skill.dir, destDir)
    await recordPlaced(opts.dir, skill.name, opts)
    return {
      target,
      status: "overwritten",
      label: skill.name,
      detail: destDir,
    }
  }

  if (opts.dryRun) {
    return {
      target,
      status: "dry-run",
      label: skill.name,
      detail: `[dry-run] would create ${destDir}`,
    }
  }

  await mkdir(dirname(destDir), { recursive: true })
  await cp(skill.dir, destDir, { recursive: true })
  await recordPlaced(opts.dir, skill.name, opts)
  return {
    target,
    status: "created",
    label: skill.name,
    detail: destDir,
  }
}
