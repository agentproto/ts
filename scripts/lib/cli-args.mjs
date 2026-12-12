// Shared argument parser for the scripts in this folder. Replaces the
// per-script `argv.indexOf(flag)` helpers.
//
// spec: { <flag name without dashes>: { type, default?, alias? } }
//   type: 'boolean' | 'string' | 'list' (comma separated) | 'int'
// Accepts `--flag value` and `--flag=value`. An unknown flag, a missing value
// or a non-integer `int` throws. Booleans take no value. Result keys are the
// spec keys (kebab-case kept, e.g. `result['sleep-ms']`); an unset 'string'
// or 'int' is null, an unset 'list' is null, an unset boolean is false.
// `positionals` collects everything that is not a flag.

function splitList(value) {
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

export function parseCliArgs(argv, spec) {
  const byFlag = new Map()
  const out = { positionals: [] }
  for (const [key, def] of Object.entries(spec)) {
    byFlag.set(`--${key}`, key)
    if (def.alias) byFlag.set(def.alias, key)
    out[key] = def.default !== undefined ? def.default : def.type === 'boolean' ? false : null
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-') || a === '-') {
      out.positionals.push(a)
      continue
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const flag = eq >= 0 ? a.slice(0, eq) : a
    const key = byFlag.get(flag)
    if (!key) throw new Error(`unknown argument: ${a}`)
    const { type } = spec[key]
    if (type === 'boolean') {
      if (eq >= 0) throw new Error(`${flag} takes no value`)
      out[key] = true
      continue
    }
    let raw
    if (eq >= 0) raw = a.slice(eq + 1)
    else {
      i++
      if (i >= argv.length) throw new Error(`${flag} needs a value`)
      raw = argv[i]
    }
    if (type === 'list') out[key] = splitList(raw)
    else if (type === 'int') {
      if (!/^-?\d+$/.test(raw.trim())) throw new Error(`${flag} needs an integer, got "${raw}"`)
      out[key] = Number.parseInt(raw, 10)
    } else out[key] = raw
  }
  return out
}
