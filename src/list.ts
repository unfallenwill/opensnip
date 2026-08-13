/**
 * Listing: explore an OpenAPI document before selecting operations.
 *
 * Groups every operation by its `tags`, one group per tag (an operation with
 * multiple tags appears in each). Pure, synchronous, zero dependencies.
 */

import { enumerateOperations } from "./select"
import type { OpenAPIDocument } from "./types"

export interface ListOptions {
  /** Only show groups for this tag. */
  tag?: string
  /** Case-insensitive substring match on operationId or path. */
  search?: string
}

export interface ListedOperation {
  method: string
  path: string
  operationId: string | undefined
}

export interface OperationGroup {
  tag: string
  operations: ListedOperation[]
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function matches(op: ListedOperation, options: ListOptions): boolean {
  if (options.search) {
    const q = options.search.toLowerCase()
    const id = op.operationId?.toLowerCase() ?? ""
    if (!id.includes(q) && !op.path.toLowerCase().includes(q)) return false
  }
  return true
}

/** The tag list an operation belongs to; untagged ops get a single placeholder. */
function expandTags(operation: Record<string, unknown>): string[] {
  const tags = Array.isArray(operation.tags) ? operation.tags : []
  return tags.length > 0 ? tags.map(String) : ["(无标签)"]
}

function sortGroup(operations: ListedOperation[]): void {
  operations.sort(
    (a, b) =>
      cmp(a.path, b.path) ||
      cmp(a.method, b.method) ||
      cmp(a.operationId ?? "", b.operationId ?? ""),
  )
}

function addToGroup(
  groups: Map<string, ListedOperation[]>,
  tag: string,
  listed: ListedOperation,
  options: ListOptions,
): void {
  if (options.tag && tag !== options.tag) return
  const ops = groups.get(tag)
  if (ops) ops.push(listed)
  else groups.set(tag, [listed])
}

/** Group every operation in the document by tag, filtered and sorted. */
export function listOperations(
  document: OpenAPIDocument,
  options: ListOptions = {},
): OperationGroup[] {
  const groups = new Map<string, ListedOperation[]>()

  for (const { path, method, operation } of enumerateOperations(document)) {
    const operationId = operation.operationId
    const listed: ListedOperation = {
      method,
      path,
      operationId: typeof operationId === "string" ? operationId : undefined,
    }
    if (!matches(listed, options)) continue
    for (const tag of expandTags(operation)) addToGroup(groups, tag, listed, options)
  }

  const out: OperationGroup[] = []
  for (const [tag, operations] of groups) {
    sortGroup(operations)
    out.push({ tag, operations })
  }
  out.sort((a, b) => cmp(a.tag, b.tag))
  return out
}
