/**
 * Opt-in full validation, exposed via the `opensnip/validate` subpath.
 *
 * Uses `@apidevtools/swagger-parser`. Validation runs on a DEEP CLONE because
 * swagger-parser dereferences `$ref`s in place by default, and OpenSnip's
 * contract is that the output retains `$ref`s exactly as written.
 *
 * This module pulls in swagger-parser and is therefore intentionally kept out
 * of the zero-dependency core (`opensnip`). The CLI bundles it directly.
 */

import SwaggerParser from "@apidevtools/swagger-parser";
import type { OpenAPI } from "openapi-types";
import type { OpenAPIDocument } from "./types";

/**
 * Validate an OpenAPI document with swagger-parser. Rejects on structural
 * errors or unresolvable refs. The input document is never mutated.
 *
 * Note: swagger-parser will attempt to resolve *external* `$ref`s (URLs / file
 * paths) during validation; specs with unresolvable externals should not use
 * `--validate`, or should be validated after external refs are resolved.
 */
export async function validateDocument(document: OpenAPIDocument): Promise<void> {
  const clone = structuredClone(document);
  await SwaggerParser.validate(clone as unknown as OpenAPI.Document, {
    dereference: { circular: "ignore" },
    continueOnError: false,
  });
}
