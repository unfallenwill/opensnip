#!/usr/bin/env node

/**
 * OpenSnip CLI — `opensnip <input> [selectors] [options]`.
 *
 * Hand-rolled argument parser (no commander), I/O via the parse layer, and a
 * jq/yq-style UX. Exit codes: 0 success, 1 runtime/validation error,
 * 2 usage error (no selector), 3 selection matched nothing.
 */

import { realpathSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { snip } from "./index"
import type { OperationGroup } from "./list"
import { listOperations } from "./list"
import type { Format } from "./parse"
import { detectFormat, parseSpec, resolveFormat, serialize } from "./parse"
import { findExternalRefs } from "./refs"
import { parseEndpoint } from "./select"
import type { OpenAPIDocument, SnipResult, SnipSelector, SnipStats } from "./types"
import { SnipSelectionError, SnipUsageError } from "./types"
import { validateDocument } from "./validate"

export interface CliOptions {
  input?: string
  operations: string[]
  tags: string[]
  paths: string[]
  endpoints: string[]
  excludeOperations: string[]
  excludeTags: string[]
  excludePaths: string[]
  output?: string
  format?: Format
  pretty: boolean
  validate: boolean
  dryRun: boolean
  list: boolean
  search?: string
  help: boolean
}

const HELP = `opensnip — cut large OpenAPI specs down to exactly what you need.

Usage:
  opensnip <input> [selectors] [options]
  cat openapi.json | opensnip [selectors] [options]

Selection (repeatable; OR'd together):
  --operation <id>          select by operationId
  --tag <tag>               select by tag
  --path <pattern>          select by path glob (e.g. /videos/**)
  --endpoint "METHOD /p"    select an exact method + path

Exclude (subtracted from the selection):
  --exclude-operation <id>
  --exclude-tag <tag>
  --exclude-path <pattern>

Output:
  -o, --output <file>       write to file (default: stdout)
  --format json|yaml        default: preserve input format
  --pretty                  pretty-print JSON

Behavior:
  --list                    explore operations grouped by tag (no selector needed)
  --search <text>           with --list: filter by operationId/path substring
  --validate                validate output with swagger-parser
  --dry-run                 print a stats report only; no spec output
  -h, --help                show this help

Exit codes: 0 ok, 1 error, 2 usage error, 3 no match.`

export function parseArgs(argv: string[]): CliOptions {
  const o: CliOptions = {
    operations: [],
    tags: [],
    paths: [],
    endpoints: [],
    excludeOperations: [],
    excludeTags: [],
    excludePaths: [],
    pretty: false,
    validate: false,
    dryRun: false,
    list: false,
    help: false,
  }

  const listFlags: Record<string, (v: string) => void> = {
    "--operation": (v) => o.operations.push(v),
    "--tag": (v) => o.tags.push(v),
    "--path": (v) => o.paths.push(v),
    "--endpoint": (v) => o.endpoints.push(v),
    "--exclude-operation": (v) => o.excludeOperations.push(v),
    "--exclude-tag": (v) => o.excludeTags.push(v),
    "--exclude-path": (v) => o.excludePaths.push(v),
  }
  const stringFlags: Record<string, (v: string) => void> = {
    "-o": (v) => (o.output = v),
    "--output": (v) => (o.output = v),
    "--search": (v) => (o.search = v),
    "--format": (v) => {
      if (v !== "json" && v !== "yaml")
        throw new SnipUsageError(`--format must be "json" or "yaml", got "${v}"`)
      o.format = v
    },
  }
  const boolFlags: Record<string, () => void> = {
    "--pretty": () => (o.pretty = true),
    "--validate": () => (o.validate = true),
    "--dry-run": () => (o.dryRun = true),
    "--list": () => (o.list = true),
    "-h": () => (o.help = true),
    "--help": () => (o.help = true),
  }

  // Normalise --flag=value into --flag value.
  const args = normalizeFlags(argv)

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === undefined) continue
    if (boolFlags[a]) {
      boolFlags[a]()
      continue
    }
    const fn = listFlags[a] ?? stringFlags[a]
    if (fn) {
      fn(nextValue(args, i, a))
      i++
      continue
    }
    if (!a.startsWith("-")) {
      if (o.input === undefined) o.input = a.trim()
      else
        throw new SnipUsageError(
          `Unexpected positional argument "${a}". Only one input file is allowed.`,
        )
      continue
    }
    throw new SnipUsageError(`Unknown option "${a}".`)
  }
  return o
}

