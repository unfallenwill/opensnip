import { describe, expect, it } from "vitest"
import {
  enumerateOperations,
  HTTP_METHODS,
  matchGlob,
  parseEndpoint,
  resolveSelection,
} from "../src/select"
import type { OpenAPIDocument } from "../src/types"
import { SnipSelectionError, SnipUsageError } from "../src/types"

/** A small document with a few paths covering templates, methods, and tags. */
function doc(): OpenAPIDocument {
  return {
    openapi: "3.1.0",
    paths: {
      "/api/v1/canvas/": {
        post: { operationId: "create_canvas", tags: ["画布管理"] },
        get: { operationId: "list_canvas", tags: ["画布管理"] },
      },
      "/api/v1/canvas/{canvas_id}": {
        get: { operationId: "get_canvas_details", tags: ["画布管理"] },
        delete: { operationId: "delete_canvas", tags: ["画布管理", "admin"] },
        head: { operationId: "head_canvas", tags: ["画布管理"] },
      },
      "/internal/health": {
        get: { operationId: "health", tags: ["internal"] },
      },
      "/api/v1/users/{id}/profile": {
        get: { operationId: "get_profile", tags: ["用户管理"] },
      },
    },
  }
}

const collect = (selected: Map<string, Set<string>>): string[] => {
  const out: string[] = []
  for (const [path, methods] of selected) {
    for (const m of methods) out.push(`${m.toUpperCase()} ${path}`)
  }
  return out.sort()
}

describe("matchGlob", () => {
  it("matches ** across path segments", () => {
    expect(matchGlob("/api/v1/canvas/**", "/api/v1/canvas/{canvas_id}")).toBe(true)
    expect(matchGlob("/api/v1/canvas/**", "/api/v1/canvas/{canvas_id}/states")).toBe(true)
    expect(matchGlob("/api/v1/canvas/**", "/api/v1/users/1")).toBe(false)
  })

  it("matches {template} braces literally (no brace expansion)", () => {
    expect(matchGlob("/api/v1/canvas/{canvas_id}", "/api/v1/canvas/{canvas_id}")).toBe(true)
    // The brace is literal, so a concrete id does NOT match the template glob.
    expect(matchGlob("/api/v1/canvas/{canvas_id}", "/api/v1/canvas/123")).toBe(false)
  })

  it("supports single-segment *", () => {
    expect(matchGlob("/api/v1/*/profile", "/api/v1/users/profile")).toBe(true)
    expect(matchGlob("/api/v1/*/profile", "/api/v1/users/1/profile")).toBe(false)
  })

  it("supports ? as a single non-slash character", () => {
    expect(matchGlob("/api/v?/users", "/api/v1/users")).toBe(true)
    expect(matchGlob("/api/v?/users", "/api/vx/users")).toBe(true)
    expect(matchGlob("/api/v?/users", "/api/v/users")).toBe(false)
    expect(matchGlob("/api/v?/users", "/api/v1x/users")).toBe(false)
    expect(matchGlob("/api/v?/users", "/api/v1/users/x")).toBe(false)
  })

  it("treats regex special characters literally", () => {
    expect(matchGlob("/api/(v1)/x+y.z", "/api/(v1)/x+y.z")).toBe(true)
    expect(matchGlob("/api/(v1)/x+y.z", "/api/v1/xyz")).toBe(false)
  })

  it("supports ** in the middle of a pattern", () => {
    expect(matchGlob("/api/**/profile", "/api/users/profile")).toBe(true)
    expect(matchGlob("/api/**/profile", "/api/users/1/deep/profile")).toBe(true)
    expect(matchGlob("/api/**/profile", "/api/users/other")).toBe(false)
    // ** matches at least one run of characters, so the bare path does not match.
    expect(matchGlob("/api/**/profile", "/api/profile")).toBe(false)
  })
})

describe("parseEndpoint", () => {
  it("parses METHOD and path", () => {
    expect(parseEndpoint("POST /api/v1/canvas/")).toEqual({
      method: "POST",
      path: "/api/v1/canvas/",
    })
  })
  it("is case-insensitive on method and trims whitespace", () => {
    expect(parseEndpoint("  get  /x  ")).toEqual({ method: "get", path: "/x" })
  })
  it("throws on malformed input", () => {
    expect(() => parseEndpoint("nonsense")).toThrow(SnipUsageError)
  })
})

