/**
 * Repo resolution for repo maintenance, shared by `agentproto maintain --all`
 * (CLI) and the daemon's `maintain_run` tool: one source of truth for WHICH
 * repos a maintenance pass covers and for the run defaults read from the
 * user config's `maintain` section (`~/.agentproto/config.json`).
 *
 * Lives in `@agentproto/runtime` because the config schema and `loadConfig`
 * live here: the CLI already imports `@agentproto/runtime/config`, and the
 * daemon tool needs it in-process. The module itself is light, Node built-ins
 * plus the config schema, no daemon machinery; it is exported on its own
 * subpath (`@agentproto/runtime/maintain-repos`) so the CLI does not load the
 * runtime's root entry for it.
 *
 * Discovery: the worktrees root is laid out `<root>/<repoDir>/<slug>`, every
 * `<slug>` a linked git worktree whose `.git` is a FILE
 * (`gitdir: <main>/.git/worktrees/<name>`). Reading that pointer is the whole
 * fact needed, no `git` spawn: a dir with no `.git`, or a `.git` DIRECTORY (a
 * main checkout dropped inside the root), is skipped, not guessed at.
 *
 * Clones: discovery finds every main checkout that owns a worktree, so two
 * clones of the same remote (a working clone kept by another agent, an old
 * copy elsewhere on disk) are two repos to the realpath dedup. Maintaining
 * a clone whose remote refs are weeks old reviews branches already gone and,
 * with an apply, deletes remote branches from that stale view. So the
 * resolved set keeps ONE checkout per `origin` (normalised to
 * `host/owner/repo`, see {@link normalizeOriginUrl}) and lists the others in
 * `skipped` as `clone-of:<canonical>`. A repo without a usable `origin`
 * is never grouped.
 */

