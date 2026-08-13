import { describe, it, expect } from "vitest";
import { validateDocument } from "../src/validate";
import { snip } from "../src/index";
import type { OpenAPIDocument } from "../src/types";

function validDoc(): OpenAPIDocument {
  return {
    openapi: "3.0.0",
    info: { title: "T", version: "1.0.0" },
    paths: {
      "/pets": {
        get: {
          operationId: "list",
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } },
            },
          },
        },
      },
    },
    components: { schemas: { Pet: { type: "object" } } },
  };
}

describe("validateDocument", () => {
  it("resolves on a valid document", async () => {
    const out = snip(validDoc(), { operations: ["list"] });
    await expect(validateDocument(out.document)).resolves.toBeUndefined();
  });

  it("rejects a malformed document (missing info)", async () => {
    const bad = { openapi: "3.0.0", paths: {} } as unknown as OpenAPIDocument;
    await expect(validateDocument(bad)).rejects.toThrow();
  });

  it("does not mutate the input document", async () => {
    const doc = validDoc();
    const before = structuredClone(doc);
    await validateDocument(doc).catch(() => {});
    expect(doc).toEqual(before);
  });

  it("does not dereference $ref in the input (kept as-is)", async () => {
    const out = snip(validDoc(), { operations: ["list"] });
    await validateDocument(out.document).catch(() => {});
    // The $ref string must still be present after validation.
    const text = JSON.stringify(out.document);
    expect(text).toContain('"$ref":"#/components/schemas/Pet"');
  });
});
