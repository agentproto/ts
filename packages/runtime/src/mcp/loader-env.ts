/**
 * Variables that change the code that runs: what a runtime or a launcher loads or fetches, what the command resolves to, and where
 * their configuration is read from. A trailing `*` is a prefix; case is ignored.
 */
export const LOADER_ENV_NAMES: readonly string[] = [
  // what the command resolves to, the linker, the shells
  "PATH", "PATHEXT", "COMSPEC", "LD_*", "DYLD_*", "BASH_ENV", "ENV", "BASH_FUNC_*", "SHELLOPTS", "BASHOPTS", "PS4",
  // node and its package launchers
  "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_REPL_EXTERNAL_MODULE", "OPENSSL_CONF", "OPENSSL_MODULES",
  "NPM_CONFIG_*", "PNPM_CONFIG_*", "COREPACK_*", "YARN_*", "BUN_*", "DENO_DIR",
  // python and its package launchers
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PYTHONUSERBASE", "PYTHONPYCACHEPREFIX", "PYTHONPLATLIBDIR", "PYTHONEXECUTABLE",
  "PYTHONWARNINGS", "PIP_*", "PIPX_*", "UV_*", "VIRTUAL_ENV", "CONDA_PREFIX",
  // java, ruby, perl, .net, go
  "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "JAVA_OPTS", "JAVA_HOME", "CLASSPATH", "MAVEN_OPTS", "GRADLE_OPTS",
  "RUBYOPT", "RUBYLIB", "GEM_HOME", "GEM_PATH", "BUNDLE_*", "PERL5OPT", "PERL5LIB", "PERLLIB", "PERL5DB",
  "DOTNET_STARTUP_HOOKS", "GOFLAGS", "GOPROXY",
  // git
  "GIT_SSH*", "GIT_CONFIG*", "GIT_EXEC_PATH", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "GIT_ASKPASS", "GIT_EDITOR", "GIT_TEMPLATE_DIR", "SSH_ASKPASS",
  // where the configuration of the above is read from
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ZDOTDIR", "DOCKER_CONFIG",
]
/** Under one of those prefixes, but a plain setting. */
const PLAIN_ENV_NAMES: readonly string[] = ["UV_THREADPOOL_SIZE"]
export const isLoaderEnv = (name: string): boolean => {
  const n = name.toUpperCase()
  return !PLAIN_ENV_NAMES.includes(n) && LOADER_ENV_NAMES.some(l => (l.endsWith("*") ? n.startsWith(l.slice(0, -1)) : n === l))
}

/** What a listing says of an environment: the names, and those among them that change what runs. No value. */
export function envNotes(env: Record<string, string> | undefined): { envNames?: string[]; loaderEnv?: string[] } {
  const envNames = Object.keys(env ?? {}).sort()
  const loaderEnv = envNames.filter(isLoaderEnv)
  return { ...(envNames.length ? { envNames } : {}), ...(loaderEnv.length ? { loaderEnv } : {}) }
}
