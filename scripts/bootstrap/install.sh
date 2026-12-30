#!/usr/bin/env bash
# agentproto one-line bootstrap (macOS / linux): takes a machine from zero to a
# working agentproto, with no Homebrew, no sudo and no package manager.
#
#   curl -fsSL https://raw.githubusercontent.com/agentproto/ts/main/scripts/bootstrap/install.sh | bash
#   curl -fsSL .../install.sh | bash -s -- --min-node 22.19 --app <spec>
#   curl -fsSL .../install.sh | bash -s -- --node-only
#   curl -fsSL .../install.sh | bash -s -- --uninstall
#
# What it does, in order (each step prints why + the command it runs):
#   1. Node: reuses a system Node >= --min-node (default 22.19); otherwise puts
#      a pinned Node LTS ($NODE_VERSION) from nodejs.org in ~/.agentproto/node.
#      The tarball's SHA-256 is checked against SHASUMS256.txt of the SAME
#      version, so this catches a corrupted or truncated download. It does NOT
#      protect against a compromised nodejs.org (the checksum file comes from
#      the same origin). The npm of THAT Node installs global packages in
#      ~/.agentproto/npm, whose bin is on PATH. Your ~/.npmrc is not touched,
#      and a prefix set there still wins.
#   2. CLI: npm i -g --prefix ~/.agentproto/npm @agentproto/cli (or
#      $AGENTPROTO_CLI_SPEC: an npm spec such as @agentproto/cli@<version>, a .tgz path or a URL), linked into
#      ~/.agentproto/bin, which a marked block puts on PATH in your shell
#      profiles (# >>> agentproto >>> ... # <<< agentproto <<<).
#   3. Daemon: macOS = launchd service (`agentproto daemon install`); Linux =
#      `agentproto daemon install` (systemd --user when a session exists,
#      otherwise a detached process with a pidfile). Then waits for
#      GET http://127.0.0.1:<port>/health (default port 18790).
#   4. Optional: --app <spec> runs `agentproto app install <spec>`.
#
# --node-only stops after step 1: it installs/reuses Node, links node/npm/npx
# into ~/.agentproto/bin, adds the PATH block, and prints
# `node: <absolute path>` on stdout. No CLI, no daemon, no doctor.
#
# Safe to run twice: Node is not downloaded again, a healthy daemon is left
# alone, the PATH block is never duplicated. Every failure prints why + the
# manual command, never a bare exit.
#
# Options:
#   --min-node <v>      minimum Node version to accept (default 22.19)
#   --node-only         install/reuse Node only, then stop (prints `node: <path>`)
#   --app <spec>        also run `agentproto app install <spec>`
#   --app-sha256 <hex>  checksum passed to `app install --sha256`
#   --force             reinstall the CLI even if the installed version is current
#                       (or AGENTPROTO_FORCE=1)
#   --no-doctor         skip the closing `agentproto doctor` summary
#   --uninstall         stop + remove the daemon service, ~/.agentproto/{node,npm,bin}
#                       and the PATH block; only if this script installed them
#                       (marker ~/.agentproto/.installed-by-bootstrap)
#   --purge-data        with --uninstall: ALSO delete all of ~/.agentproto
#                       (config, logs, data, keys stored there). Never done
#                       otherwise. Also works after an earlier plain --uninstall.
#   -h, --help          this text
#
# Environment: AGENTPROTO_CLI_SPEC (package spec to install instead of
# @agentproto/cli), AGENTPROTO_HEALTH_WAIT (seconds to wait for /health, 30).
set -euo pipefail

NODE_VERSION="22.24.0" # pinned Node 22 LTS (exact version, never "latest")
NODE_DIST="https://nodejs.org/dist"
DEFAULT_MIN_NODE="22.19"

BLOCK_BEGIN="# >>> agentproto >>>"
BLOCK_END="# <<< agentproto <<<"

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
info() { printf '==> %s\n' "$1"; }
warn() { printf '!!  %s\n' "$1" >&2; }
die() {
  warn "$1"
  printf '\nFix it by hand, then re-run this script:\n  %s\n' "$2" >&2
  exit 1
}
command_exists() { command -v "$1" >/dev/null 2>&1; }

