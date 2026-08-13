import { describe, it, expect } from "vitest";
import {
  collectReachableRefs,
  resolvePointer,
  decodePointer,
  assertNoDanglingInternalRefs,
  type RefRoot,
} from "../src/refs";
import { DanglingRefError } from "../src/types";

describe("decodePointer (RFC 6901)", () => {
  it("decodes a normal pointer", () => {
    expect(decodePointer("/components/schemas/Foo")).toEqual(["components", "schemas", "Foo"]);
  });

  it("unescapes ~1 to / in path-template names", () => {
    expect(decodePointer("/paths/~1api~1v1~1foo")).toEqual(["paths", "/api/v1/foo"]);
  });

  it("unescapes ~0 to ~", () => {
    expect(decodePointer("/a~0b")).toEqual(["a~b"]);
  });

  it("handles the empty pointer and root slash", () => {
    expect(decodePointer("")).toEqual([]);
    expect(decodePointer("/")).toEqual([""]);
  });
});

describe("resolvePointer", () => {
  const doc: RefRoot = {
    paths: { "/api/v1/foo": { get: { operationId: "foo" } } },
    components: { schemas: { Foo: { type: "string" } } },
  };

  it("resolves a components pointer", () => {
    expect(resolvePointer(doc, "#/components/schemas/Foo")).toEqual({ type: "string" });
  });

  it("resolves a path pointer that needs ~1 unescaping", () => {
    expect(resolvePointer(doc, "#/paths/~1api~1v1~1foo/get")).toEqual({ operationId: "foo" });
  });

  it("returns undefined for a missing target", () => {
    expect(resolvePointer(doc, "#/components/schemas/Missing")).toBeUndefined();
  });

  it("returns the whole document for '#'", () => {
    expect(resolvePointer(doc, "#")).toBe(doc);
  });
});

describe("collectReachableRefs", () => {
  it("walks the transitive closure and leaves unreachable components behind", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          A: { properties: { b: { $ref: "#/components/schemas/B" } } },
          B: { properties: { c: { $ref: "#/components/schemas/C" } } },
          C: { type: "string" },
          X: { type: "string" }, // unreachable
        },
      },
    };
    const { internal } = collectReachableRefs([{ $ref: "#/components/schemas/A" }], doc);
    expect(internal.has("#/components/schemas/A")).toBe(true);
    expect(internal.has("#/components/schemas/B")).toBe(true);
    expect(internal.has("#/components/schemas/C")).toBe(true);
    expect(internal.has("#/components/schemas/X")).toBe(false);
  });

  it("terminates on a two-node cycle A -> B -> A and keeps both", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          A: { properties: { b: { $ref: "#/components/schemas/B" } } },
          B: { properties: { a: { $ref: "#/components/schemas/A" } } },
        },
      },
    };
    const { internal } = collectReachableRefs([{ $ref: "#/components/schemas/A" }], doc);
    expect(internal.has("#/components/schemas/A")).toBe(true);
    expect(internal.has("#/components/schemas/B")).toBe(true);
    expect(internal.size).toBe(2);
  });

  it("terminates on a three-node cycle C -> D -> E -> C and keeps all three", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          C: { properties: { d: { $ref: "#/components/schemas/D" } } },
          D: { properties: { e: { $ref: "#/components/schemas/E" } } },
          E: { properties: { c: { $ref: "#/components/schemas/C" } } },
        },
      },
    };
    const { internal } = collectReachableRefs([{ $ref: "#/components/schemas/C" }], doc);
    expect(internal.size).toBe(3);
    for (const k of ["C", "D", "E"]) {
      expect(internal.has(`#/components/schemas/${k}`)).toBe(true);
    }
  });

  it("collects discriminator.mapping refs (the key case a naive walker misses)", () => {
    // Pet references Dog ONLY through discriminator.mapping (no $ref / oneOf).
    const doc: RefRoot = {
      components: {
        schemas: {
          Pet: {
            type: "object",
            discriminator: {
              propertyName: "kind",
              mapping: { dog: "#/components/schemas/Dog" },
            },
          },
          Dog: { type: "object" },
        },
      },
    };
    const { internal } = collectReachableRefs([{ $ref: "#/components/schemas/Pet" }], doc);
    expect(internal.has("#/components/schemas/Dog")).toBe(true);
    expect(internal.has("#/components/schemas/Pet")).toBe(true);
  });

  it("records external refs but never follows them", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          A: { $ref: "https://example.com/schemas/external.json#/Foo" },
          B: { $ref: "./local.yaml#/Bar" },
        },
      },
    };
    const { internal, external } = collectReachableRefs(
      [{ $ref: "#/components/schemas/A" }, { $ref: "#/components/schemas/B" }],
      doc,
    );
    expect(external.has("https://example.com/schemas/external.json#/Foo")).toBe(true);
    expect(external.has("./local.yaml#/Bar")).toBe(true);
    expect(internal.size).toBe(2); // A and B only; externals added no new internal refs
  });

  it("walks allOf / oneOf / anyOf / items / additionalProperties generically", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          Root: {
            allOf: [{ $ref: "#/components/schemas/A" }],
            oneOf: [{ $ref: "#/components/schemas/B" }],
            anyOf: [{ $ref: "#/components/schemas/C" }],
            items: { $ref: "#/components/schemas/D" },
            additionalProperties: { $ref: "#/components/schemas/E" },
          },
          A: { type: "string" },
          B: { type: "string" },
          C: { type: "string" },
          D: { type: "string" },
          E: { type: "string" },
        },
      },
    };
    const { internal } = collectReachableRefs([{ $ref: "#/components/schemas/Root" }], doc);
    for (const k of ["Root", "A", "B", "C", "D", "E"]) {
      expect(internal.has(`#/components/schemas/${k}`)).toBe(true);
    }
  });
});

describe("assertNoDanglingInternalRefs", () => {
  it("passes on a document whose internal refs all resolve", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          A: { $ref: "#/components/schemas/B" },
          B: { type: "string" },
        },
      },
    };
    expect(() => assertNoDanglingInternalRefs(doc)).not.toThrow();
  });

  it("throws DanglingRefError when an internal ref is missing", () => {
    const doc: RefRoot = {
      components: { schemas: { A: { $ref: "#/components/schemas/Missing" } } },
    };
    expect(() => assertNoDanglingInternalRefs(doc)).toThrow(DanglingRefError);
  });

  it("ignores external refs", () => {
    const doc: RefRoot = {
      components: { schemas: { A: { $ref: "https://example.com/X" } } },
    };
    expect(() => assertNoDanglingInternalRefs(doc)).not.toThrow();
  });

  it("flags a dangling discriminator.mapping target", () => {
    const doc: RefRoot = {
      components: {
        schemas: {
          Pet: {
            discriminator: { propertyName: "kind", mapping: { dog: "#/components/schemas/Missing" } },
          },
        },
      },
    };
    expect(() => assertNoDanglingInternalRefs(doc)).toThrow(DanglingRefError);
  });
});
