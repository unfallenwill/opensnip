/**
 * Selection resolution.
 *
 * Turns a {@link SnipSelector} into the concrete set of operations to keep
 * (`path` -> set of methods). Pure, synchronous, zero dependencies.
 *
 * The path glob matcher is a tiny inlined subset (supports `*`, `**`, `?`;
 * does NOT do brace expansion) so the core stays dependency-free and so that
 * OpenAPI path templates like `/videos/{id}` are matched literally — picomatch
 * would otherwise treat `{id}` as a brace alternation.
 */

import { SnipSelectionError, SnipUsageError } from "./types";
import type { EndpointSelector, OpenAPIDocument, SnipSelector } from "./types";

/** The HTTP methods OpenSnip recognises as operations on a path-item. */
export const HTTP_METHODS = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
] as const;

export interface OperationRef {
  path: string;
  /** lowercased HTTP method */
  method: string;
  /** the operation object */
  operation: Record<string, unknown>;
}

/** Iterate every operation in the document. */
export function* enumerateOperations(
  document: OpenAPIDocument,
): Generator<OperationRef> {
  const paths = document.paths;
  if (!paths) return;
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    const pathItem = item as Record<string, unknown>;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (op && typeof op === "object") {
        yield { path, method, operation: op as Record<string, unknown> };
      }
    }
  }
}

/**
 * Match a glob pattern against a path template.
 *
 * - `**` matches any run of characters including `/`.
 * - `*`  matches any run of characters except `/`.
 * - `?`  matches exactly one character except `/`.
 * - Everything else (including `{` `}`) is matched literally.
 */
export function matchGlob(pattern: string, path: string): boolean {
  return globToRegex(pattern).test(path);
}

function globToRegex(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (c === "*") {
      if (pattern.charAt(i + 1) === "*") {
        re += ".*";
        i++; // consume the second '*'
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += escapeRegex(c);
    }
  }
  return new RegExp(`^${re}$`, "u");
}

function escapeRegex(c: string): string {
  return /[\^$\\.*+?()|[\]{}]/.test(c) ? `\\${c}` : c;
}

/** Parse a `--endpoint "METHOD /path"` CLI argument into a structured selector. */
export function parseEndpoint(arg: string): EndpointSelector {
  const m = arg.match(/^\s*([A-Za-z]+)\s+(.+?)\s*$/);
  if (!m || m[1] === undefined || m[2] === undefined) {
    throw new SnipUsageError(`Invalid --endpoint "${arg}". Expected "METHOD /path".`);
  }
  return { method: m[1], path: m[2] };
}

interface Criteria {
  operations?: string[];
  tags?: string[];
  paths?: string[];
  endpoints?: EndpointSelector[];
}

function criteriaPresent(c?: Criteria): boolean {
  if (!c) return false;
  return (
    (c.operations?.length ?? 0) +
      (c.tags?.length ?? 0) +
      (c.paths?.length ?? 0) +
      (c.endpoints?.length ?? 0) >
    0
  );
}

function opMatches(op: OperationRef, c: Criteria): boolean {
  if (c.operations?.length) {
    const id = op.operation.operationId;
    if (typeof id === "string" && c.operations.includes(id)) return true;
  }
  if (c.tags?.length) {
    const tags = op.operation.tags;
    if (Array.isArray(tags) && tags.some((t) => typeof t === "string" && c.tags!.includes(t))) {
      return true;
    }
  }
  if (c.paths?.length) {
    if (c.paths.some((p) => matchGlob(p, op.path))) return true;
  }
  if (c.endpoints?.length) {
    if (
      c.endpoints.some(
        (e) => e.method.toLowerCase() === op.method && e.path === op.path,
      )
    ) {
      return true;
    }
  }
  return false;
}

export interface ResolvedSelection {
  /** path template -> set of lowercased methods to keep. */
  selected: Map<string, Set<string>>;
  /** Size of the positive set before excludes were applied. */
  matched: number;
  /** Number of operations removed by excludes. */
  excluded: number;
}

/**
 * Resolve a selector against a document into the concrete operation set.
 *
 * Throws {@link SnipUsageError} if the selector is entirely empty, and
 * {@link SnipSelectionError} if the resolved set is empty. When only excludes
 * are given (no positive selector), the positive set defaults to ALL operations.
 */
export function resolveSelection(
  document: OpenAPIDocument,
  selector: SnipSelector,
): ResolvedSelection {
  const positivePresent = criteriaPresent(selector);
  const excludePresent = criteriaPresent(selector.exclude as Criteria | undefined);

  if (!positivePresent && !excludePresent) {
    throw new SnipUsageError();
  }

  const allOps = [...enumerateOperations(document)];

  const positive = new Map<string, Set<string>>();
  const add = (path: string, method: string): void => {
    let methods = positive.get(path);
    if (!methods) {
      methods = new Set();
      positive.set(path, methods);
    }
    methods.add(method);
  };

  if (positivePresent) {
    for (const op of allOps) {
      if (opMatches(op, selector as Criteria)) add(op.path, op.method);
    }
  } else {
    // exclude-only: positive = ALL operations.
    for (const op of allOps) add(op.path, op.method);
  }

  // Count operations (not path-items) matched before exclusion.
  let matchedOps = 0;
  for (const methods of positive.values()) matchedOps += methods.size;

  let excluded = 0;
  if (excludePresent) {
    const ex = selector.exclude as Criteria;
    for (const op of allOps) {
      if (opMatches(op, ex)) {
        const methods = positive.get(op.path);
        if (methods && methods.delete(op.method)) {
          excluded++;
          if (methods.size === 0) positive.delete(op.path);
        }
      }
    }
  }

  if (positive.size === 0) {
    throw new SnipSelectionError(matchedOps, excluded);
  }

  return { selected: positive, matched: matchedOps, excluded };
}
