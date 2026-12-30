#!/usr/bin/env bash
# Tests for scripts/bootstrap/install.sh (no Homebrew, pinned Node tarball,
# ~/.agentproto prefix, daemon, uninstall).
#
# Runs install.sh end to end in a sandbox HOME against fake curl/uname/npm/node
# shims — no network, no sudo, nothing outside the sandbox. The system PATH is a
# symlink farm of the few coreutils the script needs, so a Node or brew present
# on the host can never leak into a scenario. Real tar + sha256 are used on a
# real (tiny) tarball. Run: bash scripts/bootstrap/install.test.sh
set -euo pipefail

if [ "$(id -u)" = "0" ]; then
  echo "SKIP: run as a normal user"
  exit 0
fi

TEST_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL="$TEST_DIR/install.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ap-install-test.XXXXXX")"
trap 'chmod -R u+rwX "$ROOT" 2>/dev/null || true; rm -rf "$ROOT"' EXIT

PIN="$(sed -n 's/^NODE_VERSION="\([0-9.]*\)".*/\1/p' "$INSTALL")"
[ -n "$PIN" ] || { echo "cannot read NODE_VERSION from install.sh"; exit 1; }

FAILURES=0
ok() { printf 'ok - %s\n' "$1"; }
not_ok() {
  printf 'not ok - %s\n' "$1"
  FAILURES=$((FAILURES + 1))
}

# --- host-independent system PATH ---------------------------------------------
SYSBIN="$ROOT/sysbin"
mkdir -p "$SYSBIN"
for t in bash env sh sed awk grep cut sort head tail tr mkdir rm mv ln touch cat dirname basename \
  mktemp tar gzip shasum sha256sum seq sleep chmod cp date id wc expr uname; do
  p="$(command -v "$t" 2>/dev/null || true)"
  if [ -n "$p" ] && [ -x "$p" ]; then ln -sf "$p" "$SYSBIN/$t"; fi
done
rm -f "$SYSBIN/uname" # replaced by the fake below

# --- fakes --------------------------------------------------------------------
FAKES_NET="$ROOT/fakes-net" # curl + uname
FAKES_SYS="$ROOT/fakes-sys" # a pre-existing system node + npm
mkdir -p "$FAKES_NET" "$FAKES_SYS"

cat >"$FAKES_NET/curl" <<'EOF'
#!/usr/bin/env bash
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --retry | --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\n' "$url" >>"${CURL_LOG:?}"
case "$url" in
  */health) [ -e "${FAKE_HEALTH:?}" ] && exit 0; exit 22 ;;
  */SHASUMS256.txt) cp "${FAKE_DIST:?}/SHASUMS256.txt" "$out" ;;
  *.tar.gz) cp "${FAKE_DIST:?}/$(basename "$url")" "$out" ;;
  *) exit 22 ;;
esac
EOF

cat >"$FAKES_NET/uname" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  -m) printf '%s\n' "${FAKE_ARCH:-x86_64}" ;;
  *) printf '%s\n' "${FAKE_OS:-Linux}" ;;
esac
EOF

cat >"$FAKES_NET/ldd" <<'EOF'
#!/usr/bin/env bash
if [ -n "${FAKE_MUSL:-}" ]; then echo "musl libc (x86_64)"; else echo "ldd (GNU libc) 2.39"; fi
EOF

# The fake npm installs a fake `agentproto` into --prefix. Shared by the system
# node scenario and by the node inside the fake tarball.
write_npm() { # <path>
  cat >"$1" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'npm %s\n' "$*" >>"${NPM_LOG:?}"
if [ "${1:-}" = "view" ]; then echo "${FAKE_LATEST:-1.2.3}"; exit 0; fi
if [ "${1:-}" = "i" ]; then
  if [ -n "${FAKE_NPM_FAIL:-}" ]; then echo "fake npm: simulated failure" >&2; exit 1; fi
  prefix=""; prev=""
  for arg in "$@"; do
    if [ "$prev" = "--prefix" ]; then prefix="$arg"; fi
    prev="$arg"
  done
  mkdir -p "$prefix/bin"
  cat >"$prefix/bin/agentproto" <<'SH'
#!/usr/bin/env bash
printf 'agentproto %s | PATH=%s\n' "$*" "$PATH" >>"${AGENTPROTO_LOG:?}"
case "${1:-}" in
  daemon)
    case "${2:-}" in
      install | start) [ -n "${FAKE_DAEMON_NEVER:-}" ] || : >"${FAKE_HEALTH:?}" ;;
      uninstall) rm -f "${FAKE_HEALTH:?}" ;;
    esac
    ;;
  --version) echo "0.0.0-fake" ;;
