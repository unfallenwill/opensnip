/**
 * Generic JSON `$ref` graph traversal.
 *
 * Nothing here is specific to OpenAPI schemas. The walker recurses into every
 * object/array value, so `allOf` / `oneOf` / `anyOf` / `not` / `items` /
 * `properties` / `additionalProperties` (as a schema) etc. are handled
 * generically — no keyword is hard-coded.
 *
 * One OpenAPI-specific wart is handled here: a `discriminator.mapping` object
 * stores `$ref` strings as *values* under arbitrary keys (not as a `$ref`
 * key), e.g. `{ "mapping": { "dog": "#/components/schemas/Dog" } }`. A naive
 * "look for the `$ref` key" walker misses these, so they are special-cased.
 */

import type { Json } from "./types"
import { DanglingRefError } from "./types"

/** A traversable JSON object root (the document the walker operates on). */
export type RefRoot = Record<string, unknown>

function isJsonObject(v: unknown): v is Record<string, Json> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/** Index into a container by a decoded JSON Pointer token (RFC 6901). */
function getToken(current: Json, token: string): Json | undefined {
  if (Array.isArray(current)) {
    if (/^(0|[1-9][0-9]*)$/.test(token)) return current[Number(token)]
    return undefined
  }
  if (isJsonObject(current)) return current[token]
  return undefined
}

/**
 * Decode a JSON Pointer (RFC 6901) token sequence.
 *
 * Given the *pointer* portion (i.e. with the leading `#` already stripped),
 * e.g. `"/components/schemas/Foo"`, returns `["components", "schemas", "Foo"]`
 * with `~1` -> `/` and `~0` -> `~` unescaping applied per RFC 6901.
 */
export function decodePointer(pointer: string): string[] {
  if (pointer === "" || pointer === "/") return pointer === "/" ? [""] : []
  const body = pointer.startsWith("/") ? pointer.slice(1) : pointer
  if (body === "") return []
  return body.split("/").map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"))
}

/** Resolve an internal `$ref` against the document. Returns `undefined` if it doesn't resolve. */
export function resolvePointer(document: RefRoot, ref: string): Json | undefined {
  if (ref === "#") return document as unknown as Json
  if (!ref.startsWith("#/")) return undefined
  const tokens = decodePointer(ref.slice(1)) // drop '#'
  let current: Json | undefined = document as unknown as Json
  for (const token of tokens) {
    if (current === undefined) return undefined
    current = getToken(current, token)
  }
  return current
}

export interface ReachableRefs {
  /** Internal `$ref` pointers that were reached (and whose targets were followed). */
  internal: Set<string>
  /** External `$ref` strings encountered. Recorded but never followed. */
  external: Set<string>
}

/**
 * Collect the transitive closure of internal `$ref`s reachable from `roots`.
 *
 * - Internal refs (`#/...`) are added and their targets resolved & walked.
 * - External refs (URLs / file paths) are recorded in `external` and NOT followed.
 * - Circular refs terminate: a pointer is added to the set *before* its target
 *   is walked, so re-entering it from a cycle is a no-op. All members of a cycle
 *   end up in the reachable set and are therefore kept.
 * - `discriminator.mapping` values are collected (see file header).
 */
export function collectReachableRefs(
  roots: ReadonlyArray<Json | undefined>,
  document: RefRoot,
): ReachableRefs {
  const internal = new Set<string>()
  const external = new Set<string>()

  /** Add an internal ref and recurse into its resolved target (cycle-safe). */
  const addInternal = (ref: string): void => {
    if (internal.has(ref)) return // already collected — also acts as the visited guard
    internal.add(ref)
    const target = resolvePointer(document, ref)
    if (target !== undefined) walkValue(target)
    // Unresolvable internal refs (dangling source) are recorded but not followed;
    // assertNoDanglingInternalRefs will report them.
  }

  /** Pull any `$ref` strings out of a `discriminator.mapping` object. */
  const collectMapping = (mapping: unknown): void => {
    if (!isJsonObject(mapping)) return
    for (const v of Object.values(mapping)) {
      if (typeof v === "string" && v.startsWith("#")) addInternal(v)
    }
  }

  const walkValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walkValue(item)
      return
    }
    if (!isJsonObject(value)) return
    const obj = value
    const ref = obj.$ref
    if (typeof ref === "string") {
      if (ref.startsWith("#")) addInternal(ref)
      else external.add(ref)
      // Siblings next to `$ref` (allowed in OAS 3.1) are walked too — over-keeping
      // is always safe; under-keeping creates dangling refs.
    }
    const discriminator = obj.discriminator
    if (isJsonObject(discriminator)) collectMapping(discriminator.mapping)

    for (const v of Object.values(obj)) walkValue(v)
  }

  for (const root of roots) walkValue(root)
  return { internal, external }
}

/** Resolve a discriminator.mapping object to its `$ref` string entries. */
function mappingRefs(mapping: unknown): string[] {
  if (!isJsonObject(mapping)) return []
  return Object.values(mapping).filter((v): v is string => typeof v === "string")
}

/** Throw if any internal discriminator.mapping ref does not resolve. */
function assertMappingRefs(document: RefRoot, mapping: unknown, location: string): void {
  if (!isJsonObject(mapping)) return
  for (const [k, v] of Object.entries(mapping)) {
    if (typeof v === "string" && v.startsWith("#") && resolvePointer(document, v) === undefined) {
      throw new DanglingRefError(v, `${location}/discriminator/mapping/${k}`)
    }
  }
}

/**
 * Always-on invariant: assert that every *internal* `$ref` in the document
 * resolves to something. External refs are intentionally left unresolved by us
 * and are not flagged. Throws {@link DanglingRefError} on the first violation.
 */
export function assertNoDanglingInternalRefs(document: RefRoot): void {
  const check = (value: unknown, location: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        check(item, `${location}/${i}`)
      })
      return
    }
    if (!isJsonObject(value)) return
    const obj = value

    const ref = obj.$ref
    if (typeof ref === "string" && ref.startsWith("#")) {
      if (resolvePointer(document, ref) === undefined) {
        throw new DanglingRefError(ref, location || "/")
      }
    }
    // Also validate discriminator.mapping refs.
    const mapping = isJsonObject(obj.discriminator) ? obj.discriminator.mapping : undefined
    assertMappingRefs(document, mapping, location)

    for (const [k, v] of Object.entries(obj)) {
      const seg = k.replaceAll("~", "~0").replaceAll("/", "~1")
      check(v, `${location}/${seg}`)
    }
  }
  check(document as unknown as Json, "")
}

/** Collect external `$ref` strings from an object's discriminator.mapping. */
function collectExternalMapping(value: Record<string, Json>, out: string[]): void {
  const mapping = isJsonObject(value.discriminator) ? value.discriminator.mapping : undefined
  for (const v of mappingRefs(mapping)) {
    if (!v.startsWith("#")) out.push(v)
  }
}

/** Collect every external `$ref` string in the document (URLs / file paths). */
export function findExternalRefs(document: RefRoot): string[] {
  const out: string[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (!isJsonObject(value)) return
    const ref = value.$ref
    if (typeof ref === "string" && !ref.startsWith("#")) out.push(ref)
    collectExternalMapping(value, out)
    for (const v of Object.values(value)) walk(v)
  }
  walk(document)
  return out
}