import { agentprotoPath } from "../agentproto-home.js"
import { spawnSync } from "node:child_process"
import { readdir, readFile, stat, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { AgentprotoConfig, MaintainConfig, MaintainNotifyConfig } from "../config/config.js"
import { maintainConfigSchema } from "../config/config-schema.js"
import { loadWorkspacesConfig, type WorkspaceEntry } from "../config/workspaces-config.js"

/** Expand a leading `~` / `~/` and resolve to an absolute path. */
function expandHome(raw: string, home: string): string {
	return resolve(raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw)
}

/**
 * Normalise a list of extra worktrees roots (from `worktrees.extraRoots` and
 * `--worktrees-root`): `~/` expands, everything resolves to an absolute path,
 * blanks are dropped and duplicates collapse, first occurrence wins.
 */
export function normalizeExtraRoots(raw: readonly string[] | undefined, home: string = homedir()): string[] {
	const out: string[] = []
	for (const entry of raw ?? []) {
		const trimmed = entry.trim()
		if (!trimmed) continue
		const abs = expandHome(trimmed, home)
		if (!out.includes(abs)) out.push(abs)
	}
	return out
}

/**
 * The configured worktrees root, same order as the CLI's
 * `resolveWorktreesRoot`: `AGENTPROTO_WORKTREES_ROOT` env > config
 * `worktrees.root` > `~/.agentproto/worktrees`.
 */
export function configuredWorktreesRoot(
	config: AgentprotoConfig | undefined,
	opts: { env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
	const env = opts.env ?? process.env
	const home = opts.home ?? homedir()
	const fromEnv = env["AGENTPROTO_WORKTREES_ROOT"]
	if (fromEnv) return resolve(fromEnv)
	if (config?.worktrees?.root) return expandHome(config.worktrees.root, home)
	return opts.home ? join(home, ".agentproto", "worktrees") : agentprotoPath("worktrees")
}

/**
 * Discover the main repos behind every worktree under `root`:
 * for each `<root>/<repoDir>/<slug>` whose `.git` is a FILE, read
 * `gitdir: <main>/.git/worktrees/<name>` and take `<main>`. Deduped,
 * realpath'd, sorted for stable output. A missing/unreadable `root` yields
 * an empty list, not an error.
 */
export async function discoverWorktreeOwningRepos(root: string): Promise<string[]> {
	const buckets = await readdir(root, { withFileTypes: true }).catch(() => [])
	const mains = new Set<string>()
	for (const bucket of buckets) {
		if (!bucket.isDirectory()) continue
		const bucketDir = join(root, bucket.name)
		// A worktree sitting directly at the root (`<root>/<slug>`, a hand-made
		// pool or a repo's sibling `*-wt-*` dirs) is its own entry, not a bucket.
		const direct = await mainRepoOfWorktree(bucketDir)
		if (direct) {
			mains.add(direct)
			continue
		}
		const entries = await readdir(bucketDir, { withFileTypes: true }).catch(() => [])
		for (const entry of entries) {
			if (!entry.isDirectory()) continue
			const main = await mainRepoOfWorktree(join(bucketDir, entry.name))
			if (main) mains.add(main)
		}
	}
	return [...mains].sort()
}

/**
 * The main repo root of a linked worktree directory, or `null` when this
 * directory isn't one: no `.git`, a `.git` DIRECTORY (a main checkout, not
 * a linked worktree), or an unparseable/unresolvable `gitdir:` pointer.
 */
export async function mainRepoOfWorktree(worktreePath: string): Promise<string | null> {
	let raw: string
	try {
		const st = await stat(join(worktreePath, ".git"))
		if (!st.isFile()) return null
		raw = await readFile(join(worktreePath, ".git"), "utf8")
	} catch {
		return null
	}
	const pointer = raw.match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
	if (!pointer) return null
	// `gitdir: <main>/.git/worktrees/<name>` -> `<main>` = dirname x3. The
	// realpath folds macOS's `/tmp` -> `/private/tmp` so discovered roots
	// compare equal to explicitly named ones.
	const main = resolve(resolve(worktreePath, pointer), "..", "..", "..")
	try {
		return await realpath(main)
	} catch {
		return null
	}
}

async function realpathOr(path: string): Promise<string> {
	try {
		return await realpath(path)
	} catch {
		return resolve(path)
	}
}

/**
 * Every discovered main repo under the given roots, plus explicit repo roots
 * (already resolved to main toplevels by the caller), deduped by realpath:
 * discovery first (sorted), then explicit ones in the order given.
 */
export async function resolveAllRepos(
	root: string | readonly string[],
	explicitRepos: readonly string[] = [],
): Promise<string[]> {
	const roots = typeof root === "string" ? [root] : root
	const discovered = [...new Set((await Promise.all(roots.map(discoverWorktreeOwningRepos))).flat())].sort()
	const all = new Set<string>()
	for (const repo of [...discovered, ...explicitRepos]) all.add(await realpathOr(repo))
	return [...all]
}

/**
 * The MAIN repo root of any dir inside a git repo (a linked worktree maps to
 * its main checkout, the root maintain works on), or `null` outside one.
 * `--path-format=absolute` keeps `--git-common-dir` absolute even from the
 * main worktree itself.
 */
export function mainRepoRootOf(dir: string): string | null {
	const res = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
		encoding: "utf8",
	})
	if (res.status !== 0) return null
	const gitDir = res.stdout.trim()
	return gitDir ? resolve(dirname(gitDir)) : null
}

/** `git rev-parse --show-toplevel` of `dir` (realpath'd), or `null` outside
 *  a repo. A registered workspace counts as a repo only when this equals its
 *  own path: a subdir of a repo is not a repo. */
export function gitToplevelOf(dir: string): string | null {
	const res = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" })
	if (res.status !== 0) return null
	return res.stdout.trim() || null
}

/**
 * A git remote URL as `host/owner/repo` (lowercased, no scheme, user, port
 * or `.git`), so every spelling of one remote compares equal:
 * `git@github.com:o/r.git`, `ssh://git@github.com:22/o/r`,
 * `https://user@github.com/o/r.git/` all give `github.com/o/r`.
 *
 * An SSH host may be an alias from `~/.ssh/config`: `resolveSshHost` maps it
 * to its real `HostName` (default: none). After that, a host shaped
 * `<domain>.<tld>-<label>` (the common `github.com-work` alias convention; a
 * real DNS name never has a `-` right after its TLD) folds to `<domain>.<tld>`.
 * A local path or `file://` URL, or anything unparseable, gives `null`:
 * such a repo is not grouped with others.
 */
