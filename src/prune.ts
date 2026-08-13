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

interface PrunedPaths {
  prunedPaths: Record<string, PathItem>
  usedTags: Set<string>
  schemeKeys: Set<string>
}

/** Collect string tags from an operation into the used set. */
function collectOpTags(opRec: Record<string, unknown>, usedTags: Set<string>): void {
  const tags = opRec.tags
  if (!Array.isArray(tags)) return
  for (const t of tags) if (typeof t === "string") usedTags.add(t)
}

/** Build one pruned path-item: selected ops plus shared path-item fields. */
function buildPathItem(
  item: PathItem,
  methods: Set<string>,
  usedTags: Set<string>,
  schemeKeys: Set<string>,
): Record<string, unknown> {
  const itemRecord = item as Record<string, unknown>
  const newItem: Record<string, unknown> = {}
  for (const method of methods) {
    const op = itemRecord[method]
    if (!op || typeof op !== "object") continue
    setOwn(newItem, method, clone(op))
    const opRec = op as Record<string, unknown>
    collectOpTags(opRec, usedTags)
    collectSchemeKeys(opRec.security, schemeKeys)
  }
  // Path-item-level shared fields (parameters, summary, description, servers, $ref, x-*).
  for (const [k, v] of Object.entries(itemRecord)) {
    if (!(HTTP_METHODS as readonly string[]).includes(k)) {
      setOwn(newItem, k, clone(v))
    }
  }
  return newItem
}

/** Build pruned paths (selected ops + shared path-item fields) and collect tags/schemes. */
function buildPrunedPaths(
  inputPaths: Record<string, PathItem>,
  selection: ResolvedSelection,
): PrunedPaths {
  const prunedPaths: Record<string, PathItem> = {}
  const usedTags = new Set<string>()
  const schemeKeys = new Set<string>()

  for (const [path, methods] of selection.selected) {
    const item = inputPaths[path]
    if (!item || typeof item !== "object") continue
    const newItem = buildPathItem(item, methods, usedTags, schemeKeys)
    if (Object.keys(newItem).length > 0) setOwn(prunedPaths, path, newItem)
  }
  return { prunedPaths, usedTags, schemeKeys }
}

/**
 * A kept path-item may `$ref` another path (OAS 3.1 Path Item $ref). The target
 * must survive in the output or the ref dangles, so keep it in full; follow
 * chains too. Over-keeping is safe — the spec leaves conflict semantics open.
 */
function keepReferencedPathTargets(
  inputPaths: Record<string, PathItem>,
  prunedPaths: Record<string, PathItem>,
): void {
  const referenced = new Set<string>()
  const follow = (item: unknown): void => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return
    const ref = (item as Record<string, unknown>).$ref
    if (typeof ref !== "string" || !ref.startsWith("#/paths/")) return
    const key = decodePointer(ref.slice(1))[1]
    if (key === undefined || referenced.has(key)) return
    const target = inputPaths[key]
    if (!target || typeof target !== "object") return // dangling — the invariant reports it
    referenced.add(key)
    follow(target)
  }
  for (const item of Object.values(prunedPaths)) follow(item)
  for (const key of referenced) {
    if (!prunedPaths[key]) setOwn(prunedPaths, key, clone(inputPaths[key]))
  }
}

/** Walker roots: pruned paths, kept scheme bodies, and verbatim top-level fields. */
function collectWalkerRoots(
  document: OpenAPIDocument,
  prunedPaths: Record<string, PathItem>,
  inputComponents: Components,
  schemeKeys: Set<string>,
): Json[] {
  const inputSchemes = (inputComponents.securitySchemes ?? {}) as Record<string, Json>
  const keptSchemeBodies: Json[] = []
  for (const key of schemeKeys) {
    const body = inputSchemes[key]
    if (body !== undefined) keptSchemeBodies.push(body)
  }

  const verbatimRoots: Json[] = []
  for (const key of ["info", "servers", "externalDocs", "security", "tags"] as const) {
    const v = (document as Record<string, unknown>)[key]
    if (v !== undefined) verbatimRoots.push(v as Json)
  }
  for (const [k, v] of Object.entries(document)) {
    if (!STRUCTURAL_TOP_KEYS.has(k) && v !== undefined) verbatimRoots.push(v as Json)
  }

  return [prunedPaths as unknown as Json, ...keptSchemeBodies, ...verbatimRoots]
}

/** Components keep-pass: keep an entry iff reachable (schemes also by key). */
function keepComponents(
  inputComponents: Components,
  reachable: Set<string>,
  schemeKeys: Set<string>,
): Components {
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
  return outComponents
}

/** Tags filter: keep only tags used by selected ops AND present in the source. */
function filterUsedTags(document: OpenAPIDocument, usedTags: Set<string>): Tag[] {
  const outTags: Tag[] = []
  if (!Array.isArray(document.tags)) return outTags
  for (const t of document.tags) {
    if (t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string") {
      if (usedTags.has((t as { name: string }).name)) outTags.push(clone(t) as Tag)
    }
  }
  return outTags
}

/** Assemble the output document (webhooks intentionally dropped). */
function assembleOutput(
  document: OpenAPIDocument,
  prunedPaths: Record<string, PathItem>,
  outComponents: Components,
  outTags: Tag[],
): OpenAPIDocument {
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
  return out
}

function computeStats(
  document: OpenAPIDocument,
  out: OpenAPIDocument,
  selection: ResolvedSelection,
  inputComponents: Components,
  outComponents: Components,
  reachable: Set<string>,
  external: Set<string>,
): SnipStats {
  const operationsBefore = [...enumerateOperations(document)].length
  // Count from the assembled output: path-item $ref targets add operations.
  const operationsAfter = [...enumerateOperations(out)].length

  const componentStat = (section: string): CountPair => ({
    before: sectionCount(inputComponents[section] as Record<string, unknown> | undefined),
    after: sectionCount(outComponents[section] as Record<string, unknown> | undefined),
  })

  return {
    selection: {
      matched: selection.matched,
      excluded: selection.excluded,
      selected: operationsAfter,
    },
    operations: { before: operationsBefore, after: operationsAfter },
    paths: {
      before: Object.keys(document.paths ?? {}).length,
      after: Object.keys(out.paths ?? {}).length,
    },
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
}

/**
 * Build the minimal document for `selection`. Pure: the input document is not
 * mutated. Always runs {@link assertNoDanglingInternalRefs} on the result.
 */
export function prune(document: OpenAPIDocument, selection: ResolvedSelection): SnipResult {
  const inputPaths = document.paths ?? {}
  const inputComponents = (document.components ?? {}) as Components

  const { prunedPaths, usedTags, schemeKeys } = buildPrunedPaths(inputPaths, selection)
  keepReferencedPathTargets(inputPaths, prunedPaths)

  // Global security also keeps its referenced schemes alive.
  collectSchemeKeys(document.security, schemeKeys)

  const roots = collectWalkerRoots(document, prunedPaths, inputComponents, schemeKeys)
  const { internal: reachable, external } = collectReachableRefs(roots, document)

  const outComponents = keepComponents(inputComponents, reachable, schemeKeys)
  const outTags = filterUsedTags(document, usedTags)
  const out = assembleOutput(document, prunedPaths, outComponents, outTags)
  const stats = computeStats(
    document,
    out,
    selection,
    inputComponents,
    outComponents,
    reachable,
    external,
  )

  // Always-on invariant: the output must have no dangling internal $ref.
  assertNoDanglingInternalRefs(out)

  return { document: out, stats }
}
