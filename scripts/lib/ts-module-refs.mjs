// Module references of a TypeScript/JavaScript source file, read with the
// TypeScript parser (no regex). Shared by scripts/check-runtime-cycles.mjs and
// scripts/runtime-move.mjs.
//
// A reference is a string literal that names another module:
//   import / export ... from "x"        kind "import" | "export"
//   import("x")                         kind "dynamic"
//   typeof import("x") (type position)  kind "import-type"
//   vi.mock("x") and friends            kind "mock"
//   new URL("x", import.meta.url)       kind "url"
//
// For "import" and "export", `value` says whether the reference survives
// type erasure (TypeScript and esbuild drop an import whose bindings are only
// used as types, and every `import type` / `export type`). Shadowing is not
// tracked: a local that reuses an imported name counts as a use, so the
// answer errs on the side of "value".

import fs from "node:fs"
import path from "node:path"
import ts from "typescript"

export const MOCK_METHODS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"])

const CODE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/

export function isCodeFile(file) {
  return CODE_EXT_RE.test(file) && !file.endsWith(".d.ts")
}

function scriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function parse(file, text) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file))
}

function stringOf(node) {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return node
  return undefined
}

function ref(kind, lit, extra = {}) {
  // start/end cover the literal's text, quotes excluded.
  return { kind, specifier: lit.text, start: lit.getStart() + 1, end: lit.getEnd() - 1, ...extra }
}

/** Is this identifier occurrence a type-only use? */
function inTypePosition(node) {
  for (let cur = node, parent = node.parent; parent; cur = parent, parent = parent.parent) {
    if (ts.isExpressionWithTypeArguments(parent) && parent.expression === cur) {
      const clause = parent.parent
      if (!clause || !ts.isHeritageClause(clause)) return false // instantiation expression: a value
      // `class A extends B` evaluates B; `implements` and interface `extends` do not.
      return !(clause.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(clause.parent))
    }
    if (ts.isTypeNode(parent)) return true
  }
  return false
}

/** Is this identifier a reference (not a declared name, member name or key)? */
function isReference(id) {
  const p = id.parent
  if (!p) return false
  if (ts.isShorthandPropertyAssignment(p)) return true
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false
  if (ts.isQualifiedName(p) && p.right === id) return false
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false
  if (ts.isBindingElement(p) && p.propertyName === id) return false
  if (ts.isJsxAttribute(p)) return false
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false
  if ("name" in p && p.name === id && !ts.isExportSpecifier(p)) return false
  return true
}

/** Local names an import declaration binds, minus the `type`-marked ones. */
function valueBindings(decl) {
  const clause = decl.importClause
  const names = []
  if (!clause || clause.isTypeOnly) return names
  if (clause.name) names.push(clause.name.text)
  const nb = clause.namedBindings
  if (nb && ts.isNamespaceImport(nb)) names.push(nb.name.text)
  if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) if (!el.isTypeOnly) names.push(el.name.text)
  return names
}

/** Names (from `wanted`) used at least once in a value position. */
function valueUses(sf, wanted) {
  const used = new Set()
  if (wanted.size === 0) return used
  const visit = node => {
    if (ts.isImportDeclaration(node)) return
    if (ts.isExportSpecifier(node)) {
      const decl = node.parent.parent
      const local = (node.propertyName ?? node.name)
      if (!decl.moduleSpecifier && !decl.isTypeOnly && !node.isTypeOnly && wanted.has(local.text)) used.add(local.text)
      return
    }
    if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression) && wanted.has(node.expression.text)) {
      used.add(node.expression.text)
      return
    }
    if (ts.isIdentifier(node) && wanted.has(node.text) && isReference(node) && !inTypePosition(node)) used.add(node.text)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return used
}

/**
 * Every module reference in `text`.
 * @returns {Array<{kind:string, specifier:string, start:number, end:number, value?:boolean}>}
 */
export function moduleRefs(file, text) {
  const sf = parse(file, text)
  const refs = []
  const imports = []
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const lit = stringOf(node.moduleSpecifier)
      if (lit) imports.push({ node, lit })
    } else if (ts.isExportDeclaration(node)) {
      const lit = stringOf(node.moduleSpecifier)
      if (lit) {
        const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined
        const typeOnly = node.isTypeOnly || (named !== undefined && named.length > 0 && named.every(e => e.isTypeOnly))
        refs.push(ref("export", lit, { value: !typeOnly }))
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const lit = stringOf(node.moduleReference.expression)
      if (lit) refs.push(ref("import", lit, { value: !node.isTypeOnly }))
    } else if (ts.isImportTypeNode(node)) {
      const lit = ts.isLiteralTypeNode(node.argument) ? stringOf(node.argument.literal) : undefined
      if (lit) refs.push(ref("import-type", lit))
    } else if (ts.isCallExpression(node)) {
      const lit = stringOf(node.arguments[0])
      const callee = node.expression
      if (lit && callee.kind === ts.SyntaxKind.ImportKeyword) refs.push(ref("dynamic", lit))
      else if (
        lit &&
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "vi" &&
        MOCK_METHODS.has(callee.name.text)
      )
        refs.push(ref("mock", lit, { method: callee.name.text }))
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") {
      const [first, second] = node.arguments ?? []
      const lit = stringOf(first)
      if (lit && second && second.getText(sf) === "import.meta.url") refs.push(ref("url", lit))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (imports.length > 0) {
    const all = new Set(imports.flatMap(i => valueBindings(i.node)))
    const used = valueUses(sf, all)
    for (const { node, lit } of imports) {
      const sideEffectOnly = !node.importClause
      const value = sideEffectOnly || valueBindings(node).some(n => used.has(n))
      refs.push(ref("import", lit, { value }))
    }
  }
  return refs.sort((a, b) => a.start - b.start)
}

const RESOLVE_OPTIONS = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  resolveJsonModule: true,
  allowJs: true,
  allowImportingTsExtensions: true,
}

/**
 * Resolve a relative specifier the way the TypeScript compiler does
 * (`.js` -> `.ts`, directory -> index). Returns an absolute path or undefined.
 * `exists` lets a caller resolve against a planned (not yet written) tree.
 */
export function resolveRelative(fromFile, specifier, host = ts.sys) {
  if (!specifier.startsWith(".")) return undefined
  const r = ts.resolveModuleName(specifier, fromFile, RESOLVE_OPTIONS, host)
  const resolved = r.resolvedModule?.resolvedFileName
  if (resolved && !resolved.includes(`${path.sep}node_modules${path.sep}`)) return path.resolve(resolved)
  // A specifier naming a non-code file directly (json, md fixture, ...).
  const direct = path.resolve(path.dirname(fromFile), specifier)
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct
  return undefined
}

/** `new URL("x", import.meta.url)` is resolved literally, no extension mapping. */
export function resolveUrl(fromFile, specifier) {
  if (!specifier.startsWith(".")) return undefined
  const p = path.resolve(path.dirname(fromFile), specifier)
  return fs.existsSync(p) ? p : undefined
}
