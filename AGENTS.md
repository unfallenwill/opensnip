# AGENTS.md

This file provides guidance to the AI agent when working with code in this repository.

## Commands

```bash
npm run dev -- <args>      # run CLI from source via tsx (no build needed)
npm run qa                 # full gate: typecheck + build + test + lint + smoke
```

`tsc --noEmit` is typecheck-only; the build is `tsdown`. `npm test` runs vitest but **not** the typecheck or build step — use `npm run qa` before committing.

CLI integration tests spawn `dist/cli.mjs` as a child process, so `npm run build` must run first. The test suite auto-builds if dist is missing.

## Code style

Formatting is enforced by Biome, not Prettier. Run `npm run format` to auto-fix.

- 2-space indent, double quotes, **no semicolons** (`semicolons: asNeeded`)
- `verbatimModuleSyntax: true` — always use `import type` for type-only imports
- `exactOptionalPropertyTypes: true` — never assign `undefined` to an optional property; use conditional assignment instead

## Architecture constraints

The core library (`src/index.ts`) is **zero-dependency**. `js-yaml` is dev-only and wrapped behind `src/parse.ts`. `swagger-parser` lives in `src/validate.ts` only, which is a separate subpath export (`opensnip/validate`). Never add runtime deps to the core.

`snip()` is pure and synchronous — it must not mutate its input or perform I/O. All filesystem/stdin/stdout work lives in `src/cli.ts`.

The `$ref` walker (`src/refs.ts`) recurses generically into every object/array value — no OpenAPI keywords are hard-coded except `discriminator.mapping`. Preserve this when adding new traversal logic.

## Commit style

Conventional commits: `fix:`, `feat:`, `chore:`, `docs:`. Include version in parentheses for release-bound commits: `fix: ... (0.1.2)`.
