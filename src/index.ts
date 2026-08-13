/**
 * OpenSnip — cut large OpenAPI specs down to exactly what you need.
 *
 * The public, dependency-free library entry point. {@link snip} is a pure,
 * synchronous function: given a parsed OpenAPI document and a selector, it
 * returns a minimal-but-valid document plus stats, and guarantees no dangling
 * internal `$ref`.
 */

import { prune } from "./prune"
import { resolveSelection } from "./select"
import type { OpenAPIDocument, SnipResult, SnipSelector } from "./types"

export { enumerateOperations, HTTP_METHODS, matchGlob, parseEndpoint } from "./select"

export type {
  Components,
  CountPair,
  EndpointSelector,
  Json,
  OpenAPIDocument,
  PathItem,
  SecurityRequirement,
  SnipResult,
  SnipSelector,
  SnipStats,
  Tag,
} from "./types"
export {
  DanglingRefError,
  SnipSelectionError,
  SnipUsageError,
} from "./types"

/**
 * Tree-shake an OpenAPI document down to the selected operations and their
 * transitive `$ref` dependencies.
 *
 * Pure and synchronous; does not mutate `document`. Throws {@link SnipUsageError}
 * if the selector is empty, {@link SnipSelectionError} if it matches nothing,
 * or {@link DanglingRefError} if the result would contain a dangling internal `$ref`.
 */
export function snip(document: OpenAPIDocument, selector: SnipSelector): SnipResult {
  const selection = resolveSelection(document, selector)
  return prune(document, selection)
}