esac
exit 0
SH
  chmod +x "$prefix/bin/agentproto"
  mkdir -p "$prefix/lib/node_modules/@agentproto/cli"
  printf '{\n  "version": "%s"\n}\n' "${FAKE_INSTALLED_VERSION:-${FAKE_LATEST:-1.2.3}}" >"$prefix/lib/node_modules/@agentproto/cli/package.json"
fi
exit 0
EOF
  chmod +x "$1"
}
write_npm "$FAKES_SYS/npm"
cat >"$FAKES_SYS/node" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "-v" ]; then printf 'v%s\n' "${FAKE_NODE_VERSION:-22.0.0}"; fi
exit 0
EOF
chmod +x "$FAKES_NET/curl" "$FAKES_NET/uname" "$FAKES_NET/ldd" "$FAKES_SYS/node"

# --- fake nodejs.org dist: real tarballs + SHASUMS256.txt ----------------------
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
DIST="$ROOT/dist"
DIST_BAD="$ROOT/dist-bad"
mkdir -p "$DIST" "$DIST_BAD" "$ROOT/build"
: >"$DIST/SHASUMS256.txt"
: >"$DIST_BAD/SHASUMS256.txt"
for plat in linux-x64 linux-arm64 darwin-arm64 darwin-x64; do
  d="$ROOT/build/node-v$PIN-$plat"
  mkdir -p "$d/bin" "$d/lib/node_modules/npm"
  printf '#!/usr/bin/env bash\n[ "${1:-}" = "-v" ] && echo "v%s"\nexit 0\n' "$PIN" >"$d/bin/node"
  write_npm "$d/bin/npm"
  cp "$d/bin/npm" "$d/bin/npx"
  chmod +x "$d/bin/node" "$d/bin/npx"
  (cd "$ROOT/build" && tar -czf "$DIST/node-v$PIN-$plat.tar.gz" "node-v$PIN-$plat")
  cp "$DIST/node-v$PIN-$plat.tar.gz" "$DIST_BAD/"
  printf '%s  node-v%s-%s.tar.gz\n' "$(sha256_of "$DIST/node-v$PIN-$plat.tar.gz")" "$PIN" "$plat" >>"$DIST/SHASUMS256.txt"
  printf '%s  node-v%s-%s.tar.gz\n' "0000000000000000000000000000000000000000000000000000000000000000" "$PIN" "$plat" >>"$DIST_BAD/SHASUMS256.txt"
done

# --- scenario plumbing --------------------------------------------------------
# run_install <scen> [install.sh args...]. Knobs (env): SYS_NODE=<version> puts a
# system node on PATH; FAKE_OS/FAKE_ARCH; FAKE_DIST_DIR; EXTRA_PATH_DIR.
run_install() {
  local scen="$1"; shift
  local path="$FAKES_NET:${EXTRA_PATH_DIR:+$EXTRA_PATH_DIR:}"
  if [ -n "${SYS_NODE:-}" ]; then path="$path$FAKES_SYS:"; fi
  path="$path$SYSBIN"
  : >"$scen/npm.log"; : >"$scen/agentproto.log"; : >"$scen/curl.log"
  set +e
  env -i \
    HOME="$scen/home" \
    PATH="$path" \
    NPM_LOG="$scen/npm.log" \
    AGENTPROTO_LOG="$scen/agentproto.log" \
    CURL_LOG="$scen/curl.log" \
    FAKE_HEALTH="$scen/health" \
    FAKE_DIST="${FAKE_DIST_DIR:-$DIST}" \
    FAKE_OS="${FAKE_OS:-Linux}" \
    FAKE_ARCH="${FAKE_ARCH:-x86_64}" \
    FAKE_MUSL="${FAKE_MUSL:-}" \
    FAKE_NODE_VERSION="${SYS_NODE:-}" \
    FAKE_NPM_FAIL="${FAKE_NPM_FAIL:-}" \
    FAKE_LATEST="${FAKE_LATEST:-1.2.3}" \
    FAKE_INSTALLED_VERSION="${FAKE_INSTALLED_VERSION:-}" \
    FAKE_DAEMON_NEVER="${FAKE_DAEMON_NEVER:-}" \
    AGENTPROTO_HEALTH_WAIT="${AGENTPROTO_HEALTH_WAIT:-2}" \
    ${AGENTPROTO_CLI_SPEC:+AGENTPROTO_CLI_SPEC="$AGENTPROTO_CLI_SPEC"} \
    bash "$INSTALL" "$@" >"$scen/out.log" 2>&1
  SCEN_STATUS=$?
  set -e
}