export function normalizeOriginUrl(url: string, resolveSshHost?: (host: string) => string | null): string | null {
	const raw = url.trim()
	if (!raw) return null
	let host: string
	let path: string
	let ssh: boolean
	const scheme = raw.match(/^([a-z][a-z0-9+.-]*):\/\/(.*)$/i)
	if (scheme) {
		const proto = (scheme[1] ?? "").toLowerCase()
		if (proto === "file") return null
		const rest = scheme[2] ?? ""
		const slash = rest.indexOf("/")
		if (slash <= 0) return null
		const authority = rest.slice(0, slash)
		host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "")
		path = rest.slice(slash + 1)
		ssh = proto.includes("ssh")
	} else {
		// scp-like `[user@]host:path`; a local path has a `/` before any `:`.
		const scp = raw.match(/^(?:[^@/:]+@)?([^/:]+):(.+)$/)
		if (!scp) return null
		host = scp[1] ?? ""
		path = scp[2] ?? ""
		ssh = true
	}
	host = host.toLowerCase()
	if (ssh) host = (resolveSshHost?.(host) ?? host).toLowerCase()
	host = host.replace(/^(.+\.[a-z]{2,})-[^.-][^.]*$/, "$1")
	path = path
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "")
		.toLowerCase()
	if (!host || !path) return null
	return `${host}/${path}`
}

const sshHostCache = new Map<string, string | null>()

/** The real `HostName` of an SSH host (an alias in `~/.ssh/config`), from
 *  `ssh -G` (prints the resolved config, opens no connection), cached per
 *  host; `null` when ssh is missing or answers nothing. */
export function sshHostNameOf(host: string): string | null {
	const cached = sshHostCache.get(host)
	if (cached !== undefined) return cached
	const res = spawnSync("ssh", ["-G", host], { encoding: "utf8", timeout: 3000 })
	const name = res.status === 0 ? (res.stdout.match(/^hostname\s+(\S+)\s*$/m)?.[1] ?? null) : null
	sshHostCache.set(host, name)
	return name
}

/** `origin`'s URL of a repo (`git remote get-url`, so `insteadOf` rewrites
 *  apply), or `null` when it has no `origin`. */
export function originUrlOf(repo: string): string | null {
	const res = spawnSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8" })
	if (res.status !== 0) return null
	return res.stdout.trim() || null
}

/** When the repo last fetched: the mtime (ms) of its `FETCH_HEAD`, `0` when
 *  it never fetched. */
export async function lastFetchOf(repo: string): Promise<number> {
	const mtime = (p: string) => stat(p).then(st => st.mtimeMs, () => null)
	const direct = await mtime(join(repo, ".git", "FETCH_HEAD"))
	if (direct !== null) return direct
	// `.git` may be a file (`--separate-git-dir`): ask git where the dir is.
	const res = spawnSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
		encoding: "utf8",
	})
	const gitDir = res.status === 0 ? res.stdout.trim() : ""
	return (gitDir ? await mtime(join(gitDir, "FETCH_HEAD")) : null) ?? 0
}

/** Why a repo is in the set, strongest first: named (`--repo`, tool `repos`,
 *  `maintain.repos`) > a registered workspace > discovered only. */
export type RepoPriority = "named" | "workspace" | "discovered"

const PRIORITY_RANK: Record<RepoPriority, number> = { named: 0, workspace: 1, discovered: 2 }

export interface CloneCandidate {
	repo: string
	priority: RepoPriority
	/** {@link normalizeOriginUrl} of its `origin`, `null` when none. */
	origin: string | null
	/** {@link lastFetchOf}; only compared within a group. */
	fetchedAt: number
}

export interface CloneSkip {
	path: string
	canonical: string
	origin: string
}

/**
 * Keep one repo per origin: the strongest {@link RepoPriority}, then the most
 * recent fetch, then the first in the given order. Repos with no origin are
 * all kept. `keep` preserves the input order.
 */