/** Split --flag=value arguments into --flag value pairs. */
function normalizeFlags(argv: string[]): string[] {
  const args: string[] = []
  for (const a of argv) {
    if (a.startsWith("--") && a.includes("=")) {
      const i = a.indexOf("=")
      args.push(a.slice(0, i), a.slice(i + 1))
    } else args.push(a)
  }
  return args
}

/** Read the value following a flag at index `i`; rejects flag-like values. */
function nextValue(args: string[], i: number, flag: string): string {
  const v = args[i + 1]?.trim()
  // A value may never look like another flag (a lone "-" is allowed).
  if (v === undefined || (v.startsWith("-") && v !== "-")) {
    throw new SnipUsageError(`Flag ${flag} requires a value.`)
  }
  return v
}

export function printList(groups: OperationGroup[]): void {
  const total = groups.reduce((n, g) => n + g.operations.length, 0)
  const lines = [`Operations: ${total}`, ""]
  const width = Math.max(...groups.flatMap((g) => g.operations.map((o) => o.path.length)), 0)
  for (const group of groups) {
    lines.push(`# ${group.tag} (${group.operations.length})`)
    for (const op of group.operations) {
      const id = op.operationId ?? "(无 operationId)"
      lines.push(`  ${op.method.toUpperCase().padEnd(6)} ${op.path.padEnd(width)}   ${id}`)
    }
    lines.push("")
  }
  process.stdout.write(`${lines.join("\n")}\n`)
}

export function buildSelector(o: CliOptions): SnipSelector {
  const hasExclude = o.excludeOperations.length + o.excludeTags.length + o.excludePaths.length > 0
  const selector: SnipSelector = {}
  if (o.operations.length) selector.operations = o.operations
  if (o.tags.length) selector.tags = o.tags
  if (o.paths.length) selector.paths = o.paths
  if (o.endpoints.length) selector.endpoints = o.endpoints.map(parseEndpoint)
  if (hasExclude) {
    const exclude: NonNullable<SnipSelector["exclude"]> = {}
    if (o.excludeOperations.length) exclude.operations = o.excludeOperations
    if (o.excludeTags.length) exclude.tags = o.excludeTags
    if (o.excludePaths.length) exclude.paths = o.excludePaths
    selector.exclude = exclude
  }
  return selector
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (c) => (data += c))
    process.stdin.on("end", () => resolve(data))
    process.stdin.on("error", reject)
  })
}

export function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string"
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export function pct(stats: SnipStats): string {
  const before = stats.bytes.before
  if (before === 0) return "0%"
  const reduction = Math.round((1 - stats.bytes.after / before) * 100)
  return `${reduction >= 0 ? "-" : "+"}${Math.abs(reduction)}%`
}

export function printReport(stats: SnipStats): void {
  const c = stats.components
  const fmt = (p: { before: number; after: number }): string => `${p.after}/${p.before}`
  const lines = [
    "Selected:",
    `  operations: ${stats.selection.selected}  (matched ${stats.selection.matched}, excluded ${stats.selection.excluded})`,
    `  paths:      ${fmt(stats.paths)}`,
    "",
    "Components kept (after/before):",
    `  schemas:         ${fmt(c.schemas)}`,
    `  responses:       ${fmt(c.responses)}`,
    `  parameters:      ${fmt(c.parameters)}`,
    `  requestBodies:   ${fmt(c.requestBodies)}`,
    `  examples:        ${fmt(c.examples)}`,
    `  headers:         ${fmt(c.headers)}`,
    `  securitySchemes: ${fmt(c.securitySchemes)}`,
    `  links:           ${fmt(c.links)}`,
    `  callbacks:       ${fmt(c.callbacks)}`,
    "",
    `Refs:  ${stats.refs.internalFollowed} internal, ${stats.refs.externalSeen} external`,
    `Bytes: ${stats.bytes.before} → ${stats.bytes.after} (${pct(stats)})`,
  ]
  process.stdout.write(`${lines.join("\n")}\n`)
}

/** Expected CLI failure carrying its exit code and message. */
class CliExit extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

