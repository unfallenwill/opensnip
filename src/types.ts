/**
 * OpenSnip public types.
 *
 * The OpenAPI document is modelled with a deliberately permissive, structural
 * shape: we only name the top-level fields OpenSnip must reason about, and treat
 * everything else (schema bodies, extensions, etc.) as generic {@link Json}.
 * This keeps the core dependency-free and able to handle any OAS 3.x document.
 */

/** Arbitrary JSON value. */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/**
 * A path-item key paired with a lowercased HTTP method. Identifies one
 * operation within a document. Used internally to model a selection set.
 */
export interface PathMethod {
  path: string;
  method: string;
}

/**
 * Structural, permissive OpenAPI document. The index signature is `unknown`
 * (the universal supertype) so that optional named fields and arbitrary
 * `x-*` extensions coexist without a conflicting type constraint.
 */
export interface OpenAPIDocument {
  openapi: string;
  info?: Json;
  servers?: Json;
  paths?: Record<string, PathItem>;
  components?: Components;
  security?: SecurityRequirement[];
  tags?: Tag[];
  externalDocs?: Json;
  webhooks?: Json;
  /** Any other top-level field (e.g. `x-*` extensions) is preserved as-is. */
  [key: string]: unknown;
}

/** A path-item object. Method keys (get/post/...) plus shared fields. */
export interface PathItem {
  $ref?: string;
  summary?: Json;
  description?: Json;
  servers?: Json;
  parameters?: Json;
  [key: string]: unknown;
}

/**
 * Components object. Modelled with a generic index signature so the keep-pass
 * works uniformly across schemas / responses / parameters / examples /
 * requestBodies / headers / links / callbacks / securitySchemes and any future
 * section, rather than hard-coding each one.
 */
export interface Components {
  [section: string]: Record<string, Json> | undefined;
}

/** A security requirement object: map of scheme-name -> scopes. */
export type SecurityRequirement = Record<string, string[]>;

/** A tag object. */
export interface Tag {
  name: string;
  [key: string]: Json;
}

/** Exact METHOD + path-template pair for `--endpoint` selection. */
export interface EndpointSelector {
  /** HTTP method, matched case-insensitively. */
  method: string;
  /** Path template, matched verbatim (no slash normalisation). */
  path: string;
}

/** User selection. Excludes live inside as a nested field. */
export interface SnipSelector {
  /** operationId exact match. Selects ALL ops sharing the id if duplicated. */
  operations?: string[];
  /** Tag exact match — an op is selected if its `tags` contains any of these. */
  tags?: string[];
  /** Path-template globs, e.g. "/videos/**". Brace expansion is OFF; `{name}` is literal. */
  paths?: string[];
  /** Exact METHOD + path-template pairs. */
  endpoints?: EndpointSelector[];
  /**
   * Subtracted from the positive set. When NO positive selector is given but at
   * least one exclude is, the positive set defaults to ALL operations.
   */
  exclude?: {
    operations?: string[];
    tags?: string[];
    paths?: string[];
    endpoints?: EndpointSelector[];
  };
}

/** Before/after count pair. */
export interface CountPair {
  before: number;
  after: number;
}

/** Statistics describing what the snip kept and removed. */
export interface SnipStats {
  selection: {
    /** Size of the positive (include) set. */
    matched: number;
    /** Size of the exclude set actually subtracted. */
    excluded: number;
    /** Final selected count = matched - excluded. */
    selected: number;
  };
  operations: CountPair;
  /** path-items */
  paths: CountPair;
  components: {
    schemas: CountPair;
    responses: CountPair;
    parameters: CountPair;
    examples: CountPair;
    requestBodies: CountPair;
    headers: CountPair;
    securitySchemes: CountPair;
    links: CountPair;
    callbacks: CountPair;
  };
  refs: {
    /** Distinct internal $ref pointers reached. */
    internalFollowed: number;
    /** External $ref strings encountered (passed through untouched). */
    externalSeen: number;
  };
  /** JSON.stringify length, before vs after. */
  bytes: CountPair;
}

/** Result of a snip. The returned document is a new object; input is untouched. */
export interface SnipResult {
  document: OpenAPIDocument;
  stats: SnipStats;
}

/** Thrown when the selector is completely empty (a usage mistake). */
export class SnipUsageError extends Error {
  constructor(message = "No selector given. Specify at least one of --operation/--tag/--path/--endpoint (or an --exclude-* filter).") {
    super(message);
    this.name = "SnipUsageError";
  }
}

/** Thrown when selection resolves to zero operations. */
export class SnipSelectionError extends Error {
  readonly matched: number;
  readonly excluded: number;
  constructor(matched: number, excluded: number) {
    super(
      `Selection matched ${matched} operation(s), ${excluded} excluded by filter → 0 selected.`,
    );
    this.name = "SnipSelectionError";
    this.matched = matched;
    this.excluded = excluded;
  }
}

/** Thrown when the always-on no-dangling-internal-$ref invariant is violated. */
export class DanglingRefError extends Error {
  readonly pointer: string;
  readonly at: string;
  constructor(pointer: string, at: string) {
    super(`Dangling internal $ref "${pointer}" at "${at}".`);
    this.name = "DanglingRefError";
    this.pointer = pointer;
    this.at = at;
  }
}