STEP_KEY=""
STEP_START=0
# step <key> <why> [command shown to the user]
step() {
  step_done
  STEP_KEY="$1"
  STEP_START=$SECONDS
  info "$2"
  if [ -n "${3:-}" ]; then printf '    $ %s\n' "$3"; fi
}
step_done() {
  if [ -n "$STEP_KEY" ]; then
    printf '    TIMING %s=%ss\n' "$STEP_KEY" "$((SECONDS - STEP_START))"
    STEP_KEY=""
  fi
}

usage() {
  cat <<'USAGE'
install.sh [--force] [--no-doctor] [--min-node <v>] [--node-only] [--app <spec> [--app-sha256 <hex>]] | --uninstall [--purge-data]
  --min-node <v>      minimum Node version to accept (default 22.19)
  --node-only         install/reuse Node only, then stop (prints `node: <path>`)
  --app <spec>        also run `agentproto app install <spec>`
  --app-sha256 <hex>  checksum passed to `app install --sha256`
  --force             reinstall the CLI even if it is already current
  --no-doctor         skip the closing `agentproto doctor` (a caller that sets up the
                      rest itself runs its own check afterwards)
  --uninstall         remove the service, ~/.agentproto/{node,npm,bin} and the PATH block
                      (only if this script installed them)
  --purge-data        with --uninstall: also delete all of ~/.agentproto
Env: AGENTPROTO_CLI_SPEC, AGENTPROTO_HEALTH_WAIT
USAGE
}

# --- helpers ------------------------------------------------------------------
sha256_of() {
  if command_exists sha256sum; then sha256sum "$1" | cut -d' ' -f1
  elif command_exists shasum; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "Neither sha256sum nor shasum is available to verify the download." \
    "Install coreutils (sha256sum) or perl (shasum), then re-run this script."; fi
}

# major.minor of a version string ("v22.24.0" / "22.19.0" -> "22.24" / "22.19").
mm_of() { printf '%s' "$1" | sed 's/^v//' | cut -d. -f1,2; }

# have >= floor on major.minor strings. `sort -V` ranks "22.19.0" above "22.19",
# so both sides are normalized to major.minor first (#2057).
version_ge() {
  local lower
  lower="$(printf '%s\n' "$1" "$2" | sort -V | head -1)"
  [ "$lower" = "$2" ]
}

node_ok() {
  command_exists node || return 1
  local have
  have="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1,2)"
  [ -n "$have" ] && version_ge "$have" "$MIN_MM"
}

add_path_block() {
  local f="$1"
  if grep -Fq "$BLOCK_BEGIN" "$f" 2>/dev/null; then return 0; fi
  touch "$f"
  printf '\n%s\nexport PATH="$HOME/.agentproto/bin:$HOME/.agentproto/npm/bin:$PATH"\n%s\n' "$BLOCK_BEGIN" "$BLOCK_END" >>"$f"
  printf '    PATH block added to %s\n' "$f"
}

remove_path_block() {
  local f="$1" tmp
  [ -f "$f" ] || return 0
  grep -Fq "$BLOCK_BEGIN" "$f" 2>/dev/null || return 0
  tmp="$f.agentproto-tmp.$$"
  awk -v b="$BLOCK_BEGIN" -v e="$BLOCK_END" '$0==b{skip=1;next} $0==e{skip=0;next} !skip{print}' "$f" >"$tmp"
  cat "$tmp" >"$f" # keep the file's mode/ownership/symlink
  rm -f "$tmp"
  printf '    PATH block removed from %s\n' "$f"
}