describe("enumerateOperations", () => {
  it("includes HEAD/OPTIONS and all standard methods", () => {
    const ops = [...enumerateOperations(doc())]
    const methods = new Set(ops.map((o) => o.method))
    expect(methods.has("head")).toBe(true)
    expect(HTTP_METHODS).toContain("head")
    expect(HTTP_METHODS).toContain("options")
    expect(HTTP_METHODS).toContain("trace")
  })

  it("returns nothing when paths is undefined", () => {
    expect([...enumerateOperations({ openapi: "3.1.0" } as OpenAPIDocument)]).toEqual([])
  })

  it("skips non-object path items", () => {
    const bad: OpenAPIDocument = {
      openapi: "3.1.0",
      paths: { "/ok": { get: { operationId: "ok" } }, "/bad": null },
    } as unknown as OpenAPIDocument
    const ops = [...enumerateOperations(bad)]
    expect(ops.map((o) => (o.operation as { operationId?: string }).operationId)).toEqual(["ok"])
  })
})

describe("resolveSelection", () => {
  it("selects by operationId", () => {
    const { selected } = resolveSelection(doc(), { operations: ["get_canvas_details"] })
    expect(collect(selected)).toEqual(["GET /api/v1/canvas/{canvas_id}"])
  })

  it("selects by tag (any matching tag)", () => {
    const { selected } = resolveSelection(doc(), { tags: ["画布管理"] })
    // 5 canvas operations across 2 paths
    expect(collect(selected)).toEqual([
      "DELETE /api/v1/canvas/{canvas_id}",
      "GET /api/v1/canvas/",
      "GET /api/v1/canvas/{canvas_id}",
      "HEAD /api/v1/canvas/{canvas_id}",
      "POST /api/v1/canvas/",
    ])
  })

  it("selects by path glob **", () => {
    const { selected } = resolveSelection(doc(), { paths: ["/api/v1/canvas/**"] })
    expect(collect(selected).length).toBe(5)
  })

  it("selects by endpoint (case-insensitive method, verbatim path)", () => {
    const { selected } = resolveSelection(doc(), {
      endpoints: [{ method: "post", path: "/api/v1/canvas/" }],
    })
    expect(collect(selected)).toEqual(["POST /api/v1/canvas/"])
  })

  it("does NOT normalise trailing slashes on endpoints (mismatch throws)", () => {
    // Path "/api/v1/canvas" (no trailing slash) does not match "/api/v1/canvas/".
    expect(() =>
      resolveSelection(doc(), { endpoints: [{ method: "POST", path: "/api/v1/canvas" }] }),
    ).toThrow(SnipSelectionError)
  })

  it("unions multiple selector kinds", () => {
    const { selected } = resolveSelection(doc(), {
      operations: ["get_profile"],
      tags: ["internal"],
    })
    expect(collect(selected).length).toBe(2)
  })

  it("subtracts excludes from the positive set", () => {
    const { selected, excluded } = resolveSelection(doc(), {
      tags: ["画布管理"],
      exclude: { operations: ["create_canvas"] },
    })
    expect(excluded).toBe(1)
    expect(collect(selected)).not.toContain("POST /api/v1/canvas/")
    expect(collect(selected).length).toBe(4)
  })

  it("exclude-only keeps everything except the excluded", () => {
    const { selected, excluded } = resolveSelection(doc(), {
      exclude: { paths: ["/internal/**"] },
    })
    expect(excluded).toBe(1)
    expect(collect(selected)).not.toContain("GET /internal/health")
  })

  it("exclude-path overrides a positive path of the same template", () => {
    const { selected } = resolveSelection(doc(), {
      paths: ["/api/v1/canvas/**"],
      exclude: { paths: ["/api/v1/canvas/{canvas_id}"] },
    })
    // the {canvas_id} path (3 ops) is removed, leaving the /canvas/ path (2 ops)
    expect(collect(selected)).toEqual(["GET /api/v1/canvas/", "POST /api/v1/canvas/"])
  })

  it("throws SnipUsageError when the selector is empty", () => {
    expect(() => resolveSelection(doc(), {})).toThrow(SnipUsageError)
  })

  it("throws SnipSelectionError on zero match (with matched/excluded counts)", () => {
    try {
      resolveSelection(doc(), { operations: ["does_not_exist"] })
      throw new Error("should have thrown")
    } catch (e) {
      expect(e).toBeInstanceOf(SnipSelectionError)
      const err = e as SnipSelectionError
      expect(err.matched).toBe(0)
      expect(err.excluded).toBe(0)
    }
  })

  it("throws SnipSelectionError when excludes wipe out everything", () => {
    try {
      resolveSelection(doc(), {
        tags: ["画布管理"],
        exclude: { tags: ["画布管理"] },
      })
      throw new Error("should have thrown")
    } catch (e) {
      expect(e).toBeInstanceOf(SnipSelectionError)
      const err = e as SnipSelectionError
      expect(err.matched).toBe(5)
      expect(err.excluded).toBe(5)
    }
  })
})
