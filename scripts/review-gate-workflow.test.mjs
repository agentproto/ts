// Structure of the agentic review in ci.yml: the reviewer job (pr-review)
// never polls the build; the "Agentic review" job (review-gate) waits for it
// through `needs` and owns every side effect that must wait for a green build.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const wf = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')

/** The text of one top-level job, from `  <id>:` to the next job. */
function job(id) {
  const lines = wf.split('\n')
  const start = lines.indexOf(`  ${id}:`)
  assert.ok(start >= 0, `job ${id} not found`)
  let end = start + 1
  while (end < lines.length && !/^  [a-z][\w-]*:$/.test(lines[end])) end++
  // Drop the comment block that introduces the next job.
  while (end > start && /^  #/.test(lines[end - 1])) end--
  return lines.slice(start, end).join('\n')
}

test('the reviewer job no longer polls the build, and is not the required check', () => {
  const reviewer = job('pr-review')
  assert.match(reviewer, /\n    name: Agentic review \(reviewer\)\n/)
  assert.doesNotMatch(reviewer, /Wait for Build \+ test|actions\/runs\/\$RUN_ID\/jobs/)
  assert.doesNotMatch(reviewer, /\n    needs:/)
})

test('"Agentic review" waits for the build through needs, and never skips after a failed reviewer', () => {
  const gate = job('review-gate')
  assert.match(gate, /\n    name: Agentic review\n/)
  assert.match(gate, /\n    needs: \[pr-review, build-and-test, build, typecheck, test, storage-postgres\]\n/)
  // A skipped required check counts as passing: the gate must run (and fail)
  // when the reviewer job failed, not skip.
  assert.match(gate, /!cancelled\(\) &&/)
  assert.match(gate, /needs\.pr-review\.result != 'skipped'/)
  assert.doesNotMatch(gate, /needs\.pr-review\.result == 'success'\n/)
  const firstStep = gate.split('\n      - ')[1]
  assert.match(firstStep, /if: needs\.pr-review\.result != 'success'/)
  assert.match(firstStep, /exit 1/)
  // The build verdict comes from needs, skipped counting as success.
  assert.match(gate, /BUILD_RESULT: \$\{\{ needs\.build-and-test\.result \}\}/)
  assert.match(gate, /success\|skipped\) build_ok=true/)
  // The side effects and the status live here.
  for (const step of ['Commit changeset (if written by reviewer)', 'Verify review was posted', 'Post explicit statuses on PR HEAD', 'Gate — fail run if blocking changes requested']) {
    assert.ok(gate.includes(`- name: ${step}\n`), step)
  }
  assert.match(gate, /post_status "Agentic review"/)
})

test('every reviewer output the gate reads is declared, and the gate reads no reviewer step directly', () => {
  const reviewer = job('pr-review')
  const gate = job('review-gate')
  const declared = new Set([...reviewer.matchAll(/^      ([\w-]+): \$\{\{ steps\.[\w-]+\.outputs\.[\w-]+ \}\}$/gm)].map((m) => m[1]))
  const used = new Set([...wf.matchAll(/needs\.pr-review\.outputs\.([\w-]+)/g)].map((m) => m[1]))
  for (const name of used) assert.ok(declared.has(name), `needs.pr-review.outputs.${name} is not declared by pr-review`)
  // Each declared output points at a step that exists in the reviewer job.
  const reviewerIds = new Set([...reviewer.matchAll(/^\s+id: ([\w-]+)$/gm)].map((m) => m[1]))
  for (const m of reviewer.matchAll(/^      [\w-]+: \$\{\{ steps\.([\w-]+)\.outputs\.[\w-]+ \}\}$/gm)) {
    assert.ok(reviewerIds.has(m[1]), `pr-review output reads unknown step ${m[1]}`)
  }
  const gateIds = new Set([...gate.matchAll(/^\s+id: ([\w-]+)$/gm)].map((m) => m[1]))
  for (const m of gate.matchAll(/steps\.([\w-]+)\.outputs/g)) {
    assert.ok(gateIds.has(m[1]), `review-gate reads steps.${m[1]}, which is not one of its own steps`)
  }
})

test('auto-merge and auto-fix follow the gate, not the reviewer', () => {
  assert.match(job('auto-merge'), /\n    needs: \[build-and-test, review-gate\]\n/)
  assert.match(job('pr-fix'), /\n    needs: \[review-gate\]\n/)
  assert.doesNotMatch(wf, /needs\.pr-review\.outputs\.final_head/)
})

test('the catalog sync PR skips the reviewer, and only when the bot opened it from this repo', () => {
  const reviewer = job('pr-review')
  const start = reviewer.indexOf('\n    if: |\n')
  const condition = reviewer.slice(start, reviewer.indexOf('\n    concurrency:', start)).replace(/^\s*#.*$/gm, '')
  // Author and repository are part of the exemption: a branch name alone is
  // something any fork can choose.
  assert.match(
    condition,
    /!\(\s*github\.head_ref == 'catalog-sync\/auto' &&\s*github\.event\.pull_request\.head\.repo\.full_name == github\.repository &&\s*github\.event\.pull_request\.user\.login == 'ponytail-coder\[bot\]'\s*\)/,
  )
  // The build and test jobs carry no such exemption.
  for (const id of ['build', 'typecheck', 'test', 'build-and-test', 'pr-checks']) {
    assert.doesNotMatch(job(id), /catalog-sync\/auto/, id)
  }
})