assert_exit() { # <code> <desc>
  if [ "$SCEN_STATUS" -eq "$1" ]; then ok "$2"
  else not_ok "$2 (exit $SCEN_STATUS, expected $1)"; sed 's/^/    /' "$SCEN/out.log"; fi
}
assert_fail() { # <desc>
  if [ "$SCEN_STATUS" -ne 0 ]; then ok "$1"; else not_ok "$1 (exit 0)"; fi
}
assert_in() { # <file> <fixed-string> <desc>
  if grep -Fq -- "$2" "$1"; then ok "$3"
  else not_ok "$3 (missing: $2)"; sed 's/^/    /' "$1"; fi
}
assert_not_in() { # <file> <fixed-string> <desc>
  if grep -Fq -- "$2" "$1"; then not_ok "$3 (unexpected: $2)"; sed 's/^/    /' "$1"
  else ok "$3"; fi
}
assert_exists() { if [ -e "$1" ] || [ -L "$1" ]; then ok "$2"; else not_ok "$2 (missing $1)"; fi; }
assert_absent() { if [ -e "$1" ] || [ -L "$1" ]; then not_ok "$2 (still there: $1)"; else ok "$2"; fi; }
count_of() { grep -Fc -- "$1" "$2" 2>/dev/null || true; }

new_scenario() {
  SCEN="$ROOT/$1"
  mkdir -p "$SCEN/home"
}

# --- 1. system Node >= min: reused, no download, prefix install ----------------
new_scenario "system-node"
SYS_NODE=22.19.0 FAKE_OS=Darwin FAKE_ARCH=arm64 run_install "$SCEN"
assert_exit 0 "system node: install.sh exits 0"
assert_in "$SCEN/out.log" "already installed — keeping it" "system node: reused"
assert_not_in "$SCEN/curl.log" ".tar.gz" "system node: no Node tarball downloaded"
assert_in "$SCEN/npm.log" "npm i -g --prefix $SCEN/home/.agentproto/npm @agentproto/cli" \
  "system node: CLI goes to ~/.agentproto/npm"
assert_exists "$SCEN/home/.agentproto/bin/agentproto" "system node: ~/.agentproto/bin/agentproto linked"
assert_exists "$SCEN/home/.agentproto/.installed-by-bootstrap" "system node: marker written"
assert_in "$SCEN/home/.zprofile" "# >>> agentproto >>>" "macOS: PATH block in .zprofile"
assert_in "$SCEN/home/.zshrc" "# >>> agentproto >>>" "macOS: PATH block in .zshrc"
assert_in "$SCEN/agentproto.log" "daemon install" "macOS: daemon install (launchd)"
assert_not_in "$SCEN/agentproto.log" "daemon start" "macOS: no daemon start"
assert_in "$SCEN/out.log" "TIMING cli=" "each step reports its timing"
assert_in "$SCEN/out.log" '$ npm i -g --prefix' "steps print the command that runs"

