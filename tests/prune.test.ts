import { describe, expect, it } from "vitest"
import { prune } from "../src/prune"
import { resolveSelection } from "../src/select"
import type { OpenAPIDocument } from "../src/types"
import { DanglingRefError } from "../src/types"

/** A document exercising most component sections, shared path-item fields,
 *  global security, tags, and webhooks. */
function doc(): OpenAPIDocument {
  return {
    openapi: "3.1.0",
    info: { title: "Test", version: "1.0.0" },
    servers: [{ url: "https://api.test" }],
    externalDocs: { url: "https://docs.test" },
    security: [{ HTTPBearer: [] }],
    tags: [
      { name: "pet", description: "Pets" },
      { name: "internal", description: "Internal" },
      { name: "ghost", description: "Tag with no operations" },
    ],
    webhooks: { hook: { post: { operationId: "hook" } } },
    paths: {
      "/pets": {
        summary: "pets collection",
        parameters: [{ $ref: "#/components/parameters/Limit" }],
        get: {
          operationId: "list_pets",
          tags: ["pet"],
          parameters: [{ $ref: "#/components/parameters/Filter" }],
          responses: {
            "200": { $ref: "#/components/responses/PetList" },
          },
          callbacks: { evt: { $ref: "#/components/callbacks/MyCallback" } },
        },
        post: {
          operationId: "create_pet",
          tags: ["pet"],
          requestBody: { $ref: "#/components/requestBodies/PetBody" },
          responses: { "201": { $ref: "#/components/responses/Pet" } },
        },
      },
      "/pets/{id}": {
        get: {
          operationId: "get_pet",
          tags: ["pet"],
          responses: { "200": { $ref: "#/components/responses/Pet" } },
        },
      },
      "/internal": {
        get: { operationId: "internal_op", tags: ["internal"] },
      },
    },
    components: {
      schemas: {
        Pet: { properties: { kind: { $ref: "#/components/schemas/Kind" } } },
        Kind: { type: "string" },
        Unreachable: { type: "string" },
      },
      responses: {
        Pet: {
          description: "a pet",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } },
        },
        PetList: {
          description: "list",
          headers: { "X-Total": { $ref: "#/components/headers/XTotal" } },
          links: { related: { $ref: "#/components/links/GetPet" } },
          content: {
            "application/json": {
              schema: { type: "array", items: { $ref: "#/components/schemas/Pet" } },
              examples: { ex: { $ref: "#/components/examples/PetExample" } },
            },
          },
        },
        Unused: { description: "x" },
      },
      parameters: {
        Limit: { name: "limit", in: "query", schema: { type: "integer" } },
        Filter: { name: "filter", in: "query", schema: { type: "string" } },
        Unused: { name: "u", in: "query", schema: { type: "string" } },
      },
      requestBodies: {
        PetBody: {
          content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } },
        },
        Unused: { content: {} },
      },
      headers: {
        XTotal: { schema: { type: "integer" } },
        Unused: { schema: { type: "string" } },
      },
      examples: {
        PetExample: { value: { kind: "dog" } },
        Unused: { value: {} },
      },
      links: {
        GetPet: { operationId: "get_pet" },
        Unused: { operationId: "x" },
      },
      callbacks: {
        MyCallback: { "{$request.body}": { post: { operationId: "cb" } } },
        Unused: { "{$request.body}": { post: { operationId: "cb2" } } },
      },
      securitySchemes: {
        HTTPBearer: { type: "http", scheme: "bearer" },
        OAuth2: { type: "oauth2", flows: {} },
      },
    },
  }
}

function snipByTag(document: OpenAPIDocument, tag: string) {
  return prune(document, resolveSelection(document, { tags: [tag] }))
}

describe("prune — paths", () => {
  it("keeps only selected methods per path-item", () => {
    const { document: out } = snipByTag(doc(), "pet")
    // /internal is removed entirely (no pet-tagged op).
    expect(out.paths?.["/internal"]).toBeUndefined()
    // /pets keeps get+post plus the shared path-item fields (parameters, summary).
    expect(Object.keys(out.paths?.["/pets"] ?? {}).sort()).toEqual([
      "get",
      "parameters",
      "post",
      "summary",
    ])
    expect(Object.keys(out.paths?.["/pets/{id}"] ?? {})).toEqual(["get"])
  })

  it("keeps path-item-level shared fields when any op is selected", () => {
    const { document: out } = snipByTag(doc(), "pet")
    const pets = out.paths?.["/pets"]
    expect(pets?.summary).toBe("pets collection")
    expect(pets?.parameters).toEqual([{ $ref: "#/components/parameters/Limit" }])
  })

  it("preserves openapi/info/servers/externalDocs/global security verbatim", () => {
    const { document: out } = snipByTag(doc(), "pet")
    expect(out.openapi).toBe("3.1.0")
    expect(out.info).toEqual({ title: "Test", version: "1.0.0" })
    expect(out.servers).toEqual([{ url: "https://api.test" }])
    expect(out.externalDocs).toEqual({ url: "https://docs.test" })
    expect(out.security).toEqual([{ HTTPBearer: [] }])
  })

  it("drops webhooks", () => {
    const { document: out } = snipByTag(doc(), "pet")
    expect(out.webhooks).toBeUndefined()
  })
})

