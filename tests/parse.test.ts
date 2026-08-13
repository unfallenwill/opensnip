import { describe, expect, it } from "vitest"
import { detectFormat, parseSpec, resolveFormat, serialize } from "../src/parse"
import type { OpenAPIDocument } from "../src/types"

const sample: OpenAPIDocument = {
  openapi: "3.1.0",
  info: { title: "T", version: "1" },
  paths: {
    "/x": { get: { operationId: "getX", responses: { "200": { description: "ok" } } } },
  },
}

describe("detectFormat", () => {
  it("detects by .json extension", () => {
    expect(detectFormat("not relevant", "spec.json")).toBe("json")
  })
  it("detects by .yaml/.yml extension", () => {
    expect(detectFormat("", "spec.yaml")).toBe("yaml")
    expect(detectFormat("", "spec.yml")).toBe("yaml")
  })
  it("sniffs JSON content when no extension hint", () => {
    expect(detectFormat('  {"openapi": "3.1.0"}')).toBe("json")
    expect(detectFormat("[1,2,3]")).toBe("json")
  })
  it("defaults to YAML for non-JSON content", () => {
    expect(detectFormat("openapi: 3.1.0\ninfo:\n  title: T")).toBe("yaml")
  })
})

describe("parseSpec", () => {
  it("parses JSON", () => {
    const doc = parseSpec(JSON.stringify(sample), "json")
    expect(doc.openapi).toBe("3.1.0")
  })
  it("parses YAML", () => {
    const text = "openapi: 3.1.0\ninfo:\n  title: T\n  version: '1'\n"
    const doc = parseSpec(text, "yaml")
    expect(doc.info).toEqual({ title: "T", version: "1" })
  })

  it("uses YAML 1.2 core schema: yes/no/on/off stay strings", () => {
    const text = `openapi: 3.1.0
info:
  title: on
  version: '1'
x-flag: yes
x-off: off
x-null: ~
x-bool: true
`
    const doc = parseSpec(text, "yaml") as OpenAPIDocument & Record<string, unknown>
    expect(doc.info).toEqual({ title: "on", version: "1" })
    expect(doc["x-flag"]).toBe("yes")
    expect(doc["x-off"]).toBe("off")
    expect(doc["x-null"]).toBeNull()
    expect(doc["x-bool"]).toBe(true)
  })
})

describe("serialize", () => {
  it("serializes JSON pretty vs minified", () => {
    expect(serialize({ a: 1 } as unknown as OpenAPIDocument, "json", true)).toBe('{\n  "a": 1\n}')
    expect(serialize({ a: 1 } as unknown as OpenAPIDocument, "json", false)).toBe('{"a":1}')
  })
  it("round-trips YAML", () => {
    const text = serialize(sample, "yaml", false)
    const back = parseSpec(text, "yaml")
    expect(back).toEqual(sample)
  })
  it("does not emit YAML anchors for repeated structures (noRefs)", () => {
    const doc = {
      openapi: "3.1.0",
      a: { x: 1 },
      b: { x: 1 }, // structurally identical but distinct reference
    } as unknown as OpenAPIDocument
    const text = serialize(doc, "yaml", false)
    expect(text).not.toContain("&")
    expect(text).not.toContain("*id")
  })
})

describe("resolveFormat", () => {
  it("explicit wins over everything", () => {
    expect(resolveFormat("yaml", "out.json", "json")).toBe("yaml")
  })
  it("falls back to -o extension", () => {
    expect(resolveFormat(undefined, "out.json", "yaml")).toBe("json")
    expect(resolveFormat(undefined, "out.yaml", "json")).toBe("yaml")
  })
  it("falls back to input format", () => {
    expect(resolveFormat(undefined, undefined, "yaml")).toBe("yaml")
  })
})
