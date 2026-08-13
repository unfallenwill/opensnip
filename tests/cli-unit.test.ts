import { describe, expect, it } from "vitest"
import {
  buildSelector,
  errMsg,
  isErrnoException,
  parseArgs,
  pct,
  printList,
  printReport,
} from "../src/cli"
import type { OperationGroup } from "../src/list"
import type { SnipStats } from "../src/types"
import { SnipUsageError } from "../src/types"

describe("parseArgs", () => {
  it("parses a minimal selector + input", () => {
    const o = parseArgs(["spec.json", "--operation", "foo"])
    expect(o.input).toBe("spec.json")
    expect(o.operations).toEqual(["foo"])
    expect(o.pretty).toBe(false)
    expect(o.help).toBe(false)
  })

  it("parses all list flags", () => {
    const o = parseArgs([
      "spec.json",
      "--operation",
      "a",
      "--tag",
      "t",
      "--path",
      "/x/**",
      "--endpoint",
      "GET /x",
      "--exclude-operation",
      "b",
      "--exclude-tag",
      "ct",
      "--exclude-path",
      "/y",
    ])
    expect(o.operations).toEqual(["a"])
    expect(o.tags).toEqual(["t"])
    expect(o.paths).toEqual(["/x/**"])
    expect(o.endpoints).toEqual(["GET /x"])
    expect(o.excludeOperations).toEqual(["b"])
    expect(o.excludeTags).toEqual(["ct"])
    expect(o.excludePaths).toEqual(["/y"])
  })

  it("parses --flag=value syntax", () => {
    const o = parseArgs(["spec.json", "--operation=foo", "--format=yaml"])
    expect(o.operations).toEqual(["foo"])
    expect(o.format).toBe("yaml")
  })

  it("parses -o and --output", () => {
    expect(parseArgs(["spec.json", "--operation", "x", "-o", "a.json"]).output).toBe("a.json")
    expect(parseArgs(["spec.json", "--operation", "x", "--output", "b.json"]).output).toBe("b.json")
  })

  it("parses bool flags", () => {
    const o = parseArgs(["spec.json", "--operation", "x", "--pretty", "--validate", "--dry-run"])
    expect(o.pretty).toBe(true)
    expect(o.validate).toBe(true)
    expect(o.dryRun).toBe(true)
  })

  it("parses -h and --help", () => {
    expect(parseArgs(["-h"]).help).toBe(true)
    expect(parseArgs(["--help"]).help).toBe(true)
  })

  it("trims whitespace on input path", () => {
    expect(parseArgs([" spec.json ", "--operation", "x"]).input).toBe("spec.json")
  })

  it("throws on unknown option", () => {
    expect(() => parseArgs(["spec.json", "--bogus"])).toThrow(SnipUsageError)
  })

  it("throws on invalid --format", () => {
    expect(() => parseArgs(["spec.json", "--format", "xml"])).toThrow(SnipUsageError)
  })

  it("throws on missing flag value", () => {
    expect(() => parseArgs(["spec.json", "--operation"])).toThrow(SnipUsageError)
  })

  it("throws when a value looks like a flag", () => {
    expect(() => parseArgs(["spec.json", "--operation", "--pretty"])).toThrow(SnipUsageError)
  })

  it("throws on second positional argument", () => {
    expect(() => parseArgs(["a.json", "b.json"])).toThrow(SnipUsageError)
  })

  it("accepts a lone dash as a value", () => {
    const o = parseArgs(["spec.json", "--operation", "-"])
    expect(o.operations).toEqual(["-"])
  })
})

describe("buildSelector", () => {
  it("builds a selector from operations only", () => {
    const o = parseArgs(["spec.json", "--operation", "a", "--operation", "b"])
    const s = buildSelector(o)
    expect(s.operations).toEqual(["a", "b"])
    expect(s.exclude).toBeUndefined()
  })

  it("builds a selector with excludes", () => {
    const o = parseArgs([
      "spec.json",
      "--tag",
      "t",
      "--exclude-tag",
      "bad",
      "--exclude-operation",
      "x",
    ])
    const s = buildSelector(o)
    expect(s.tags).toEqual(["t"])
    expect(s.exclude?.tags).toEqual(["bad"])
    expect(s.exclude?.operations).toEqual(["x"])
  })

  it("returns empty selector for no selection criteria", () => {
    const o = parseArgs(["spec.json"])
    const s = buildSelector(o)
    expect(s.operations).toBeUndefined()
    expect(s.exclude).toBeUndefined()
  })
})

