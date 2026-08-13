#!/usr/bin/env node
/**
 * OpenSnip CLI — `opensnip <input> [selectors] [options]`.
 *
 * Hand-rolled argument parser (no commander), I/O via the parse layer, and a
 * jq/yq-style UX. Exit codes: 0 success, 1 runtime/validation error,
 * 2 usage error (no selector), 3 selection matched nothing.
 */

import { readFile, writeFile } from "node:fs/promises";
import { snip } from "./index";
import { parseEndpoint } from "./select";
import { detectFormat, parseSpec, resolveFormat, serialize } from "./parse";
import { validateDocument } from "./validate";
import { SnipSelectionError, SnipUsageError } from "./types";
import type { Format } from "./parse";
import type { OpenAPIDocument, SnipSelector, SnipStats } from "./types";

interface CliOptions {
  input?: string;
  operations: string[];
  tags: string[];
  paths: string[];
  endpoints: string[];
  excludeOperations: string[];
  excludeTags: string[];
  excludePaths: string[];
  output?: string;
  format?: Format;
  pretty: boolean;
  validate: boolean;
  dryRun: boolean;
  help: boolean;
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
  --validate                validate output with swagger-parser
  --dry-run                 print a stats report only; no spec output
  -h, --help                show this help

Exit codes: 0 ok, 1 error, 2 usage error, 3 no match.`;

function parseArgs(argv: string[]): CliOptions {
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
    help: false,
  };

  const listFlags: Record<string, (v: string) => void> = {
    "--operation": (v) => o.operations.push(v),
    "--tag": (v) => o.tags.push(v),
    "--path": (v) => o.paths.push(v),
    "--endpoint": (v) => o.endpoints.push(v),
    "--exclude-operation": (v) => o.excludeOperations.push(v),
    "--exclude-tag": (v) => o.excludeTags.push(v),
    "--exclude-path": (v) => o.excludePaths.push(v),
  };
  const stringFlags: Record<string, (v: string) => void> = {
    "-o": (v) => (o.output = v),
    "--output": (v) => (o.output = v),
    "--format": (v) => {
      if (v !== "json" && v !== "yaml") throw new SnipUsageError(`--format must be "json" or "yaml", got "${v}"`);
      o.format = v;
    },
  };
  const boolFlags: Record<string, () => void> = {
    "--pretty": () => (o.pretty = true),
    "--validate": () => (o.validate = true),
    "--dry-run": () => (o.dryRun = true),
    "-h": () => (o.help = true),
    "--help": () => (o.help = true),
  };

  // Normalise --flag=value into --flag value.
  const args: string[] = [];
  for (const a of argv) {
    if (a.startsWith("--") && a.includes("=")) {
      const i = a.indexOf("=");
      args.push(a.slice(0, i), a.slice(i + 1));
    } else args.push(a);
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (boolFlags[a]) {
      boolFlags[a]();
      continue;
    }
    const listFn = listFlags[a];
    const strFn = stringFlags[a];
    if (listFn || strFn) {
      const v = args[++i]?.trim();
      if (v === undefined) throw new SnipUsageError(`Flag ${a} requires a value.`);
      if (listFn) listFn(v);
      else strFn!(v);
      continue;
    }
    if (!a.startsWith("-")) {
      if (o.input === undefined) o.input = a.trim();
      else throw new SnipUsageError(`Unexpected positional argument "${a}". Only one input file is allowed.`);
      continue;
    }
    throw new SnipUsageError(`Unknown option "${a}".`);
  }
  return o;
}

function buildSelector(o: CliOptions): SnipSelector {
  const hasExclude =
    o.excludeOperations.length + o.excludeTags.length + o.excludePaths.length > 0;
  return {
    operations: o.operations.length ? o.operations : undefined,
    tags: o.tags.length ? o.tags : undefined,
    paths: o.paths.length ? o.paths : undefined,
    endpoints: o.endpoints.length ? o.endpoints.map(parseEndpoint) : undefined,
    exclude: hasExclude
      ? {
          operations: o.excludeOperations.length ? o.excludeOperations : undefined,
          tags: o.excludeTags.length ? o.excludeTags : undefined,
          paths: o.excludePaths.length ? o.excludePaths : undefined,
        }
      : undefined,
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string";
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function pct(stats: SnipStats): string {
  const before = stats.bytes.before;
  if (before === 0) return "0%";
  const reduction = Math.round((1 - stats.bytes.after / before) * 100);
  return `${reduction >= 0 ? "-" : "+"}${Math.abs(reduction)}%`;
}

function printReport(stats: SnipStats): void {
  const c = stats.components;
  const fmt = (p: { before: number; after: number }): string => `${p.after}/${p.before}`;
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
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

async function main(): Promise<number> {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(HELP + "\n");
    return 0;
  }

  // Read input (stray whitespace on the path is trimmed in parseArgs).
  let text: string;
  let filenameHint: string | undefined;
  if (o.input) {
    try {
      text = await readFile(o.input, "utf8");
      filenameHint = o.input;
    } catch (e) {
      if (isErrnoException(e) && e.code === "ENOENT") {
        process.stderr.write(`Input file not found: ${o.input}\n`);
      } else {
        process.stderr.write(`Cannot read input file: ${o.input} (${errMsg(e)})\n`);
      }
      return 1;
    }
  } else if (process.stdin.isTTY) {
    process.stderr.write("No input. Pass a file path or pipe a spec via stdin.\n");
    return 2;
  } else {
    try {
      text = await readStdin();
    } catch (e) {
      process.stderr.write(`Cannot read from stdin (${errMsg(e)})\n`);
      return 1;
    }
  }

  const inputFormat = detectFormat(text, filenameHint);
  let document: OpenAPIDocument;
  try {
    document = parseSpec(text, inputFormat);
  } catch (e) {
    process.stderr.write(`Failed to parse input as ${inputFormat}: ${errMsg(e)}\n`);
    return 1;
  }
  const selector = buildSelector(o);

  let result;
  try {
    result = snip(document, selector);
  } catch (e) {
    if (e instanceof SnipUsageError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    if (e instanceof SnipSelectionError) {
      process.stderr.write(`${e.message}\n`);
      return 3;
    }
    throw e;
  }

  if (o.dryRun) {
    printReport(result.stats);
    return 0;
  }

  if (o.validate) {
    try {
      await validateDocument(result.document);
    } catch (e) {
      process.stderr.write(`Validation failed: ${(e as Error).message}\n`);
      return 1;
    }
  }

  const format = resolveFormat(o.format, o.output, inputFormat);
  const output = serialize(result.document, format, o.pretty);

  if (o.output) {
    try {
      await writeFile(o.output, output + "\n", "utf8");
    } catch (e) {
      if (isErrnoException(e) && e.code === "ENOENT") {
        process.stderr.write(`Cannot write output: directory does not exist for ${o.output}\n`);
      } else {
        process.stderr.write(`Cannot write output file: ${o.output} (${errMsg(e)})\n`);
      }
      return 1;
    }
  } else {
    process.stdout.write(output + "\n");
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    process.stderr.write(`opensnip: ${errMsg(e)}\n`);
    process.exitCode = 1;
  });