/** Read the spec text from a file or stdin. */
async function readInput(
  o: CliOptions,
): Promise<{ text: string; filenameHint: string | undefined }> {
  if (o.input) {
    try {
      return { text: await readFile(o.input, "utf8"), filenameHint: o.input }
    } catch (e) {
      if (isErrnoException(e) && e.code === "ENOENT") {
        throw new CliExit(1, `Input file not found: ${o.input}`)
      }
      throw new CliExit(1, `Cannot read input file: ${o.input} (${errMsg(e)})`)
    }
  }
  if (process.stdin.isTTY) {
    throw new CliExit(2, "No input. Pass a file path or pipe a spec via stdin.")
  }
  try {
    return { text: await readStdin(), filenameHint: undefined }
  } catch (e) {
    throw new CliExit(1, `Cannot read from stdin (${errMsg(e)})`)
  }
}

/** Parse text into a document, exiting 1 with a friendly message on failure. */
function parseDocument(
  text: string,
  filenameHint: string | undefined,
): { document: OpenAPIDocument; format: Format } {
  const format = detectFormat(text, filenameHint)
  try {
    return { document: parseSpec(text, format), format }
  } catch (e) {
    throw new CliExit(1, `Failed to parse input as ${format}: ${errMsg(e)}`)
  }
}

/** Build the selector, mapping usage errors to exit code 2. */
function buildSelectorOrExit(o: CliOptions): SnipSelector {
  try {
    return buildSelector(o)
  } catch (e) {
    if (e instanceof SnipUsageError) throw new CliExit(2, e.message)
    throw e
  }
}

/** Run snip, mapping usage errors to 2 and empty selections to 3. */
function snipOrExit(document: OpenAPIDocument, selector: SnipSelector): SnipResult {
  try {
    return snip(document, selector)
  } catch (e) {
    if (e instanceof SnipUsageError) throw new CliExit(2, e.message)
    if (e instanceof SnipSelectionError) throw new CliExit(3, e.message)
    throw e
  }
}

/** Optionally validate the output; warns about external refs before resolving them. */
async function validateOrExit(o: CliOptions, result: SnipResult): Promise<void> {
  if (!o.validate) return
  const externals = findExternalRefs(result.document)
  if (externals.length > 0) {
    process.stderr.write(
      `Warning: the output contains ${externals.length} external $ref(s); ` +
        `validation will resolve them (network/file access). E.g. ${externals[0]}\n`,
    )
  }
  try {
    await validateDocument(result.document)
  } catch (e) {
    throw new CliExit(1, `Validation failed: ${errMsg(e)}`)
  }
}

/** Serialize and write the result to the output file or stdout. */
async function writeOutput(o: CliOptions, result: SnipResult, inputFormat: Format): Promise<void> {
  const format = resolveFormat(o.format, o.output, inputFormat)
  const output = serialize(result.document, format, o.pretty)
  if (!o.output) {
    process.stdout.write(`${output}\n`)
    return
  }
  try {
    await writeFile(o.output, `${output}\n`, "utf8")
  } catch (e) {
    if (isErrnoException(e) && e.code === "ENOENT") {
      throw new CliExit(1, `Cannot write output: directory does not exist for ${o.output}`)
    }
    throw new CliExit(1, `Cannot write output file: ${o.output} (${errMsg(e)})`)
  }
}

async function main(): Promise<number> {
  try {
    const o = parseArgsOrExit(process.argv.slice(2))
    if (o.help) {
      process.stdout.write(`${HELP}\n`)
      return 0
    }

    const { text, filenameHint } = await readInput(o)
    const { document, format: inputFormat } = parseDocument(text, filenameHint)

    if (o.list) {
      const listOptions: Parameters<typeof listOperations>[1] = {}
      const tagFilter = o.tags[0]
      if (tagFilter !== undefined) listOptions.tag = tagFilter
      if (o.search !== undefined) listOptions.search = o.search
      printList(listOperations(document, listOptions))
      return 0
    }

    const result = snipOrExit(document, buildSelectorOrExit(o))
    if (o.dryRun) {
      printReport(result.stats)
      return 0
    }

    await validateOrExit(o, result)
    await writeOutput(o, result, inputFormat)
    return 0
  } catch (e) {
    if (e instanceof CliExit) {
      process.stderr.write(`${e.message}\n`)
      return e.code
    }
    throw e
  }
}

/** Parse CLI args, mapping usage errors to exit code 2. */
function parseArgsOrExit(argv: string[]): CliOptions {
  try {
    return parseArgs(argv)
  } catch (e) {
    if (e instanceof SnipUsageError) throw new CliExit(2, e.message)
    throw e
  }
}

// import.meta.url is the realpath; argv[1] may be a symlink (npm global bins),
// so resolve it before comparing.
if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((e) => {
      process.stderr.write(`opensnip: ${errMsg(e)}\n`)
      process.exitCode = 1
    })
}