# --- 2. second pass: idempotent -------------------------------------------------
SYS_NODE=22.19.0 FAKE_OS=Darwin FAKE_ARCH=arm64 run_install "$SCEN"
assert_exit 0 "second pass: exits 0"
assert_in "$SCEN/out.log" "Daemon already healthy" "second pass: healthy daemon recognised"
assert_not_in "$SCEN/agentproto.log" "daemon install" "second pass: daemon not reinstalled"
assert_not_in "$SCEN/curl.log" ".tar.gz" "second pass: nothing downloaded"
[ "$(count_of '# >>> agentproto >>>' "$SCEN/home/.zshrc")" = 1 ] &&
  ok "second pass: PATH block not duplicated" || not_ok "second pass: PATH block duplicated"

# the CLI is not reinstalled when it is already the latest version
[ "$(count_of 'npm i ' "$SCEN/npm.log")" = 0 ] &&
  ok "second pass: CLI not reinstalled (npm i not called)" || not_ok "second pass: CLI reinstalled"
assert_in "$SCEN/out.log" "already installed (version 1.2.3 is already the latest)" "second pass: says the CLI install is skipped"
assert_in "$SCEN/npm.log" "npm view @agentproto/cli version" "second pass: one npm view to learn the latest version"
# a newer release on npm: upgrade
SYS_NODE=22.19.0 FAKE_OS=Darwin FAKE_ARCH=arm64 FAKE_LATEST=1.3.0 run_install "$SCEN"
assert_in "$SCEN/npm.log" "npm i -g --prefix $SCEN/home/.agentproto/npm @agentproto/cli" "newer version on npm: CLI reinstalled"
# --force reinstalls even when current
SYS_NODE=22.19.0 FAKE_OS=Darwin FAKE_ARCH=arm64 FAKE_LATEST=1.3.0 run_install "$SCEN" --force
assert_in "$SCEN/npm.log" "npm i -g --prefix" "--force: CLI reinstalled although current"
# PATH block carries the npm prefix bin dir, once
assert_in "$SCEN/home/.zshrc" '$HOME/.agentproto/npm/bin' "PATH block includes ~/.agentproto/npm/bin"

# --- 2b. local tgz spec: fingerprint decides ---------------------------------------
new_scenario "tgz-fingerprint"
printf 'tarball-v1' >"$SCEN/cli.tgz"
SYS_NODE=22.19.0 AGENTPROTO_CLI_SPEC="$SCEN/cli.tgz" run_install "$SCEN"
assert_in "$SCEN/npm.log" "$SCEN/cli.tgz" "tgz: first pass installs"
SYS_NODE=22.19.0 AGENTPROTO_CLI_SPEC="$SCEN/cli.tgz" run_install "$SCEN"
assert_not_in "$SCEN/npm.log" "npm i " "tgz: same file, second pass skips the install"
printf 'tarball-v2' >"$SCEN/cli.tgz"
SYS_NODE=22.19.0 AGENTPROTO_CLI_SPEC="$SCEN/cli.tgz" run_install "$SCEN"
assert_in "$SCEN/npm.log" "npm i -g" "tgz: changed file is reinstalled"

# --- 3. no node, no brew: pinned tarball, checksum verified ---------------------
for combo in "Linux x86_64 linux-x64" "Linux aarch64 linux-arm64" "Darwin arm64 darwin-arm64" "Darwin x86_64 darwin-x64"; do
  set -- $combo
  new_scenario "tarball-$3"
  FAKE_OS=$1 FAKE_ARCH=$2 run_install "$SCEN"
  assert_exit 0 "no node ($3): install.sh exits 0"
  assert_in "$SCEN/curl.log" "https://nodejs.org/dist/v$PIN/node-v$PIN-$3.tar.gz" "no node ($3): downloads the pinned .tar.gz"
  assert_in "$SCEN/curl.log" "https://nodejs.org/dist/v$PIN/SHASUMS256.txt" "no node ($3): fetches SHASUMS256.txt of the same version"
  assert_in "$SCEN/out.log" "SHA-256 verified" "no node ($3): checksum verified"
  assert_exists "$SCEN/home/.agentproto/node/bin/node" "no node ($3): Node in ~/.agentproto/node"
  assert_in "$SCEN/home/.agentproto/node/VERSION" "$PIN" "no node ($3): VERSION recorded"
  assert_exists "$SCEN/home/.agentproto/bin/node" "no node ($3): node linked in ~/.agentproto/bin"
  assert_in "$SCEN/home/.agentproto/node/lib/node_modules/npm/npmrc" 'prefix=${HOME}/.agentproto/npm' "no node ($3): npm i -g goes to ~/.agentproto/npm"
  assert_absent "$SCEN/home/.npmrc" "no node ($3): the user's ~/.npmrc is not created"
  assert_in "$SCEN/agentproto.log" "$SCEN/home/.agentproto/npm/bin" "no node ($3): ~/.agentproto/npm/bin is on the daemon PATH"
