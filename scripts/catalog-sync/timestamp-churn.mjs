/**
 * Restore the generated files whose only change is a freshness stamp.
 *
 * Every generated file carries "synced <ISO timestamp>", and the zero-retention
 * list carries its own "Read on <date>" plus `ZDR_FETCHED_AT`. A run with no
 * upstream change still rewrites those lines, which used to leave ~7 modified
 * `*.generated.ts` files and open a sync PR for nothing. A date-only ZDR bump
 * slipped through the original pattern and did exactly that, twice a week.
 *
 * So the ignored lines live here, in one list, with a test that fails when a new
 * stamp format is not covered: `git diff -I<pattern>` drops a hunk whose only
 * changed lines match.
 *
 * CLI (what the workflow calls): prints, one per line, the generated files whose
 * whole diff is a stamp, so the caller can `git checkout --` them.
 *
 * Plain JS so the workflow runs it with bare `node`, and so a test can import it
 * without a build.
 */

import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

/**
 * Lines that carry nothing but a date. One alternation, because `git diff -I`
 * takes a single pattern per call:
 *
 *   synced 2027-01-02T03:04:05.678Z   header of every generated file
 *   Read on 2027-01-02.               zero-retention list prose
 *   ZDR_FETCHED_AT = "2027-01-02"     zero-retention list constant
 */
export const STAMP_ONLY_PATTERN =
  'synced [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z' +
  '|Read on [0-9]{4}-[0-9]{2}-[0-9]{2}' +
  '|ZDR_FETCHED_AT = "[0-9]{4}-[0-9]{2}-[0-9]{2}"'

/** Generated files with any change at all, repo-relative. */
export function changedGeneratedFiles(cwd = process.cwd()) {
  const out = execFileSync("git", ["diff", "--name-only", "--", "*.generated.ts"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  })
  return out.split("\n").filter(line => line.trim() !== "")
}

/**
 * True when `file`'s entire diff is stamp lines. The read-only diff runs with
 * `GIT_OPTIONAL_LOCKS=0`: `git diff` otherwise refreshes the index and holds
 * `.git/index.lock`, which the caller's `git checkout` needs — on the runner
 * that raced and failed the job.
 */
export function isStampOnlyChange(file, cwd = process.cwd()) {
  try {
    execFileSync("git", ["diff", `-I${STAMP_ONLY_PATTERN}`, "--quiet", "--", file], {
      cwd,
      stdio: "ignore",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    })
    return true
  } catch {
    return false
  }
}

/** Generated files to restore because nothing but a stamp changed in them. */
export function stampOnlyFiles(cwd = process.cwd()) {
  return changedGeneratedFiles(cwd).filter(file => isStampOnlyChange(file, cwd))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const file of stampOnlyFiles()) process.stdout.write(`${file}\n`)
}