# Profile files to manage. zsh: .zprofile + .zshrc (a GUI app not launched from
# a shell only sees .zprofile-era PATH on macOS). bash: .bashrc + .profile
# (+ .bash_profile only if it already exists, since it shadows .profile).
profile_files() {
  local shell_name want_zsh=0 want_bash=0
  shell_name="$(basename "${SHELL:-}")"
  if [ "$OS_ID" = "macos" ]; then want_zsh=1; else want_bash=1; fi
  [ "$shell_name" = "zsh" ] && want_zsh=1
  [ "$shell_name" = "bash" ] && want_bash=1
  [ -f "$HOME/.zshrc" ] && want_zsh=1
  [ -f "$HOME/.bashrc" ] && want_bash=1
  if [ "$want_zsh" = 1 ]; then printf '%s\n' "$HOME/.zprofile" "$HOME/.zshrc"; fi
  if [ "$want_bash" = 1 ]; then
    printf '%s\n' "$HOME/.bashrc" "$HOME/.profile"
    if [ -f "$HOME/.bash_profile" ]; then printf '%s\n' "$HOME/.bash_profile"; fi
  fi
}

health_port() {
  local p=""
  if [ -f "$AP/config.json" ] && command_exists node; then
    p="$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((c.daemon&&c.daemon.port)||""))}catch{}' "$AP/config.json" 2>/dev/null || true)"
  fi
  case "$p" in '' | *[!0-9]*) p=18790 ;; esac
  printf '%s' "$p"
}
health_ok() { curl -fsS --max-time 2 "http://127.0.0.1:$1/health" >/dev/null 2>&1; }
wait_health() {
  local n="${AGENTPROTO_HEALTH_WAIT:-30}"
  for _ in $(seq 1 "$n"); do
    health_ok "$1" && return 0
    sleep 1
  done
  return 1
}

# --- uninstall ----------------------------------------------------------------
purge_data() {
  step purge "Deleting ALL agentproto data (--purge-data): config, logs, state, stored keys" "rm -rf ~/.agentproto"
  case "$AP" in
    "" | "/" | "$HOME") die "Refusing to purge '$AP'." "Remove the directory by hand." ;;
  esac
  rm -rf "$AP"
  info "Keys kept in the OS key store (macOS Keychain, libsecret) are not in this directory: remove their 'agentproto' entries there."
}

do_uninstall() {
  bold "agentproto bootstrap — uninstall"
  if [ ! -f "$MARKER" ] && [ -f "$KEPT_MARKER" ]; then
    # A previous --uninstall removed the runtime and kept the data.
    if [ "$PURGE" = 0 ]; then
      info "Already uninstalled. Your data is still in $AP: add --purge-data to delete it."
      return 0
    fi
    if command_exists agentproto || [ -e "$AP/node" ] || [ -e "$AP/npm" ] || [ -e "$AP/bin" ]; then
      die "agentproto was installed again by other means, so its data is not deleted." \
        "Uninstall that copy first, then re-run with --uninstall --purge-data."
    fi
    purge_data
    step_done
    bold "agentproto data removed."
    return 0
  fi
  if [ ! -f "$MARKER" ]; then
    info "No $MARKER: this machine was not set up by the bootstrap script, so nothing is removed."
    info "(Nothing under ~/.agentproto is ever deleted without that marker.)"
    if [ "$PURGE" = 1 ]; then warn "--purge-data ignored: without the marker it would delete data this script never created."; fi
    return 0
  fi
  PATH="$AP/node/bin:$AP/bin:$PATH"
  export PATH
  step uninstall-daemon "Stopping and removing the background service" "agentproto daemon uninstall"
  if [ -x "$AP/bin/agentproto" ]; then
    "$AP/bin/agentproto" daemon uninstall || warn "daemon uninstall reported an error — check: agentproto daemon status"
  else
    warn "agentproto binary not found, skipping daemon uninstall"
  fi
  step uninstall-files "Removing the installed runtime (node, npm packages, bin links) — your config and data stay" "rm -rf ~/.agentproto/{node,npm,bin}"
  rm -rf "${AP:?}/node" "${AP:?}/npm" "${AP:?}/bin"
  local f
  while IFS= read -r f; do remove_path_block "$f"; done < <(
    printf '%s\n' "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile" "$HOME/.bash_profile"
  )
  rm -f "$MARKER" "$AP/.cli-spec-sha256"
  if [ "$PURGE" = 1 ]; then
    purge_data
  else
    : >"$KEPT_MARKER"
    info "Kept $AP (config, data, logs, stored keys). Re-run with --uninstall --purge-data to delete it too."
  fi
  step_done
  bold "agentproto removed."
}

