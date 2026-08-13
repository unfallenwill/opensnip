import { describe, expect, it } from "vitest"
import { listOperations } from "../src/list"
import type { OpenAPIDocument } from "../src/types"

function doc(): OpenAPIDocument {
  return {
    openapi: "3.1.0",
    paths: {
      "/pets": {
        get: { operationId: "list_pets", tags: ["pets"] },
        post: { operationId: "create_pet", tags: ["pets", "admin"] },
      },
      "/pets/{id}": {
        get: { operationId: "get_pet", tags: ["pets"] },
      },
      "/health": {
        get: { operationId: "health" },
      },
    },
  }
}

describe("listOperations", () => {
  it("groups operations by tag, multi-tag ops appear in each group", () => {
    const groups = listOperations(doc())
    const names = groups.map((g) => g.tag)
    expect(names).toEqual(["(无标签)", "admin", "pets"])
    const pets = groups.find((g) => g.tag === "pets")
    expect(pets?.operations.length).toBe(3) // list_pets, create_pet (also admin), get_pet
    const admin = groups.find((g) => g.tag === "admin")
    expect(admin?.operations.length).toBe(1)
    const untagged = groups.find((g) => g.tag === "(无标签)")
    expect(untagged?.operations.map((o) => o.operationId)).toEqual(["health"])
  })

  it("sorts operations within a group by path then method", () => {
    const groups = listOperations(doc())
    const pets = groups.find((g) => g.tag === "pets")
    expect(pets?.operations.map((o) => o.operationId)).toEqual([
      "list_pets",
      "create_pet",
      "get_pet",
    ])
  })

  it("filters by tag", () => {
    const groups = listOperations(doc(), { tag: "admin" })
    expect(groups.map((g) => g.tag)).toEqual(["admin"])
    expect(groups[0]?.operations.map((o) => o.operationId)).toEqual(["create_pet"])
  })

  it("filters by search substring (case-insensitive) on operationId", () => {
    const groups = listOperations(doc(), { search: "GET_PET" })
    expect(groups.flatMap((g) => g.operations.map((o) => o.operationId))).toEqual(["get_pet"])
  })

  it("filters by search substring on path", () => {
    const groups = listOperations(doc(), { search: "health" })
    expect(groups.flatMap((g) => g.operations.map((o) => o.operationId))).toEqual(["health"])
  })

  it("returns empty when search matches nothing", () => {
    expect(listOperations(doc(), { search: "zzz" })).toEqual([])
  })

  it("handles missing operationId and empty tags gracefully", () => {
    const bare: OpenAPIDocument = {
      openapi: "3.1.0",
      paths: { "/x": { get: {} } },
    }
    const groups = listOperations(bare)
    expect(groups[0]?.tag).toBe("(无标签)")
    expect(groups[0]?.operations[0]?.operationId).toBeUndefined()
  })
})