done
# second pass over a tarball install: not downloaded again
new_scenario "tarball-darwin-arm64"
rm "$SCEN/home/.agentproto/node/lib/node_modules/npm/npmrc" # as left by an earlier version of the script
FAKE_OS=Darwin FAKE_ARCH=arm64 run_install "$SCEN"
assert_exit 0 "tarball install, second pass: exits 0"
assert_not_in "$SCEN/curl.log" ".tar.gz" "tarball install, second pass: Node not downloaded again"
assert_in "$SCEN/out.log" "already installed — keeping it" "tarball install, second pass: existing prefix Node kept"
assert_exists "$SCEN/home/.agentproto/node/lib/node_modules/npm/npmrc" "tarball install, second pass: an earlier install gets the npm prefix"

# --- 4. wrong checksum: stop, install nothing ------------------------------------
new_scenario "bad-sha"
FAKE_DIST_DIR="$DIST_BAD" run_install "$SCEN"
assert_fail "wrong SHA-256: install.sh exits non-zero"
assert_in "$SCEN/out.log" "SHA-256 mismatch" "wrong SHA-256: says so"
assert_absent "$SCEN/home/.agentproto/node" "wrong SHA-256: no Node installed"
assert_not_in "$SCEN/npm.log" "npm i" "wrong SHA-256: CLI not installed"

# --- 5. musl refused ---------------------------------------------------------------
new_scenario "musl"
FAKE_MUSL=1 run_install "$SCEN"
assert_fail "musl: install.sh exits non-zero"
assert_in "$SCEN/out.log" "musl" "musl: explained"
assert_not_in "$SCEN/curl.log" ".tar.gz" "musl: nothing downloaded"

# --- 6. --min-node ----------------------------------------------------------------
new_scenario "min-node-too-low"
SYS_NODE=20.10.0 run_install "$SCEN" --min-node 22.13
assert_exit 0 "--min-node 22.13 with system node 20.10: exits 0"
assert_in "$SCEN/out.log" "too old" "--min-node 22.13 with system node 20.10: judged too old"
assert_in "$SCEN/curl.log" "node-v$PIN-linux-x64.tar.gz" "--min-node 22.13 with system node 20.10: pinned Node installed"
new_scenario "min-node-ok"
SYS_NODE=22.13.0 run_install "$SCEN" --min-node 22.13
assert_in "$SCEN/out.log" "already installed — keeping it" "--min-node 22.13 with system node 22.13.0: kept"
for v in 20.10.0 20.9.0 22.12.9 22.13.0 22.18.0; do # below the real 22.19 floor (deps declare >=22.19.0)
  new_scenario "replace-node-$v"
  SYS_NODE="$v" run_install "$SCEN"
  assert_exit 0 "default min: Node v$v replaced (exit 0)"
  assert_in "$SCEN/out.log" "too old" "default min: Node v$v called too old"
  assert_in "$SCEN/curl.log" "node-v$PIN-linux-x64.tar.gz" "default min: Node v$v replaced by the pinned Node"
done
new_scenario "keep-node-22.19.0" # #2057: exact minimum kept
SYS_NODE=22.19.0 run_install "$SCEN"
assert_exit 0 "default min: Node v22.19.0 kept (exit 0)"
assert_in "$SCEN/out.log" "already installed — keeping it" "default min: Node v22.19.0 reused"
assert_not_in "$SCEN/out.log" "too old" "default min: Node v22.19.0 not called too old"
new_scenario "min-node-bad"
run_install "$SCEN" --min-node banana
assert_fail "--min-node banana: rejected"

