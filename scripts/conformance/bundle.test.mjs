import assert from "node:assert/strict"
import { test } from "node:test"

import { missingEntry } from "./bundle.mjs"

const has = (...files) => (file) => files.includes(file)

const built = {
  main: "dist/index.mjs",
  exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.mjs" }, "./package.json": "./package.json" },
}
const sources = {
  main: "src/index.js",
  types: "src/index.d.ts",
  exports: { ".": { types: "./src/index.d.ts", import: "./src/index.js" }, "./package.json": "./package.json" },
}

test("a package to build that was not built is an error", () => {
  assert.match(missingEntry(built, has("package.json")), /no dist\//)
  assert.match(missingEntry({ main: "./dist/index.mjs" }, has()), /no dist\//)
  assert.equal(missingEntry(built, has("package.json", "dist")), null)
})

test("a package shipped as sources is accepted without dist/", () => {
  assert.equal(missingEntry(sources, has("package.json", "src/index.js", "src/index.d.ts")), null)
})

test("a package shipped as sources whose entry file is absent is an error", () => {
  assert.match(missingEntry(sources, has("package.json", "src/index.d.ts")), /no src\/index\.js/)
})
