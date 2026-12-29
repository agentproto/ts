# @agentproto/metric-source

## 0.2.10

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/manifest@0.6.0
  - @agentproto/collection@0.3.7
  - @agentproto/routine@1.1.2

## 0.2.9

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/collection@0.3.6
  - @agentproto/driver@0.6.2
  - @agentproto/routine@1.1.1
  - @agentproto/tool@0.9.4
  - @agentproto/manifest@0.5.0

## 0.2.8

### Patch Changes

- Updated dependencies [c87d68b]
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 0.2.7

### Patch Changes

- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0

## 0.2.6

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
- Updated dependencies [7e75691]
  - @agentproto/driver@0.5.0
  - @agentproto/routine@1.1.0
  - @agentproto/collection@0.3.5
  - @agentproto/manifest@0.4.1
  - @agentproto/tool@0.9.2

## 0.2.5

### Patch Changes

- Updated dependencies [878e09b]
- Updated dependencies [a11aa6f]
- Updated dependencies [c2bcc0c]
- Updated dependencies [3decd41]
  - @agentproto/driver@0.4.9
  - @agentproto/routine@1.0.5

## 0.2.4

### Patch Changes

- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/collection@0.3.4
  - @agentproto/manifest@0.4.0
  - @agentproto/routine@1.0.4
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.2.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/collection@0.3.3
  - @agentproto/driver@0.4.7
  - @agentproto/manifest@0.3.3
  - @agentproto/routine@1.0.3

## 0.2.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/collection@0.3.2
  - @agentproto/driver@0.4.6
  - @agentproto/manifest@0.3.2
  - @agentproto/routine@1.0.2
  - @agentproto/tool@0.8.2

## 0.2.1

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/manifest@0.3.1
  - @agentproto/collection@0.3.1
  - @agentproto/driver@0.4.5
  - @agentproto/routine@1.0.1
  - @agentproto/tool@0.8.1

## 0.2.0

### Minor Changes

- da79225: Add `collectionSpec` / `collectionVerbs` to `@agentproto/collection`, add `toFrontmatter` to `toolSpec` in `@agentproto/tool` so snake_case frontmatter keys and Zod IO schemas survive round-trips, and introduce `@agentproto/metric-source` with `defineMetricSource` and a bijective TypeScript <-> Markdown manifest converter verified against all four real AIP parsers.

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/collection@0.3.0
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4