export function chooseCanonicalClones(candidates: readonly CloneCandidate[]): { keep: string[]; clones: CloneSkip[] } {
	const best = new Map<string, CloneCandidate>()
	for (const c of candidates) {
		if (c.origin === null) continue
		const cur = best.get(c.origin)
		const better =
			!cur ||
			PRIORITY_RANK[c.priority] < PRIORITY_RANK[cur.priority] ||
			(PRIORITY_RANK[c.priority] === PRIORITY_RANK[cur.priority] && c.fetchedAt > cur.fetchedAt)
		if (better) best.set(c.origin, c)
	}
	const keep: string[] = []
	const clones: CloneSkip[] = []
	for (const c of candidates) {
		const canonical = c.origin === null ? undefined : best.get(c.origin)
		if (!canonical || canonical === c) keep.push(c.repo)
		else clones.push({ path: c.repo, canonical: canonical.repo, origin: c.origin as string })
	}
	return { keep, clones }
}

/**
 * The config's `maintain` section, validated with the same schema
 * `config_set` uses. `loadConfig` itself does not validate, so a hand-edited
 * typo surfaces here, loudly, instead of silently maintaining the wrong set.
 */
export function readMaintainConfig(config: AgentprotoConfig | undefined): MaintainConfig {
	const raw = config?.maintain
	if (raw === undefined) return {}
	const parsed = maintainConfigSchema.safeParse(raw)
	if (!parsed.success) {
		const issues = parsed.error.issues.map(i => `maintain.${i.path.join(".")}: ${i.message}`)
		throw new Error(`invalid \`maintain\` config: ${issues.join("; ")}`)
	}
	return parsed.data
}

export interface ResolveMaintainReposExtra {
	/** The registered workspaces; default: read `<home>/.agentproto/workspaces.json`. */
	workspaces?: readonly WorkspaceEntry[]
	/** Dir -> its git toplevel; default {@link gitToplevelOf}. */
	resolveToplevel?: (dir: string) => string | null
	/** Worktrees root to scan; default {@link configuredWorktreesRoot}. */
	worktreesRoot?: string
	/** Extra roots to scan on top of config `worktrees.extraRoots`
	 *  (the CLI's `--worktrees-root`). Scanned even with `discover: false`:
	 *  naming a root is an explicit ask. */
	extraRoots?: readonly string[]
	/** Explicitly requested repos (CLI `--repo`, tool `repos`): any dir in a
	 *  repo, added on top and NOT filtered by `maintain.exclude`. */
	repos?: readonly string[]
	/** Dir -> main repo root; default {@link mainRepoRootOf}. */
	resolveRepoRoot?: (dir: string) => string | null
	/** Repo -> its `origin` URL; default {@link originUrlOf}. */
	resolveOrigin?: (repo: string) => string | null
	/** Repo -> last fetch time in ms (0 = never); default {@link lastFetchOf}. */
	lastFetchOf?: (repo: string) => number | Promise<number>
	/** SSH host alias -> real host name; default {@link sshHostNameOf}. */
	resolveSshHost?: (host: string) => string | null
	env?: NodeJS.ProcessEnv
	home?: string
}

export interface ResolvedMaintainRepos {
	/** Repos to maintain, realpath'd main roots, deduped, one per `origin`,
	 *  stable order: registered workspaces (registry order), discovered
	 *  (sorted), then `maintain.repos`, then explicit ones. */
	repos: string[]
	/** Entries that could not be used, with the reason: not in a git repo,
	 *  an unreadable registry, or (`source: "clone"`, reason
	 *  `clone-of:<canonical>`, plus the normalised `origin`) another clone of
	 *  a remote already in `repos`. */
	skipped: Array<{
		path: string
		source: "config" | "explicit" | "exclude" | "workspaces" | "clone"
		reason: string
		origin?: string
	}>
	/** Repos removed by `maintain.exclude`. */
	excluded: string[]
	/** The roots that were scanned (empty when nothing was discovered). */
	scannedRoots: string[]
}