# --- install steps ------------------------------------------------------------
install_node_tarball() {
  if [ "$OS_ID" = "linux" ]; then
    if [ -f /etc/alpine-release ] || { command_exists ldd && ldd --version 2>&1 | grep -qi musl; }; then
      die "This Linux uses musl libc (Alpine): the official Node.js binaries are glibc-only." \
        "Install Node >= $MIN_NODE with your package manager (apk add nodejs npm), then re-run this script."
    fi
  fi
  if ! version_ge "$(mm_of "$NODE_VERSION")" "$MIN_MM"; then
    die "The pinned Node $NODE_VERSION is older than --min-node $MIN_NODE." \
      "Install Node >= $MIN_NODE from https://nodejs.org/, then re-run this script."
  fi
  local file="node-v$NODE_VERSION-$NODE_PLAT.tar.gz"
  step node "Node >= $MIN_NODE not found — installing Node $NODE_VERSION LTS into ~/.agentproto/node (no sudo, no Homebrew)" \
    "curl -fsSL $NODE_DIST/v$NODE_VERSION/$file"
  mkdir -p "$AP"
  TMP_DIR="$(mktemp -d "$AP/.tmp-XXXXXX")"
  curl -fsSL --retry 3 -o "$TMP_DIR/SHASUMS256.txt" "$NODE_DIST/v$NODE_VERSION/SHASUMS256.txt" ||
    die "Could not download $NODE_DIST/v$NODE_VERSION/SHASUMS256.txt." \
      "Check your network/proxy, or install Node from https://nodejs.org/ and re-run."
  curl -fsSL --retry 3 -o "$TMP_DIR/$file" "$NODE_DIST/v$NODE_VERSION/$file" ||
    die "Could not download $NODE_DIST/v$NODE_VERSION/$file." \
      "Check your network/proxy, or install Node from https://nodejs.org/ and re-run."
  local expected actual
  expected="$(awk -v f="$file" '$2==f{print $1}' "$TMP_DIR/SHASUMS256.txt")"
  [ -n "$expected" ] || die "SHASUMS256.txt has no entry for $file." \
    "Install Node from https://nodejs.org/ and re-run this script."
  actual="$(sha256_of "$TMP_DIR/$file")"
  if [ "$expected" != "$actual" ]; then
    die "SHA-256 mismatch for $file (expected $expected, got $actual) — nothing was installed." \
      "Re-run to download again; if it persists, install Node from https://nodejs.org/."
  fi
  info "SHA-256 verified ($actual)"
  tar -xzf "$TMP_DIR/$file" -C "$TMP_DIR" || die "Could not extract $file." \
    "Check free disk space, then re-run this script."
  [ -x "$TMP_DIR/node-v$NODE_VERSION-$NODE_PLAT/bin/node" ] || die "The archive has no bin/node." \
    "Install Node from https://nodejs.org/ and re-run this script."
  rm -rf "$AP/node"
  mv "$TMP_DIR/node-v$NODE_VERSION-$NODE_PLAT" "$AP/node"
  printf '%s\n' "$NODE_VERSION" >"$AP/node/VERSION"
  rm -rf "$TMP_DIR"
  TMP_DIR=""
  PATH="$AP/node/bin:$PATH"
  export PATH
}

ensure_node() {
  if [ -d "$AP/node/bin" ]; then
    PATH="$AP/node/bin:$PATH"
    export PATH
  fi
  if node_ok; then
    step node "Node $(node -v) already installed — keeping it (nothing to download)"
  else
    if command_exists node; then info "Node $(node -v) is too old (need >= $MIN_NODE)"; fi
    install_node_tarball
  fi
  node_ok || die "Node >= $MIN_NODE is still not usable after install." \
    "Install Node from https://nodejs.org/, then re-run this script."
  set_npm_prefix
  info "Node $(node -v) ready"
}

