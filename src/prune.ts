/**
 * Pruning: build the minimal OpenAPI document from a selection.
 *
 * Pipeline:
 *   1. Build pruned `paths` (selected method ops + path-item-level shared fields).
 *   2. Collect security-scheme keys referenced by selected ops + global `security`.
 *   3. Walk a set of *roots* — pruned paths, kept scheme bodies, and the verbatim
 *      top-level fields — to compute the transitive reachable internal `$ref`s.
 *   4. Keep a component entry iff it is reachable (for `securitySchemes`: reachable
 *      OR referenced by key — the union).
 *   5. Assemble a NEW document (input is never mutated), compute stats, and run
 *      the always-on no-dangling-`$ref` invariant.
 */

import { assertNoDanglingInternalRefs, collectReachableRefs, decodePointer } from "./refs"
import type { ResolvedSelection } from "./select"
import { enumerateOperations, HTTP_METHODS } from "./select"
import type {
  Components,
  CountPair,
  Json,
  OpenAPIDocument,
  PathItem,
  SecurityRequirement,
  SnipResult,
  SnipStats,
  Tag,
} from "./types"

/** Top-level keys with dedicated handling; everything else is copied verbatim. */
const STRUCTURAL_TOP_KEYS = new Set([
  "openapi",
  "info",
  "servers",
  "externalDocs",
  "security",
  "tags",
  "paths",
  "components",
  "webhooks",
])