describe("prune — tags", () => {
  it("keeps only tags used by selected ops and present in source", () => {
    const { document: out } = snipByTag(doc(), "pet")
    expect(out.tags?.map((t) => t.name)).toEqual(["pet"])
  })

  it("never synthesises a tag not present in the source", () => {
    // /internal has tag "internal" but we don't select it; "ghost" has no ops.
    const { document: out } = snipByTag(doc(), "pet")
    const names = out.tags?.map((t) => t.name)
    expect(names).not.toContain("internal")
    expect(names).not.toContain("ghost")
  })
})

describe("prune — components keep-pass (transitive + all sections)", () => {
  it("keeps reachable schemas transitively and drops unreachable ones", () => {
    const { document: out } = snipByTag(doc(), "pet")
    const schemas = out.components?.schemas ?? {}
    expect(Object.keys(schemas).sort()).toEqual(["Kind", "Pet"])
    expect(schemas.Unreachable).toBeUndefined()
  })

  it("keeps responses/parameters/requestBodies by reference and drops unused", () => {
    const { document: out } = snipByTag(doc(), "pet")
    expect(Object.keys(out.components?.responses ?? {}).sort()).toEqual(["Pet", "PetList"])
    expect(Object.keys(out.components?.parameters ?? {}).sort()).toEqual(["Filter", "Limit"])
    expect(Object.keys(out.components?.requestBodies ?? {}).sort()).toEqual(["PetBody"])
  })

  it("keeps headers/examples/links/callbacks reached through a response/op", () => {
    const { document: out } = snipByTag(doc(), "pet")
    expect(Object.keys(out.components?.headers ?? {})).toEqual(["XTotal"])
    expect(Object.keys(out.components?.examples ?? {})).toEqual(["PetExample"])
    expect(Object.keys(out.components?.links ?? {})).toEqual(["GetPet"])
    expect(Object.keys(out.components?.callbacks ?? {})).toEqual(["MyCallback"])
  })

  it("keeps securitySchemes referenced by global/op security, drops unused", () => {
    const { document: out } = snipByTag(doc(), "pet")
    expect(Object.keys(out.components?.securitySchemes ?? {})).toEqual(["HTTPBearer"])
  })
})

describe("prune — purity & stats", () => {
  it("does NOT mutate the input document", () => {
    const original = doc()
    const snapshot = structuredClone(original)
    snipByTag(original, "pet")
    expect(original).toEqual(snapshot)
  })

  it("computes correct stats", () => {
    const { stats } = snipByTag(doc(), "pet")
    // 3 operations selected (list_pets, create_pet, get_pet) across 2 paths.
    expect(stats.operations.before).toBe(4)
    expect(stats.operations.after).toBe(3)
    expect(stats.paths.before).toBe(3)
    expect(stats.paths.after).toBe(2)
    expect(stats.components.schemas).toEqual({ before: 3, after: 2 })
    expect(stats.components.responses).toEqual({ before: 3, after: 2 })
    expect(stats.components.parameters).toEqual({ before: 3, after: 2 })
    expect(stats.components.requestBodies).toEqual({ before: 2, after: 1 })
    expect(stats.components.headers).toEqual({ before: 2, after: 1 })
    expect(stats.components.securitySchemes).toEqual({ before: 2, after: 1 })
    expect(stats.bytes.after).toBeLessThan(stats.bytes.before)
    expect(stats.refs.internalFollowed).toBeGreaterThan(0)
  })

  it("selecting a single operation keeps its transitive closure", () => {
    const { document: out, stats } = prune(
      doc(),
      resolveSelection(doc(), { operations: ["get_pet"] }),
    )
    expect(stats.operations.after).toBe(1)
    // get_pet -> response Pet -> schema Pet -> Kind
    expect(Object.keys(out.components?.schemas ?? {}).sort()).toEqual(["Kind", "Pet"])
    expect(out.components?.responses).toHaveProperty("Pet")
  })

  it("HEAD/OPTIONS methods are retained when selected", () => {
    const document: OpenAPIDocument = {
      openapi: "3.1.0",
      paths: {
        "/x": {
          head: { operationId: "head_x" },
          options: { operationId: "opts_x" },
          get: { operationId: "get_x" },
        },
      },
    }
    const { document: out } = prune(
      document,
      resolveSelection(document, { operations: ["head_x", "opts_x"] }),
    )
    expect(Object.keys(out.paths?.["/x"] ?? {}).sort()).toEqual(["head", "options"])
  })
})

