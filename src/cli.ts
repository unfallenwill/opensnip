#!/usr/bin/env node
/**
 * OpenSnip CLI — `opensnip <input> [selectors] [options]`.
 *
 * Hand-rolled argument parser (no commander), I/O via the parse layer, and a
 * jq/yq-style UX. Exit codes: 0 success, 1 runtime/validation error,
 * 2 usage error (no selector), 3 selection matched nothing.
 */

import { readFile, writeFile } from "node:fs/promises"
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
  const args: string[] = []
  for (const a of argv) {
    if (a.startsWith("--") && a.includes("=")) {
      const i = a.indexOf("=")
      args.push(a.slice(0, i), a.slice(i + 1))
    } else args.push(a)
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === undefined) continue
    if (boolFlags[a]) {
      boolFlags[a]()
      continue
    }
    const listFn = listFlags[a]
    const strFn = stringFlags[a]
    const fn = listFn ?? strFn
    if (fn) {
      const v = args[++i]?.trim()
      // A value may never look like another flag (a lone "-" is allowed).
      if (v === undefined || (v.startsWith("-") && v !== "-")) {
        throw new SnipUsageError(`Flag ${a} requires a value.`)
      }
      fn(v)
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

async function main(): Promise<number> {
  let o: CliOptions
  try {
    o = parseArgs(process.argv.slice(2))
  } catch (e) {
    if (e instanceof SnipUsageError) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
    throw e
  }
  if (o.help) {
    process.stdout.write(`${HELP}\n`)
    return 0
  }

  // Read input (stray whitespace on the path is trimmed in parseArgs).
  let text: string
  let filenameHint: string | undefined
  if (o.input) {
    try {
      text = await readFile(o.input, "utf8")
      filenameHint = o.input
    } catch (e) {
      if (isErrnoException(e) && e.code === "ENOENT") {
        process.stderr.write(`Input file not found: ${o.input}\n`)
      } else {
        process.stderr.write(`Cannot read input file: ${o.input} (${errMsg(e)})\n`)
      }
      return 1
    }
  } else if (process.stdin.isTTY) {
    process.stderr.write("No input. Pass a file path or pipe a spec via stdin.\n")
    return 2
  } else {
    try {
      text = await readStdin()
    } catch (e) {
      process.stderr.write(`Cannot read from stdin (${errMsg(e)})\n`)
      return 1
    }
  }

  const inputFormat = detectFormat(text, filenameHint)
  let document: OpenAPIDocument
  try {
    document = parseSpec(text, inputFormat)
  } catch (e) {
    process.stderr.write(`Failed to parse input as ${inputFormat}: ${errMsg(e)}\n`)
    return 1
  }

  if (o.list) {
    const listOptions: Parameters<typeof listOperations>[1] = {}
    const tagFilter = o.tags[0]
    if (tagFilter !== undefined) listOptions.tag = tagFilter
    if (o.search !== undefined) listOptions.search = o.search
    printList(listOperations(document, listOptions))
    return 0
  }

  let selector: SnipSelector
  try {
    selector = buildSelector(o)
  } catch (e) {
    if (e instanceof SnipUsageError) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
    throw e
  }

  let result: SnipResult
  try {
    result = snip(document, selector)
  } catch (e) {
    if (e instanceof SnipUsageError) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
    if (e instanceof SnipSelectionError) {
      process.stderr.write(`${e.message}\n`)
      return 3
    }
    throw e
  }

  if (o.dryRun) {
    printReport(result.stats)
    return 0
  }

  if (o.validate) {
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
      process.stderr.write(`Validation failed: ${(e as Error).message}\n`)
      return 1
    }
  }

  const format = resolveFormat(o.format, o.output, inputFormat)
  const output = serialize(result.document, format, o.pretty)

  if (o.output) {
    try {
      await writeFile(o.output, `${output}\n`, "utf8")
    } catch (e) {
      if (isErrnoException(e) && e.code === "ENOENT") {
        process.stderr.write(`Cannot write output: directory does not exist for ${o.output}\n`)
      } else {
        process.stderr.write(`Cannot write output file: ${o.output} (${errMsg(e)})\n`)
      }
      return 1
    }
  } else {
    process.stdout.write(`${output}\n`)
  }
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((e) => {
      process.stderr.write(`opensnip: ${errMsg(e)}\n`)
      process.exitCode = 1
    })
}