describe("pct", () => {
  it("shows reduction percentage", () => {
    const stats = { bytes: { before: 1000, after: 300 } } as unknown as SnipStats
    expect(pct(stats)).toBe("-70%")
  })

  it("shows growth with + sign", () => {
    const stats = { bytes: { before: 100, after: 120 } } as unknown as SnipStats
    expect(pct(stats)).toBe("+20%")
  })

  it("handles zero before", () => {
    const stats = { bytes: { before: 0, after: 0 } } as unknown as SnipStats
    expect(pct(stats)).toBe("0%")
  })

  it("rounds to nearest integer", () => {
    const stats = { bytes: { before: 300, after: 100 } } as unknown as SnipStats
    expect(pct(stats)).toBe("-67%")
  })
})

describe("printReport", () => {
  it("writes a formatted report to stdout", () => {
    const writes: string[] = []
    const orig = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk: string) => {
      writes.push(chunk)
      return true
    }
    try {
      const stats: SnipStats = {
        selection: { matched: 5, excluded: 1, selected: 4 },
        operations: { before: 10, after: 4 },
        paths: { before: 8, after: 3 },
        components: {
          schemas: { before: 5, after: 2 },
          responses: { before: 3, after: 1 },
          parameters: { before: 2, after: 0 },
          examples: { before: 0, after: 0 },
          requestBodies: { before: 1, after: 1 },
          headers: { before: 0, after: 0 },
          securitySchemes: { before: 2, after: 1 },
          links: { before: 0, after: 0 },
          callbacks: { before: 0, after: 0 },
        },
        refs: { internalFollowed: 7, externalSeen: 2 },
        bytes: { before: 10000, after: 2000 },
      }
      printReport(stats)
    } finally {
      process.stdout.write = orig
    }
    const out = writes.join("")
    expect(out).toContain("operations: 4")
    expect(out).toContain("schemas:         2/5")
    expect(out).toContain("Refs:  7 internal, 2 external")
    expect(out).toContain("Bytes: 10000")
  })
})

describe("printList", () => {
  it("writes grouped operations with aligned columns", () => {
    const writes: string[] = []
    const orig = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk: string) => {
      writes.push(chunk)
      return true
    }
    try {
      const groups: OperationGroup[] = [
        {
          tag: "pets",
          operations: [
            { method: "get", path: "/pets", operationId: "list_pets" },
            { method: "post", path: "/pets", operationId: undefined },
          ],
        },
      ]
      printList(groups)
    } finally {
      process.stdout.write = orig
    }
    const out = writes.join("")
    expect(out).toContain("Operations: 2")
    expect(out).toContain("# pets (2)")
    expect(out).toContain("GET    /pets   list_pets")
    expect(out).toContain("(无 operationId)")
  })
})

describe("errMsg", () => {
  it("extracts message from Error", () => {
    expect(errMsg(new Error("boom"))).toBe("boom")
  })
  it("stringifies non-Error values", () => {
    expect(errMsg(42)).toBe("42")
    expect(errMsg("plain")).toBe("plain")
  })
})

describe("isErrnoException", () => {
  it("returns true for errors with a string code", () => {
    const e = new Error("not found") as NodeJS.ErrnoException
    e.code = "ENOENT"
    expect(isErrnoException(e)).toBe(true)
  })
  it("returns false for errors without code", () => {
    expect(isErrnoException(new Error("plain"))).toBe(false)
  })
  it("returns false for non-errors", () => {
    expect(isErrnoException("string")).toBe(false)
    expect(isErrnoException(null)).toBe(false)
  })
})