describe("prune — path-item $ref", () => {
  it("keeps the referenced path-item so the ref does not dangle", () => {
    const document: OpenAPIDocument = {
      openapi: "3.1.0",
      paths: {
        "/alias": { $ref: "#/paths/~1real", get: { operationId: "alias_get" } },
        "/real": { get: { operationId: "real_get" } },
        "/unused": { get: { operationId: "unused_get" } },
      },
    }
    const { document: out, stats } = prune(
      document,
      resolveSelection(document, { operations: ["alias_get"] }),
    )
    expect(out.paths?.["/alias"]?.$ref).toBe("#/paths/~1real")
    expect(Object.keys(out.paths?.["/real"] ?? {})).toEqual(["get"])
    expect(out.paths?.["/unused"]).toBeUndefined()
    expect(stats.operations.after).toBe(2) // alias_get + real_get (kept for the ref)
  })

  it("follows path-item $ref chains", () => {
    const document: OpenAPIDocument = {
      openapi: "3.1.0",
      paths: {
        "/a": { $ref: "#/paths/~1b", get: { operationId: "a" } },
        "/b": { $ref: "#/paths/~1c" },
        "/c": { get: { operationId: "c" } },
      },
    }
    const { document: out } = prune(document, resolveSelection(document, { operations: ["a"] }))
    expect(Object.keys(out.paths ?? {}).sort()).toEqual(["/a", "/b", "/c"])
  })

  it("throws DanglingRefError via prune when a kept op refs a missing component", () => {
    const document: OpenAPIDocument = {
      openapi: "3.1.0",
      paths: {
        "/x": {
          get: {
            operationId: "x",
            responses: { "200": { $ref: "#/components/responses/Missing" } },
          },
        },
      },
    }
    expect(() => prune(document, resolveSelection(document, { operations: ["x"] }))).toThrow(
      DanglingRefError,
    )
  })

  it("keeps a component literally named __proto__", () => {
    // JSON.parse produces an own "__proto__" property (an object literal would set the prototype).
    const document = JSON.parse(
      '{"openapi":"3.1.0","paths":{"/x":{"get":{"operationId":"x","responses":{"200":{"$ref":"#/components/schemas/__proto__"}}}}},"components":{"schemas":{"__proto__":{"type":"string"}}}}',
    ) as OpenAPIDocument
    const { document: out } = prune(document, resolveSelection(document, { operations: ["x"] }))
    const schemas = out.components?.schemas as Record<string, unknown> | undefined
    expect(Object.keys(schemas ?? {})).toContain("__proto__")
    expect(Object.getOwnPropertyDescriptor(schemas ?? {}, "__proto__")?.value).toEqual({
      type: "string",
    })
  })

  it("preserves x-* extensions and custom top-level keys in output", () => {
    const document: OpenAPIDocument = {
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      paths: { "/x": { get: { operationId: "x", tags: ["t"] } } },
      tags: [{ name: "t" }],
      "x-custom": { meta: true },
      "x-org": { team: "platform" },
    }
    const { document: out } = prune(document, resolveSelection(document, { tags: ["t"] }))
    expect(out["x-custom"]).toEqual({ meta: true })
    expect(out["x-org"]).toEqual({ team: "platform" })
  })

  it("does not crash when a referenced securityScheme key is missing", () => {
    const document: OpenAPIDocument = {
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      security: [{ MissingScheme: [] }],
      paths: { "/x": { get: { operationId: "x", tags: ["t"] } } },
      tags: [{ name: "t" }],
      components: { securitySchemes: { RealScheme: { type: "http", scheme: "bearer" } } },
    }
    const { document: out } = prune(document, resolveSelection(document, { tags: ["t"] }))
    // MissingScheme is referenced but doesn't exist — should not crash, should not appear.
    expect(out.components?.securitySchemes).toBeUndefined()
  })
})
