/**
 * OpenSnip — cut large OpenAPI specs down to exactly what you need.
 *
 * The public, dependency-free library entry point. {@link snip} is a pure,
 * synchronous function: given a parsed OpenAPI document and a selector, it
 * returns a minimal-but-valid document plus stats, and guarantees no dangling
 * internal `$ref`.
 */

import type { OpenAPIDocument, SnipResult, SnipSelector } from "./types";
import { prune } from "./prune";
import { resolveSelection } from "./select";

export {
  SnipSelectionError,
  SnipUsageError,
  DanglingRefError,
} from "./types";

export type {
  OpenAPIDocument,
  PathItem,
  Components,
  SecurityRequirement,
  Tag,
  EndpointSelector,
  SnipSelector,
  CountPair,
  SnipStats,
  SnipResult,
  Json,
} from "./types";

export { matchGlob, parseEndpoint, enumerateOperations, HTTP_METHODS } from "./select";

/**
 * Tree-shake an OpenAPI document down to the selected operations and their
 * transitive `$ref` dependencies.
 *
 * Pure and synchronous; does not mutate `document`. Throws {@link SnipUsageError}
 * if the selector is empty, {@link SnipSelectionError} if it matches nothing,
 * or {@link DanglingRefError} if the result would contain a dangling internal `$ref`.
 */
export function snip(
  document: OpenAPIDocument,
  selector: SnipSelector,
): SnipResult {
  const selection = resolveSelection(document, selector);
  return prune(document, selection);
}