# Left alone, the npm of our own Node puts `npm i -g` commands in
# ~/.agentproto/node/bin: not on PATH, and deleted when Node is replaced. Point
# it at the prefix the CLI uses, through npm's built-in config file, the one
# meant for whoever ships npm. It lives in our copy of Node and goes with it.
set_npm_prefix() {
  local npm_dir="$AP/node/lib/node_modules/npm"
  [ -d "$npm_dir" ] || return 0
  printf 'prefix=${HOME}/.agentproto/npm\n' >"$npm_dir/npmrc"
}

# Version of the CLI already installed in the prefix ("" when none).
installed_cli_version() {
  local pj="$AP/npm/lib/node_modules/@agentproto/cli/package.json"
  [ -x "$AP/npm/bin/agentproto" ] && [ -f "$pj" ] || return 0
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pj" | head -1
}

# Why the CLI install can be skipped ("" = it cannot). One cheap check, no npm i:
#   default spec   -> installed version == `npm view @agentproto/cli version`
#   local .tgz     -> SHA-256 of the file == the one remembered at install time
#   anything else (URL, dist-tag, range) is always reinstalled.
cli_skip_reason() {
  local spec="$1" have want
  [ "${FORCE:-0}" = 1 ] && return 0
  have="$(installed_cli_version)"
  [ -n "$have" ] || return 0
  if [ "$spec" = "@agentproto/cli" ]; then
    want="$(npm view @agentproto/cli version 2>/dev/null | tail -1 || true)"
    if [ -n "$want" ] && [ "$want" = "$have" ]; then printf 'version %s is already the latest' "$have"; fi
  elif [ -f "$spec" ] && [ -f "$AP/.cli-spec-sha256" ]; then
    want="$(sha256_of "$spec")"
    if [ "$want" = "$(cat "$AP/.cli-spec-sha256")" ]; then printf 'version %s was installed from this same file' "$have"; fi
  fi
}