# --- doctor summary: on by default, skipped by --no-doctor -------------------------
new_scenario "summary-default"
SYS_NODE=22.19.0 run_install "$SCEN"
assert_in "$SCEN/agentproto.log" "doctor" "default: the closing agentproto doctor runs"
new_scenario "summary-skipped"
SYS_NODE=22.19.0 run_install "$SCEN" --no-doctor
assert_exit 0 "--no-doctor: install succeeds"
assert_not_in "$SCEN/agentproto.log" "doctor" "--no-doctor: the closing doctor is skipped"

# --- 7. daemon: linux install, never healthy, claude on the daemon PATH --------------
new_scenario "linux-daemon"
SYS_NODE=22.19.0 run_install "$SCEN"
assert_in "$SCEN/agentproto.log" "daemon install" "linux: agentproto daemon install (creates the unit when none exists)"
assert_not_in "$SCEN/agentproto.log" "daemon start" "linux: no daemon start on a fresh machine"
assert_in "$SCEN/curl.log" "http://127.0.0.1:18790/health" "daemon: waits on /health"

new_scenario "daemon-never-healthy"
SYS_NODE=22.19.0 FAKE_DAEMON_NEVER=1 run_install "$SCEN"
assert_fail "daemon never answers /health: install.sh fails"
assert_in "$SCEN/out.log" "did not answer" "daemon never answers /health: explained"

new_scenario "claude-path"
mkdir -p "$SCEN/cbin" && printf '#!/bin/sh\n' >"$SCEN/cbin/claude" && chmod +x "$SCEN/cbin/claude"
SYS_NODE=22.19.0 EXTRA_PATH_DIR="$SCEN/cbin" run_install "$SCEN"
assert_in "$SCEN/agentproto.log" "$SCEN/cbin" "claude's directory is on the daemon PATH"
new_scenario "claude-local-bin"
mkdir -p "$SCEN/home/.local/bin" && printf '#!/bin/sh\n' >"$SCEN/home/.local/bin/claude" && chmod +x "$SCEN/home/.local/bin/claude"
SYS_NODE=22.19.0 run_install "$SCEN"
assert_in "$SCEN/agentproto.log" "$SCEN/home/.local/bin" "~/.local/bin/claude found without being on PATH"

# --- 8. --app and AGENTPROTO_CLI_SPEC ----------------------------------------------
new_scenario "app"
SYS_NODE=22.19.0 AGENTPROTO_CLI_SPEC="/x/agentproto-cli.tgz" run_install "$SCEN" --app https://example.test/a.agentapp --app-sha256 abc123
assert_exit 0 "--app: exits 0"
assert_in "$SCEN/agentproto.log" "app install https://example.test/a.agentapp --sha256 abc123" "--app: app install with --sha256"
assert_in "$SCEN/npm.log" "--prefix $SCEN/home/.agentproto/npm /x/agentproto-cli.tgz" "AGENTPROTO_CLI_SPEC replaces @agentproto/cli"

# --- 9. npm failure: die message --------------------------------------------------------
new_scenario "npm-fail"
SYS_NODE=22.19.0 FAKE_NPM_FAIL=1 run_install "$SCEN"
assert_fail "npm failure: exits non-zero"
assert_in "$SCEN/out.log" 'npm i -g --prefix "$HOME/.agentproto/npm" @agentproto/cli' "npm failure: gives the manual command"

# --- 10. uninstall -------------------------------------------------------------------
new_scenario "uninstall"
printf 'export FOO=1\n' >"$SCEN/home/.zshrc"
FAKE_OS=Darwin FAKE_ARCH=arm64 run_install "$SCEN"
mkdir -p "$SCEN/home/.agentproto" && printf '{}\n' >"$SCEN/home/.agentproto/config.json"
FAKE_OS=Darwin FAKE_ARCH=arm64 run_install "$SCEN" --uninstall
assert_exit 0 "uninstall: exits 0"
assert_in "$SCEN/agentproto.log" "daemon uninstall" "uninstall: daemon uninstall"
assert_absent "$SCEN/home/.agentproto/node" "uninstall: node/ removed"
assert_absent "$SCEN/home/.agentproto/npm" "uninstall: npm/ removed"
assert_absent "$SCEN/home/.agentproto/bin" "uninstall: bin/ removed"
assert_absent "$SCEN/home/.agentproto/.installed-by-bootstrap" "uninstall: marker removed"
assert_exists "$SCEN/home/.agentproto/config.json" "uninstall: user config kept (never all of ~/.agentproto)"
assert_not_in "$SCEN/home/.zshrc" "agentproto" "uninstall: PATH block (incl. npm/bin) removed"
assert_in "$SCEN/home/.zshrc" "export FOO=1" "uninstall: rest of the profile preserved"