/**
 * The repo list of a `maintain --all` / `maintain_run {all:true}` pass:
 * `(maintain.workspaces !== false ? every registered workspace
 * (`agentproto workspace add`) without `ownerApp` whose path is a git
 * toplevel : none)` + `(maintain.discover !== false ? repos owning a
 * worktree under worktrees.root + worktrees.extraRoots : none)` + extra
 * scanned roots + `maintain.repos`, minus `maintain.exclude`, plus the
 * explicit repos. App workspaces, non-git paths and subdirs of a repo are
 * ignored. Then one repo per `origin` is kept ({@link chooseCanonicalClones}:
 * named > workspace > freshest fetch); the other clones go to `skipped`.
 * Every entry is normalised to the realpath of its main repo root, so a dir
 * inside a repo, a worktree of it and the repo itself all name one repo.
 * Throws on an invalid `maintain` section (see {@link readMaintainConfig}).
 */
export async function resolveMaintainRepos(
	config: AgentprotoConfig | undefined,
	extra: ResolveMaintainReposExtra = {},
): Promise<ResolvedMaintainRepos> {
	const maintain = readMaintainConfig(config)
	const home = extra.home ?? homedir()
	const toRoot = extra.resolveRepoRoot ?? mainRepoRootOf
	const skipped: ResolvedMaintainRepos["skipped"] = []

	const normalize = async (raw: string, source: "config" | "explicit" | "exclude"): Promise<string | null> => {
		const abs = expandHome(raw.trim(), home)
		const root = toRoot(abs)
		if (!root) {
			skipped.push({ path: abs, source, reason: "not inside a git repository" })
			return null
		}
		return realpathOr(root)
	}

	const scannedRoots =
		maintain.discover === false
			? normalizeExtraRoots(extra.extraRoots, home)
			: normalizeExtraRoots(
					[
						extra.worktreesRoot ?? configuredWorktreesRoot(config, { ...(extra.env ? { env: extra.env } : {}), ...(extra.home ? { home: extra.home } : {}) }),
						...(config?.worktrees?.extraRoots ?? []),
						...(extra.extraRoots ?? []),
					],
					home,
				)
	const discovered = await resolveAllRepos(scannedRoots)

	const registered: string[] = []
	if (maintain.workspaces !== false) {
		let entries: readonly WorkspaceEntry[] = []
		if (extra.workspaces) entries = extra.workspaces
		else {
			const registryPath = extra.home ? join(home, ".agentproto", "workspaces.json") : agentprotoPath("workspaces.json")
			try {
				entries = (await loadWorkspacesConfig(registryPath)).workspaces
			} catch (err) {
				// An unreadable registry must not stop the pass: report it.
				skipped.push({ path: registryPath, source: "workspaces", reason: err instanceof Error ? err.message : String(err) })
			}
		}
		const toplevelOf = extra.resolveToplevel ?? gitToplevelOf
		for (const ws of entries) {
			if (ws.ownerApp) continue
			const path = await realpathOr(ws.path)
			const top = toplevelOf(path)
			if (!top || (await realpathOr(top)) !== path) continue
			const root = toRoot(path)
			if (root) registered.push(await realpathOr(root))
		}
	}

	const configured: string[] = []
	for (const raw of maintain.repos ?? []) {
		const root = await normalize(raw, "config")
		if (root) configured.push(root)
	}
	const excludedSet = new Set<string>()
	for (const raw of maintain.exclude ?? []) {
		const abs = expandHome(raw.trim(), home)
		// An excluded repo may be gone or moved: fall back to its realpath so
		// a stale entry never fails the pass (it just matches nothing).
		const root = toRoot(abs)
		excludedSet.add(await realpathOr(root ?? abs))
	}
	const explicit: string[] = []
	for (const raw of extra.repos ?? []) {
		const root = await normalize(raw, "explicit")
		if (root) explicit.push(root)
	}

	// Every repo once, in first-seen order, with the strongest reason it is in.
	const priorities = new Map<string, RepoPriority>()
	const excluded: string[] = []
	const add = (repo: string, priority: RepoPriority) => {
		const cur = priorities.get(repo)
		if (!cur || PRIORITY_RANK[priority] < PRIORITY_RANK[cur]) priorities.set(repo, priority)
	}
	const sources: Array<[readonly string[], RepoPriority]> = [
		[registered, "workspace"],
		[discovered, "discovered"],
		[configured, "named"],
	]
	for (const [list, priority] of sources) {
		for (const repo of list) {
			if (excludedSet.has(repo)) {
				if (!excluded.includes(repo)) excluded.push(repo)
				continue
			}
			add(repo, priority)
		}
	}
	for (const repo of explicit) add(repo, "named")

	const out = await keepOnePerOrigin([...priorities], extra)
	for (const clone of out.clones) {
		skipped.push({ path: clone.path, source: "clone", reason: `clone-of:${clone.canonical}`, origin: clone.origin })
	}
	return { repos: out.keep, skipped, excluded, scannedRoots }
}

