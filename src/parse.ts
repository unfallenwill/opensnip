/**
 * Parsing & serialisation for OpenSnip's I/O layer.
 *
 * These helpers convert between raw text and a parsed document and resolve the
 * output format. They are intentionally pure (no filesystem access) — all I/O
 * lives in the CLI. `js-yaml` is the only dependency, used only here.
 */

import yaml from "js-yaml"
import type { OpenAPIDocument } from "./types"

export type Format = "json" | "yaml"

/** Detect the format from a filename hint, falling back to content sniffing. */
export function detectFormat(text: string, filename?: string): Format {
  if (filename) {
    if (/\.json$/i.test(filename)) return "json"
    if (/\.ya?ml$/i.test(filename)) return "yaml"
  }
  const trimmed = text.trimStart()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "json"
  // Most OpenAPI YAML begins with `openapi:`; default to YAML for non-JSON.
  return "yaml"
}

/** Parse a spec string into a document. */
export function parseSpec(text: string, format: Format): OpenAPIDocument {
  if (format === "json") return JSON.parse(text) as OpenAPIDocument
  // YAML 1.2 core schema: yes/no/on/off stay strings (OAS 3.1 §4.2 requires
  // YAML 1.2 round-trip compatibility; the js-yaml default schema is 1.1-ish).
  return yaml.load(text, { schema: yaml.CORE_SCHEMA }) as OpenAPIDocument
}

/** Serialize a document. JSON respects `pretty`; YAML is always indented. */
export function serialize(document: OpenAPIDocument, format: Format, pretty: boolean): string {
  if (format === "json") {
    return pretty ? JSON.stringify(document, null, 2) : JSON.stringify(document)
  }
  return yaml.dump(document, {
    indent: 2,
    lineWidth: 100,
    noRefs: true, // never emit YAML anchors/aliases — keep $ref strings literal
    sortKeys: false,
  })
}

/**
 * Resolve the output format by precedence:
 * explicit `--format` > `-o` file extension > input format.
 */
export function resolveFormat(
  explicit: Format | undefined,
  outputFile: string | undefined,
  inputFormat: Format,
): Format {
  if (explicit) return explicit
  if (outputFile) {
    if (/\.json$/i.test(outputFile)) return "json"
    if (/\.ya?ml$/i.test(outputFile)) return "yaml"
  }
  return inputFormat
}