new_scenario "uninstall-no-marker"
mkdir -p "$SCEN/home/.agentproto/node" "$SCEN/home/.agentproto/bin"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall
assert_exit 0 "uninstall without marker: exits 0"
assert_exists "$SCEN/home/.agentproto/node" "uninstall without marker: nothing removed"
assert_exists "$SCEN/home/.agentproto/bin" "uninstall without marker: bin/ kept"

new_scenario "purge"
SYS_NODE=22.19.0 run_install "$SCEN"
printf '{}\n' >"$SCEN/home/.agentproto/config.json"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall --purge-data
assert_exit 0 "uninstall --purge-data: exits 0"
assert_absent "$SCEN/home/.agentproto" "uninstall --purge-data: ~/.agentproto deleted"

new_scenario "purge-after-uninstall"
SYS_NODE=22.19.0 run_install "$SCEN"
mkdir -p "$SCEN/home/.agentproto/keychain-file"
printf '{"v":"fake-value"}\n' >"$SCEN/home/.agentproto/keychain-file/slot.json"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall
assert_exists "$SCEN/home/.agentproto/keychain-file/slot.json" "uninstall, then purge: data kept by the first run"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall
assert_exit 0 "uninstall twice: exits 0"
assert_exists "$SCEN/home/.agentproto/keychain-file/slot.json" "uninstall twice: data still kept"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall --purge-data
assert_exit 0 "uninstall, then purge: exits 0"
assert_absent "$SCEN/home/.agentproto" "uninstall, then purge: ~/.agentproto deleted"

new_scenario "purge-after-other-install"
SYS_NODE=22.19.0 run_install "$SCEN"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall
mkdir -p "$SCEN/home/.agentproto/bin"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall --purge-data
assert_fail "purge after another install: refused"
assert_exists "$SCEN/home/.agentproto" "purge after another install: nothing deleted"

new_scenario "purge-no-marker"
mkdir -p "$SCEN/home/.agentproto"
SYS_NODE=22.19.0 run_install "$SCEN" --uninstall --purge-data
assert_exists "$SCEN/home/.agentproto" "purge without any marker: nothing deleted"

new_scenario "purge-alone"
SYS_NODE=22.19.0 run_install "$SCEN" --purge-data
assert_fail "--purge-data without --uninstall: refused"