install_cli() {
  local spec="${AGENTPROTO_CLI_SPEC:-@agentproto/cli}" skip
  skip="$(cli_skip_reason "$spec")"
  if [ -n "$skip" ]; then
    step cli "agentproto CLI already installed ($skip) — nothing to install (--force to reinstall)"
  else
    step cli "Installing the agentproto CLI into ~/.agentproto/npm (user-owned, no sudo, npmrc untouched)" \
      "npm i -g --prefix \"\$HOME/.agentproto/npm\" $spec"
  fi
  mkdir -p "$AP/npm" "$AP/bin"
  if [ -z "$skip" ]; then
    npm i -g --prefix "$AP/npm" "$spec" || die \
      "npm i -g --prefix $AP/npm $spec failed." \
      "Run it by hand to see the full npm error: npm i -g --prefix \"\$HOME/.agentproto/npm\" $spec"
    if [ -f "$spec" ]; then sha256_of "$spec" >"$AP/.cli-spec-sha256"; else rm -f "$AP/.cli-spec-sha256"; fi
  fi
  local f
  for f in "$AP"/npm/bin/*; do
    if [ -e "$f" ] || [ -L "$f" ]; then ln -sf "$f" "$AP/bin/$(basename "$f")"; fi
  done
  if [ -x "$AP/node/bin/node" ]; then
    ln -sf "$AP/node/bin/node" "$AP/bin/node"
    ln -sf "$AP/node/bin/npm" "$AP/bin/npm"
    ln -sf "$AP/node/bin/npx" "$AP/bin/npx"
  fi
  PATH="$AP/bin:$PATH"
  export PATH
  [ -x "$AP/bin/agentproto" ] || die "The agentproto binary is missing after install." \
    "Reinstall by hand: npm i -g --prefix \"\$HOME/.agentproto/npm\" $spec"
  "$AP/bin/agentproto" --version || die "agentproto --version failed after install." \
    "Reinstall by hand: npm i -g --prefix \"\$HOME/.agentproto/npm\" $spec"
  : >"$MARKER"
  rm -f "$KEPT_MARKER"
}

setup_path() {
  step path "Putting ~/.agentproto/bin and ~/.agentproto/npm/bin on PATH for new terminals (marked block, never duplicated)" \
    "append '$BLOCK_BEGIN … $BLOCK_END' to your shell profiles"
  local f
  while IFS= read -r f; do add_path_block "$f"; done < <(profile_files)
}

find_claude_dir() {
  local c
  c="$(command -v claude 2>/dev/null || true)"
  case "$c" in /*) dirname "$c"; return 0 ;; esac # a bare name = alias/function, no usable dir
  for c in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude"; do
    if [ -x "$c" ]; then dirname "$c"; return 0; fi
  done
  return 1
}

ensure_daemon() {
  local port claude_dir=""
  port="$(health_port)"
  if health_ok "$port"; then
    step daemon "Daemon already healthy on port $port — leaving it alone"
    return 0
  fi
  # The service captures the PATH of this invocation: put the prefix Node first
  # (launchd then runs that exact Node by absolute path) and the dir of `claude`
  # so the daemon can launch the coding agent. A daemon started by launchd does
  # not read your shell profile.
  if claude_dir="$(find_claude_dir)"; then
    info "Found claude in $claude_dir — adding it to the daemon PATH"
    PATH="$claude_dir:$PATH"
  else
    info "claude not found on this machine: install Claude Code first, then re-run this script (or: agentproto daemon install) so the daemon PATH includes it"
  fi
  PATH="$AP/bin:$AP/npm/bin:$PATH" # npm/bin: harness CLIs installed later (codex, claude)
  if [ -d "$AP/node/bin" ]; then PATH="$AP/node/bin:$PATH"; fi
  export PATH
  if [ "$OS_ID" = "macos" ]; then
    step daemon "Installing + starting the daemon as a launchd service (runs on login, restarts on crash)" "agentproto daemon install"
    agentproto daemon install || die "agentproto daemon install failed." \
      "Run it by hand: agentproto daemon install   (or in a terminal: agentproto serve)"
  else
    step daemon "Installing + starting the daemon (systemd --user when available, otherwise a detached process with a pidfile)" "agentproto daemon install"
    agentproto daemon install || die "agentproto daemon install failed." \
      "Run it by hand: agentproto daemon install   (or in a terminal: agentproto serve)"
  fi
  port="$(health_port)"
  info "Waiting for http://127.0.0.1:$port/health"
  wait_health "$port" || die "The daemon did not answer on http://127.0.0.1:$port/health." \
    "Check: agentproto daemon status ; agentproto daemon logs ; is port $port used by something else?"
  info "Daemon healthy"
}

install_app() {
  [ -n "$APP_SPEC" ] || return 0
  step app "Installing the app $APP_SPEC" "agentproto app install $APP_SPEC${APP_SHA:+ --sha256 $APP_SHA}"
  if [ -n "$APP_SHA" ]; then
    agentproto app install "$APP_SPEC" --sha256 "$APP_SHA" || die "agentproto app install failed." \
      "Run it by hand: agentproto app install $APP_SPEC --sha256 $APP_SHA"
  else
    agentproto app install "$APP_SPEC" || die "agentproto app install failed." \
      "Run it by hand: agentproto app install $APP_SPEC"
  fi
}

main() {
  MIN_NODE="$DEFAULT_MIN_NODE"
  APP_SPEC=""
  APP_SHA=""
  UNINSTALL=0
  NODE_ONLY=0
  FORCE="${AGENTPROTO_FORCE:-0}"
  PURGE=0
  NO_DOCTOR=0
  TMP_DIR=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --min-node) [ $# -ge 2 ] || die "--min-node needs a version." "install.sh --min-node 22.19"; MIN_NODE="$2"; shift 2 ;;
      --min-node=*) MIN_NODE="${1#*=}"; shift ;;
      --node-only) NODE_ONLY=1; shift ;;
      --app) [ $# -ge 2 ] || die "--app needs a spec." "install.sh --app <dir|url|file|appId>"; APP_SPEC="$2"; shift 2 ;;
      --app=*) APP_SPEC="${1#*=}"; shift ;;
      --app-sha256) [ $# -ge 2 ] || die "--app-sha256 needs a hex digest." "install.sh --app <spec> --app-sha256 <hex>"; APP_SHA="$2"; shift 2 ;;
      --app-sha256=*) APP_SHA="${1#*=}"; shift ;;
      --force) FORCE=1; shift ;;
      --no-doctor) NO_DOCTOR=1; shift ;;
      --uninstall) UNINSTALL=1; shift ;;
      --purge-data) PURGE=1; shift ;;
      -h | --help) usage; return 0 ;;
      *) die "Unknown option: $1" "install.sh --help" ;;
    esac
  done
  if [ "$NODE_ONLY" = 1 ] && [ -n "$APP_SPEC" ]; then
    die "--node-only cannot be used with --app." "install.sh --node-only"
  fi
  if [ "$NODE_ONLY" = 1 ] && [ "$UNINSTALL" = 1 ]; then
    die "--node-only cannot be used with --uninstall." "install.sh --node-only"
  fi
  MIN_MM="$(mm_of "$MIN_NODE")"
  case "$MIN_NODE" in
    [0-9]*) ;;
    *) die "Invalid --min-node: $MIN_NODE" "install.sh --min-node 22.19" ;;
  esac
  printf '%s' "$MIN_NODE" | grep -Eq '^[0-9]+(\.[0-9]+){0,2}$' || die "Invalid --min-node: $MIN_NODE" "install.sh --min-node 22.19"
  case "$MIN_MM" in '' | *[!0-9.]*) die "Invalid --min-node: $MIN_NODE" "install.sh --min-node 22.19" ;; esac
  [ -n "${HOME:-}" ] || die "HOME is not set." "Run the script from a normal user shell."
  AP="$HOME/.agentproto"
  MARKER="$AP/.installed-by-bootstrap"
  KEPT_MARKER="$AP/.data-kept-by-bootstrap"
  trap 'step_done; [ -n "${TMP_DIR:-}" ] && rm -rf "$TMP_DIR"; true' EXIT

  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Darwin) OS_ID="macos"; NODE_OS="darwin" ;;
    Linux) OS_ID="linux"; NODE_OS="linux" ;;
    *)
      die "Unsupported OS: $os (this script handles macOS and linux)." \
        "On Windows, use install.ps1: irm https://raw.githubusercontent.com/agentproto/ts/main/scripts/bootstrap/install.ps1 | iex"
      ;;
  esac
  case "$arch" in
    x86_64 | amd64) NODE_ARCH="x64" ;;
    arm64 | aarch64) NODE_ARCH="arm64" ;;
    *) die "Unsupported architecture: $arch." "agentproto runs on x64 and arm64 mac/linux machines." ;;
  esac
  NODE_PLAT="$NODE_OS-$NODE_ARCH"

  if [ "$UNINSTALL" = 1 ]; then
    do_uninstall
    return 0
  fi
  if [ "$PURGE" = 1 ]; then die "--purge-data only makes sense with --uninstall." "install.sh --uninstall --purge-data"; fi

  bold "agentproto bootstrap — $OS_ID / $arch"
  command_exists curl || die "curl is required." "Install curl, then re-run this script."
  ensure_node
  if [ "$NODE_ONLY" = 1 ]; then
    mkdir -p "$AP/bin"
    if [ -x "$AP/node/bin/node" ]; then
      ln -sf "$AP/node/bin/node" "$AP/bin/node"
      ln -sf "$AP/node/bin/npm" "$AP/bin/npm"
      ln -sf "$AP/node/bin/npx" "$AP/bin/npx"
    fi
    if [ -d "$AP/node" ] && [ ! -e "$AP/npm" ]; then
      : >"$MARKER"
      rm -f "$KEPT_MARKER"
    fi
    setup_path
    step_done
    command -v node >/dev/null 2>&1 || die "node is not on PATH after install." "Install Node from https://nodejs.org/, then re-run this script."
    printf 'node: %s\n' "$(command -v node)"
    return 0
  fi
  install_cli
  setup_path
  ensure_daemon
  install_app

  if [ "$NO_DOCTOR" = 0 ]; then
    step doctor "Health summary" "agentproto doctor"
    agentproto doctor || true
    step_done
  fi
  bold ""
  bold "Done. Open a new terminal (or: export PATH=\"\$HOME/.agentproto/bin:\$HOME/.agentproto/npm/bin:\$PATH\"), then:"
  bold "  agentproto onboard"
}

main "$@"