/** Assign an own property without tripping the `__proto__` setter (hostile keys). */
function setOwn<T extends object>(target: T, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/** Collect scheme key names from a security-requirement array (`[{scheme: [scopes]}]`). */
function collectSchemeKeys(security: unknown, out: Set<string>): void {
  if (!Array.isArray(security)) return
  for (const req of security) {
    if (req !== null && typeof req === "object") {
      for (const key of Object.keys(req as Record<string, unknown>)) out.add(key)
    }
  }
}

function sectionCount(record: Record<string, unknown> | undefined): number {
  return record ? Object.keys(record).length : 0
}

function clone<T>(value: T): T {
  // OpenAPI documents are JSON; structuredClone keeps them intact and detaches
  // the output from the caller's input (purity).
  return structuredClone(value)
}

/**
 * Build the minimal document for `selection`. Pure: the input document is not
 * mutated. Always runs {@link assertNoDanglingInternalRefs} on the result.
 */
export function prune(document: OpenAPIDocument, selection: ResolvedSelection): SnipResult {
  const inputPaths = document.paths ?? {}
  const inputComponents = (document.components ?? {}) as Components

  // 1. Pruned paths + collect used tags and security-scheme keys.
  const prunedPaths: Record<string, PathItem> = {}
  const usedTags = new Set<string>()
  const schemeKeys = new Set<string>()

  for (const [path, methods] of selection.selected) {
    const item = inputPaths[path]
    if (!item || typeof item !== "object") continue
    const itemRecord = item as Record<string, unknown>
    const newItem: Record<string, unknown> = {}

    for (const method of methods) {
      const op = itemRecord[method]
      if (op && typeof op === "object") {
        newItem[method] = clone(op)
        const opRec = op as Record<string, unknown>
        const tags = opRec.tags
        if (Array.isArray(tags)) {
          for (const t of tags) if (typeof t === "string") usedTags.add(t)
        }
        collectSchemeKeys(opRec.security, schemeKeys)
      }
    }
    // Path-item-level shared fields (parameters, summary, description, servers, $ref, x-*).
    for (const [k, v] of Object.entries(itemRecord)) {
      if (!(HTTP_METHODS as readonly string[]).includes(k)) {
        setOwn(newItem, k, clone(v))
      }
    }
    if (Object.keys(newItem).length > 0) setOwn(prunedPaths, path, newItem)
  }

  // A kept path-item may $ref another path (OAS 3.1 Path Item $ref). The target
  // must survive in the output or the ref dangles, so keep it in full; follow
  // chains too. Over-keeping is safe — the spec leaves conflict semantics open.
  const referencedPaths = new Set<string>()
  const followPathRefs = (item: unknown): void => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return
    const ref = (item as Record<string, unknown>).$ref
    if (typeof ref !== "string" || !ref.startsWith("#/paths/")) return
    const key = decodePointer(ref.slice(1))[1]
    if (key === undefined || referencedPaths.has(key)) return
    const target = inputPaths[key]
    if (!target || typeof target !== "object") return // dangling — the invariant reports it
    referencedPaths.add(key)
    followPathRefs(target)
  }
  for (const item of Object.values(prunedPaths)) followPathRefs(item)
  for (const key of referencedPaths) {
    if (!prunedPaths[key]) setOwn(prunedPaths, key, clone(inputPaths[key]))
  }

  // Global security also keeps its referenced schemes alive.
  collectSchemeKeys(document.security, schemeKeys)

  // 2. Kept security-scheme bodies (by key) — these are walker roots so that any
  //    component `$ref` inside a scheme body (e.g. an oauth2 flows schema) is kept.
  const inputSchemes = (inputComponents.securitySchemes ?? {}) as Record<string, Json>
  const keptSchemeBodies: Json[] = []
  for (const key of schemeKeys) {
    const body = inputSchemes[key]
    if (body !== undefined) keptSchemeBodies.push(body)
  }

  // 3. Walker roots: pruned paths, verbatim top-level fields, and kept scheme bodies.
  const verbatimRoots: Json[] = []
  for (const key of ["info", "servers", "externalDocs", "security", "tags"] as const) {
    const v = (document as Record<string, unknown>)[key]
    if (v !== undefined) verbatimRoots.push(v as Json)
  }
  for (const [k, v] of Object.entries(document)) {
    if (!STRUCTURAL_TOP_KEYS.has(k) && v !== undefined) verbatimRoots.push(v as Json)
  }

  const roots: Json[] = [prunedPaths as unknown as Json, ...keptSchemeBodies, ...verbatimRoots]
  const { internal: reachable, external } = collectReachableRefs(roots, document)

  // 4. Components keep-pass.
  const outComponents: Components = {}
  for (const [section, entries] of Object.entries(inputComponents)) {
    if (!entries || typeof entries !== "object") continue
    const kept: Record<string, Json> = {}
    for (const [name, body] of Object.entries(entries)) {
      const pointer = `#/components/${section}/${name}`
      const inReachable = reachable.has(pointer)
      const keep = section === "securitySchemes" ? schemeKeys.has(name) || inReachable : inReachable
      if (keep) setOwn(kept, name, clone(body))
    }
    if (Object.keys(kept).length > 0) setOwn(outComponents, section, kept)
  }

  // 5. Tags filter: keep only tags used by selected ops AND present in the source.
  const outTags: Tag[] = []
  if (Array.isArray(document.tags)) {
    for (const t of document.tags) {
      if (t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string") {
        if (usedTags.has((t as { name: string }).name)) outTags.push(clone(t) as Tag)
      }
    }
  }

  // 6. Assemble output document (webhooks intentionally dropped).
  const out: OpenAPIDocument = { openapi: document.openapi }
  if (document.info !== undefined) out.info = clone(document.info) as Json
  if (document.servers !== undefined) out.servers = clone(document.servers) as Json
  if (document.externalDocs !== undefined) out.externalDocs = clone(document.externalDocs) as Json
  if (document.security !== undefined) {
    out.security = clone(document.security) as unknown as SecurityRequirement[]
  }
  for (const [k, v] of Object.entries(document)) {
    if (!STRUCTURAL_TOP_KEYS.has(k) && v !== undefined) setOwn(out, k, clone(v))
  }
  out.paths = prunedPaths
  if (Object.keys(outComponents).length > 0) out.components = outComponents
  if (outTags.length > 0) out.tags = outTags

  // 7. Stats.
  const operationsBefore = [...enumerateOperations(document)].length
  // Count from the assembled output: path-item $ref targets add operations.
  const operationsAfter = [...enumerateOperations(out)].length

  const componentStat = (section: string): CountPair => ({
    before: sectionCount(inputComponents[section] as Record<string, unknown> | undefined),
    after: sectionCount(outComponents[section] as Record<string, unknown> | undefined),
  })

  const stats: SnipStats = {
    selection: {
      matched: selection.matched,
      excluded: selection.excluded,
      selected: operationsAfter,
    },
    operations: { before: operationsBefore, after: operationsAfter },
    paths: { before: Object.keys(inputPaths).length, after: Object.keys(prunedPaths).length },
    components: {
      schemas: componentStat("schemas"),
      responses: componentStat("responses"),
      parameters: componentStat("parameters"),
      examples: componentStat("examples"),
      requestBodies: componentStat("requestBodies"),
      headers: componentStat("headers"),
      securitySchemes: componentStat("securitySchemes"),
      links: componentStat("links"),
      callbacks: componentStat("callbacks"),
    },
    refs: {
      internalFollowed: reachable.size,
      externalSeen: external.size,
    },
    bytes: {
      before: JSON.stringify(document).length,
      after: JSON.stringify(out).length,
    },
  }

  // 8. Always-on invariant: the output must have no dangling internal $ref.
  assertNoDanglingInternalRefs(out)

  return { document: out, stats }
}