# --- node-only: Node only, no CLI/daemon/doctor, machine-readable path ---------------
new_scenario "node-only-system"
SYS_NODE=22.19.0 run_install "$SCEN" --node-only
assert_exit 0 "node-only (system node): exits 0"
assert_in "$SCEN/out.log" "already installed — keeping it" "node-only (system node): reuses the system node"
assert_not_in "$SCEN/npm.log" "npm i -g" "node-only: no CLI installed"
assert_not_in "$SCEN/agentproto.log" "daemon" "node-only: no daemon action"
assert_not_in "$SCEN/agentproto.log" "doctor" "node-only: no doctor"
assert_absent "$SCEN/home/.agentproto/.installed-by-bootstrap" "node-only (system node): no marker when nothing placed"
assert_in "$SCEN/out.log" "node: " "node-only: prints node: path"
last="$(tail -1 "$SCEN/out.log")"
case "$last" in
  "node: "/*) ok "node-only: last stdout line is machine-readable absolute node path" ;;
  *) not_ok "node-only: last stdout line is machine-readable absolute node path (got: $last)" ;;
esac

new_scenario "node-only-tarball"
FAKE_OS=Linux FAKE_ARCH=x86_64 run_install "$SCEN" --node-only
assert_exit 0 "node-only (tarball): exits 0"
assert_in "$SCEN/curl.log" "node-v$PIN-linux-x64.tar.gz" "node-only (tarball): downloads the pinned Node"
assert_in "$SCEN/out.log" "SHA-256 verified" "node-only (tarball): checksum verified"
assert_exists "$SCEN/home/.agentproto/node/bin/node" "node-only (tarball): Node in ~/.agentproto/node"
assert_exists "$SCEN/home/.agentproto/bin/node" "node-only (tarball): node linked in ~/.agentproto/bin"
assert_exists "$SCEN/home/.agentproto/bin/npm" "node-only (tarball): npm linked in ~/.agentproto/bin"
assert_exists "$SCEN/home/.agentproto/bin/npx" "node-only (tarball): npx linked in ~/.agentproto/bin"
assert_in "$SCEN/home/.bashrc" "# >>> agentproto >>>" "node-only (tarball): PATH block added"
assert_not_in "$SCEN/npm.log" "npm i -g" "node-only (tarball): no CLI installed"
assert_not_in "$SCEN/agentproto.log" "daemon" "node-only (tarball): no daemon action"
assert_not_in "$SCEN/agentproto.log" "doctor" "node-only (tarball): no doctor"
assert_exists "$SCEN/home/.agentproto/.installed-by-bootstrap" "node-only (tarball): marker written when Node was placed and no npm exists"
last="$(tail -1 "$SCEN/out.log")"
case "$last" in
  "node: $SCEN/home/.agentproto/node/bin/node") ok "node-only (tarball): last line is exact node path" ;;
  *) not_ok "node-only (tarball): last line is exact node path (got: $last)" ;;
esac

# second pass: no download
FAKE_OS=Linux FAKE_ARCH=x86_64 run_install "$SCEN" --node-only
assert_exit 0 "node-only (tarball, second pass): exits 0"
assert_not_in "$SCEN/curl.log" ".tar.gz" "node-only (tarball, second pass): Node not downloaded again"
last="$(tail -1 "$SCEN/out.log")"
case "$last" in
  "node: $SCEN/home/.agentproto/node/bin/node") ok "node-only (tarball, second pass): last line is exact node path" ;;
  *) not_ok "node-only (tarball, second pass): last line is exact node path (got: $last)" ;;
esac

# uninstall after node-only tarball: removes what this script placed
FAKE_OS=Linux FAKE_ARCH=x86_64 run_install "$SCEN" --uninstall
assert_exit 0 "node-only (tarball) then uninstall: exits 0"
assert_absent "$SCEN/home/.agentproto/node" "node-only (tarball) then uninstall: node/ removed"
assert_absent "$SCEN/home/.agentproto/bin" "node-only (tarball) then uninstall: bin/ removed"
assert_not_in "$SCEN/home/.bashrc" "agentproto" "node-only (tarball) then uninstall: PATH block removed"

# a pre-existing ~/.agentproto/npm without marker means a hand-made install: no marker
new_scenario "node-only-no-marker-when-npm-exists"
mkdir -p "$SCEN/home/.agentproto/npm"
FAKE_OS=Linux FAKE_ARCH=x86_64 run_install "$SCEN" --node-only
assert_exit 0 "node-only with pre-existing npm (no marker): exits 0"
assert_exists "$SCEN/home/.agentproto/node/bin/node" "node-only with pre-existing npm: Node installed"
assert_absent "$SCEN/home/.agentproto/.installed-by-bootstrap" "node-only with pre-existing npm (no marker): marker not written"

# conflicts
new_scenario "node-only-conflicts"
run_install "$SCEN" --node-only --app https://example.test/a.agentapp
assert_fail "node-only --app: refused"
assert_in "$SCEN/out.log" "--node-only cannot be used with --app" "node-only --app: clear message"
new_scenario "node-only-conflict-uninstall"
run_install "$SCEN" --node-only --uninstall
assert_fail "node-only --uninstall: refused"
assert_in "$SCEN/out.log" "--node-only cannot be used with --uninstall" "node-only --uninstall: clear message"

# --- summary ----------------------------------------------------------------------------
echo
if [ "$FAILURES" -gt 0 ]; then
  echo "FAILED: $FAILURES assertion(s)"
  exit 1
fi
echo "All bootstrap install.sh tests passed"
