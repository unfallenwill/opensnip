# OpenSnip

> Cut large OpenAPI specs down to exactly what you need.

OpenSnip tree-shakes a full OpenAPI 3.0/3.1 document into a **minimal but still valid** spec containing only the operations you select — plus every component they transitively depend on. It guarantees the output has **no dangling internal `$ref`**.

## Install

```bash
npx @unfallenwill/opensnip openapi.json --operation createVideo -o video-api.json
```

or install globally (provides the `opensnip` command):

```bash
npm install -g @unfallenwill/opensnip
```

## CLI

```bash
opensnip <input> [selectors] [options]
cat openapi.json | opensnip [selectors]            # stdin → stdout
```

### Selectors (repeatable; OR'd together)

| Flag | Example | Matches |
| --- | --- | --- |
| `--operation <id>` | `--operation createVideo` | `operationId` (exact) |
| `--tag <tag>` | `--tag video` | any operation with that tag |
| `--path <pattern>` | `--path "/videos/**"` | path-template glob |
| `--endpoint "M /p"` | `--endpoint "POST /videos"` | exact method + path |

### Excludes (subtracted from the selection)

`--exclude-operation`, `--exclude-tag`, `--exclude-path`. Pass only excludes to keep everything except the excluded.

### Output & behavior

| Flag | Effect |
| --- | --- |
| `-o, --output <file>` | write to file (default: stdout) |
| `--format json\|yaml` | default: preserve the input format |
| `--pretty` | pretty-print JSON |
| `--dry-run` | print a stats report only, no spec |
| `--validate` | validate the output with swagger-parser |

```bash
opensnip api.yaml --tag video --dry-run
```

```
Selected:
  operations: 5  (matched 5, excluded 0)
  paths:      3/80
Components kept (after/before):
  schemas:         14/46
  ...
Refs:  37 internal, 0 external
Bytes: 102819 → 12044 (-88%)
```

### Exit codes

`0` success · `1` runtime/validation error · `2` usage error (no selector) · `3` selection matched nothing.

## Library

The core is a pure, synchronous, zero-dependency function:

```ts
import { snip } from "@unfallenwill/opensnip";

const { document, stats } = snip(spec, {
  operations: ["createVideo", "getVideo"],
  tags: ["video"],
  paths: ["/videos/**"],
  endpoints: [{ method: "POST", path: "/videos" }],
  exclude: { tags: ["internal"] },
});
```

`snip` never mutates the input. It throws `SnipUsageError` (empty selector), `SnipSelectionError` (zero match), or `DanglingRefError` (should never happen for a valid input).

Full validation is an opt-in subpath (keeps the core dependency-free):

```ts
import { validateDocument } from "@unfallenwill/opensnip/validate";
await validateDocument(document); // uses @apidevtools/swagger-parser
```

## How it works

OpenSnip resolves your selector to a set of operations, then runs a **generic JSON `$ref` reachability walk** from the kept paths, the retained security schemes, and the verbatim top-level fields (`info`, `servers`, `externalDocs`, `security`, `tags`). Every reachable component is kept; everything else is dropped.

Notable correctness details:

- `$ref` traversal is generic — `allOf` / `oneOf` / `anyOf` / `not` / `items` / `properties` / `additionalProperties` are all followed by recursing into every value, so no keyword is hard-coded.
- `discriminator.mapping` (which stores `$ref` strings as *values*, not keys) is special-cased.
- Circular refs terminate; all members of a cycle are kept.
- External `$ref`s (URLs / file paths) are passed through untouched, never resolved.
- `securitySchemes` are kept by key (from operation + global `security`) — the only place OAS references schemes by name rather than `$ref`.
- JSON Pointer targets are decoded per RFC 6901, so paths containing `/` resolve correctly.

## v0.1 scope

OpenSnip does one thing. It is **not** an SDK generator, HTTP client, linter, formatter, merger, differ, or mock server. Webhooks are dropped, and non-`components` internal `$ref` targets (e.g. path-item `$ref`) are a known gap caught by the always-on no-dangling-`$ref` invariant.

## Development

```bash
npm run qa        # typecheck + build + test + smoke
npm test          # vitest unit + integration tests (97 tests)
```
