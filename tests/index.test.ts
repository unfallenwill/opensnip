import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { snip } from "../src/index";
import { assertNoDanglingInternalRefs } from "../src/refs";
import { parseSpec } from "../src/parse";
import type { OpenAPIDocument, SnipSelector } from "../src/types";

const REAL = JSON.parse(readFileSync("openapi.json", "utf8")) as OpenAPIDocument;
const fx = (name: string): OpenAPIDocument =>
  JSON.parse(readFileSync(path.join("tests/fixtures", name), "utf8")) as OpenAPIDocument;

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "trace"];
function countOps(doc: OpenAPIDocument): number {
  let n = 0;
  for (const item of Object.values(doc.paths ?? {})) {
    for (const k of Object.keys(item ?? {})) if (METHODS.includes(k)) n++;
  }
  return n;
}

/** snip + assert no dangling internal refs (the always-on invariant already ran,
 *  but this makes the guarantee explicit per test). */
function snipClean(doc: OpenAPIDocument, sel: SnipSelector) {
  const res = snip(doc, sel);
  expect(() => assertNoDanglingInternalRefs(res.document)).not.toThrow();
  return res;
}

describe("integration — real openapi.json", () => {
  it("selects by tag, reduces ops and bytes, keeps no dangling refs", () => {
    const { document: out, stats } = snipClean(REAL, { tags: ["画布管理"] });
    expect(stats.operations.after).toBeLessThan(stats.operations.before);
    expect(stats.bytes.after).toBeLessThan(stats.bytes.before);
    expect(countOps(out)).toBe(stats.operations.after);
  });

  it("selects a single operationId and keeps its transitive closure", () => {
    const { document: out, stats } = snipClean(REAL, { operations: ["get_canvas_details"] });
    expect(countOps(out)).toBe(1);
    expect(stats.components.schemas.after).toBeGreaterThan(0);
  });

  it("selects by path glob, keeping only matching paths", () => {
    const { document: out } = snipClean(REAL, { paths: ["/api/v1/canvas/**"] });
    for (const p of Object.keys(out.paths ?? {})) {
      expect(p.startsWith("/api/v1/canvas")).toBe(true);
    }
  });

  it("selects by exact endpoint with a trailing slash", () => {
    const { document: out } = snipClean(REAL, {
      endpoints: [{ method: "POST", path: "/api/v1/canvas/" }],
    });
    expect(countOps(out)).toBe(1);
    expect(out.paths?.["/api/v1/canvas/"]?.post).toBeDefined();
  });

  it("subtracts an excluded operation from a tag selection", () => {
    const base = snipClean(REAL, { tags: ["画布管理"] });
    const excluded = snipClean(REAL, {
      tags: ["画布管理"],
      exclude: { operations: ["create_canvas_endpoint_api_v1_canvas__post"] },
    });
    expect(countOps(excluded.document)).toBe(countOps(base.document) - 1);
  });

  it("exclude-only keeps everything except the excluded", () => {
    const { document: out, stats } = snipClean(REAL, { exclude: { tags: ["internal"] } });
    expect(stats.operations.after).toBe(stats.operations.before); // nothing had that tag → all kept
    void out;
  });

  it("is idempotent: snipping the output again yields the same operation set", () => {
    const sel: SnipSelector = { tags: ["画布管理"] };
    const first = snip(REAL, sel);
    const second = snip(first.document, sel);
    expect(countOps(second.document)).toBe(countOps(first.document));
  });

  it("validate-passes on a snipped real fragment (no structural errors)", async () => {
    const { validateDocument } = await import("../src/validate");
    const { document: out } = snipClean(REAL, { operations: ["get_canvas_details"] });
    await expect(validateDocument(out)).resolves.toBeUndefined();
  });
});

describe("integration — polymorphic / discriminator", () => {
  it("keeps oneOf members and discriminator.mapping targets", () => {
    const { document: out } = snipClean(fx("polymorphic.json"), { operations: ["list_pets"] });
    const schemas = Object.keys(out.components?.schemas ?? {});
    // Pet, Dog, Cat (via oneOf AND mapping), Animal (via Dog/Cat allOf).
    for (const s of ["Pet", "Dog", "Cat", "Animal"]) {
      expect(schemas).toContain(s);
    }
  });

  it("keeps oneOf members even without a mapping table", () => {
    const { document: out } = snipClean(fx("polymorphic.json"), { operations: ["list_shapes"] });
    const schemas = Object.keys(out.components?.schemas ?? {});
    for (const s of ["Shape", "Circle", "Square"]) {
      expect(schemas).toContain(s);
    }
    // Pets are not referenced by shapes.
    expect(schemas).not.toContain("Dog");
  });
});

describe("integration — circular refs", () => {
  it("terminates and keeps the self-referencing schema", () => {
    const { document: out, stats } = snipClean(fx("circular-schema.json"), {
      operations: ["get_tree"],
    });
    expect(out.components?.schemas?.Node).toBeDefined();
    expect(stats.refs.internalFollowed).toBeGreaterThan(0);
  });
});

describe("integration — external refs (pass-through)", () => {
  it("keeps internal schemas and leaves external $refs untouched", () => {
    const yaml = readFileSync("tests/fixtures/external-refs.yaml", "utf8");
    const doc = parseSpec(yaml, "yaml");
    const { document: out, stats } = snipClean(doc, {
      operations: ["list_widgets", "list_gadgets"],
    });
    expect(out.components?.schemas?.Widget).toBeDefined();
    expect(stats.refs.externalSeen).toBeGreaterThan(0);
    // The external ref strings survive verbatim in the output.
    const text = JSON.stringify(out);
    expect(text).toContain("https://example.com/schemas/Gadget.json");
    expect(text).toContain("./widget-spec.json#/definition");
  });
});

describe("integration — security variety", () => {
  it("keeps schemes referenced by op-level and global security, drops unused", () => {
    // admin_get uses OAuth2 (op override); the global ApiKey is also retained
    // because the top-level `security` field is kept verbatim and references it.
    const { document: out } = snipClean(fx("security-variety.json"), {
      operations: ["admin_get"],
    });
    const schemes = Object.keys(out.components?.securitySchemes ?? {});
    expect(schemes).toContain("OAuth2");
    expect(schemes).toContain("ApiKey");
    expect(schemes).not.toContain("Basic");
  });

  it("keeps the global scheme for an op that inherits it", () => {
    const { document: out } = snipClean(fx("security-variety.json"), {
      operations: ["default_get"],
    });
    const schemes = Object.keys(out.components?.securitySchemes ?? {});
    expect(schemes).toContain("ApiKey");
    expect(schemes).not.toContain("OAuth2");
  });
});

describe("integration — OAS 3.1 idioms", () => {
  it("walks additionalProperties-as-schema and keeps the target", () => {
    const { document: out } = snipClean(fx("oas31-idioms.json"), {
      operations: ["get_thing"],
    });
    const schemas = Object.keys(out.components?.schemas ?? {});
    expect(schemas).toContain("Thing");
    expect(schemas).toContain("MetaValue"); // reached via additionalProperties: { $ref }
    expect(schemas).not.toContain("Unused");
  });
});
