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

import { DanglingRefError } from "./types";
import type { Json } from "./types";

/** A traversable JSON object root (the document the walker operates on). */
export type RefRoot = Record<string, unknown>;

/** True for an internal JSON pointer (`#/...`). External/file/URL refs are false. */
export function isInternalRef(ref: string): boolean {
  return ref.startsWith("#");
}

function isJsonObject(v: unknown): v is Record<string, Json> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Decode a JSON Pointer (RFC 6901) token sequence.
 *
 * Given the *pointer* portion (i.e. with the leading `#` already stripped),
 * e.g. `"/components/schemas/Foo"`, returns `["components", "schemas", "Foo"]`
 * with `~1` -> `/` and `~0` -> `~` unescaping applied per RFC 6901.
 */
export function decodePointer(pointer: string): string[] {
  if (pointer === "" || pointer === "/") return pointer === "/" ? [""] : [];
  const body = pointer.startsWith("/") ? pointer.slice(1) : pointer;
  if (body === "") return [];
  return body.split("/").map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Resolve an internal `$ref` against the document. Returns `undefined` if it doesn't resolve. */
export function resolvePointer(document: RefRoot, ref: string): Json | undefined {
  if (ref === "#") return document as unknown as Json;
  if (!ref.startsWith("#/")) return undefined;
  const tokens = decodePointer(ref.slice(1)); // drop '#'
  let current: Json | undefined = document as unknown as Json;
  for (const token of tokens) {
    if (!isJsonObject(current)) return undefined;
    current = current[token];
    if (current === undefined) return undefined;
  }
  return current;
}

export interface ReachableRefs {
  /** Internal `$ref` pointers that were reached (and whose targets were followed). */
  internal: Set<string>;
  /** External `$ref` strings encountered. Recorded but never followed. */
  external: Set<string>;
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
  const internal = new Set<string>();
  const external = new Set<string>();

  /** Add an internal ref and recurse into its resolved target (cycle-safe). */
  const addInternal = (ref: string): void => {
    if (internal.has(ref)) return; // already collected — also acts as the visited guard
    internal.add(ref);
    const target = resolvePointer(document, ref);
    if (target !== undefined) walkValue(target);
    // Unresolvable internal refs (dangling source) are recorded but not followed;
    // assertNoDanglingInternalRefs will report them.
  };

  /** Pull any `$ref` strings out of a `discriminator.mapping` object. */
  const collectMapping = (mapping: unknown): void => {
    if (!isJsonObject(mapping)) return;
    for (const v of Object.values(mapping)) {
      if (typeof v === "string" && v.startsWith("#")) addInternal(v);
    }
  };

  const walkValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walkValue(item);
      return;
    }
    if (!isJsonObject(value)) return;
    const obj = value;
    const ref = obj.$ref;
    if (typeof ref === "string") {
      if (ref.startsWith("#")) addInternal(ref);
      else external.add(ref);
      // Siblings next to `$ref` (allowed in OAS 3.1) are walked too — over-keeping
      // is always safe; under-keeping creates dangling refs.
    }
    const discriminator = obj.discriminator;
    if (isJsonObject(discriminator)) collectMapping(discriminator.mapping);

    for (const v of Object.values(obj)) walkValue(v);
  };

  for (const root of roots) walkValue(root);
  return { internal, external };
}

/**
 * Always-on invariant: assert that every *internal* `$ref` in the document
 * resolves to something. External refs are intentionally left unresolved by us
 * and are not flagged. Throws {@link DanglingRefError} on the first violation.
 */
export function assertNoDanglingInternalRefs(document: RefRoot): void {
  const check = (value: unknown, location: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => check(item, `${location}/${i}`));
      return;
    }
    if (!isJsonObject(value)) return;
    const obj = value;

    const ref = obj.$ref;
    if (typeof ref === "string" && ref.startsWith("#")) {
      if (resolvePointer(document, ref) === undefined) {
        throw new DanglingRefError(ref, location || "/");
      }
    }
    // Also validate discriminator.mapping refs.
    const discriminator = obj.discriminator;
    if (isJsonObject(discriminator) && isJsonObject(discriminator.mapping)) {
      for (const [k, v] of Object.entries(discriminator.mapping)) {
        if (typeof v === "string" && v.startsWith("#") && resolvePointer(document, v) === undefined) {
          throw new DanglingRefError(v, `${location}/discriminator/mapping/${k}`);
        }
      }
    }

    for (const [k, v] of Object.entries(obj)) {
      const seg = k.replaceAll("~", "~0").replaceAll("/", "~1");
      check(v, `${location}/${seg}`);
    }
  };
  check(document as unknown as Json, "");
}