/** Resolve each repo's origin (and, inside a group of two or more, its last
 *  fetch), then {@link chooseCanonicalClones}. */
async function keepOnePerOrigin(
	repos: ReadonlyArray<[string, RepoPriority]>,
	extra: ResolveMaintainReposExtra,
): Promise<{ keep: string[]; clones: CloneSkip[] }> {
	if (repos.length < 2) return { keep: repos.map(([repo]) => repo), clones: [] }
	const originOf = extra.resolveOrigin ?? originUrlOf
	const sshHost = extra.resolveSshHost ?? sshHostNameOf
	const fetchedOf = extra.lastFetchOf ?? lastFetchOf
	const withOrigin = repos.map(([repo, priority]) => {
		const url = originOf(repo)
		return { repo, priority, origin: url ? normalizeOriginUrl(url, sshHost) : null }
	})
	const groupSize = new Map<string, number>()
	for (const c of withOrigin) if (c.origin) groupSize.set(c.origin, (groupSize.get(c.origin) ?? 0) + 1)
	const candidates: CloneCandidate[] = []
	for (const c of withOrigin) {
		const shared = c.origin !== null && (groupSize.get(c.origin) ?? 0) > 1
		candidates.push({ ...c, fetchedAt: shared ? await fetchedOf(c.repo) : 0 })
	}
	return chooseCanonicalClones(candidates)
}

/** Per-run options a caller (CLI flags, `maintain_run` inputs) may set. */
export interface MaintainRunOptions {
	applyMerged?: boolean
	applyReviewed?: boolean
	requireOperatorBelowGuard?: boolean
	resolveLeftovers?: boolean
	maxDraftPrs?: number
	maxReviews?: number
	reviewPreset?: string
	notify?: MaintainNotifyConfig
	lowDiskFreeGb?: number
}

/**
 * The `maintain` workflow's `input` for one repo: the caller's options win,
 * then `maintain.maxReviews` / `reviewPreset` / `notify` from the config,
 * then the workflow's own defaults (the key is left out).
 */
export function maintainWorkflowInput(
	repo: string,
	opts: MaintainRunOptions,
	maintain: MaintainConfig = {},
): Record<string, unknown> {
	const maxReviews = opts.maxReviews ?? maintain.maxReviews
	const reviewPreset = opts.reviewPreset ?? maintain.reviewPreset
	const notify = opts.notify ?? maintain.notify
	const lowDiskFreeGb = opts.lowDiskFreeGb ?? maintain.lowDiskFreeGb
	return {
		repoRoot: repo,
		applyMerged: opts.applyMerged === true,
		applyReviewed: opts.applyReviewed === true,
		...(opts.requireOperatorBelowGuard === true ? { requireOperatorBelowGuard: true } : {}),
		...(opts.resolveLeftovers === true ? { resolveLeftovers: true } : {}),
		...(opts.maxDraftPrs !== undefined ? { maxDraftPrs: opts.maxDraftPrs } : {}),
		...(reviewPreset !== undefined ? { reviewPreset } : {}),
		...(maxReviews !== undefined ? { maxReviews } : {}),
		...(notify !== undefined ? { notify } : {}),
		...(lowDiskFreeGb !== undefined ? { lowDiskFreeGb } : {}),
	}
}
