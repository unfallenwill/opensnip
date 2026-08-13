import { execFileSync, execSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { beforeAll, describe, expect, it } from "vitest"

const CLI = path.resolve("dist/cli.mjs")
const REAL = path.resolve("openapi.json")

let tmp: string

beforeAll(() => {
  if (!existsSync(CLI)) execSync("npm run build", { stdio: "inherit" })
  tmp = mkdtempSync(path.join(tmpdir(), "opensnip-"))
})

interface RunResult {
  stdout: string
  stderr: string
  code: number | null
}

function run(args: string[], input?: string): RunResult {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      input,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
    return { stdout, stderr: "", code: 0 }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number }
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.status ?? null }
  }
}

function countOps(doc: { paths?: Record<string, Record<string, unknown>> }): number {
  const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"])
  let n = 0
  for (const item of Object.values(doc.paths ?? {})) {
    for (const k of Object.keys(item)) if (methods.has(k)) n++
  }
  return n
}

describe("cli — core flows", () => {
  it("reads a JSON file and writes JSON to stdout (default format preserved)", () => {
    const { stdout, code } = run([REAL, "--operation", "get_canvas_details"])
    expect(code).toBe(0)
    const doc = JSON.parse(stdout)
    expect(doc.openapi).toBe("3.1.0")
    expect(countOps(doc)).toBe(1)
  })

  it("reads from stdin", () => {
    const input = readFileSync(REAL, "utf8")
    const { stdout, code } = run(["--operation", "get_canvas_details", "--format", "json"], input)
    expect(code).toBe(0)
    expect(countOps(JSON.parse(stdout))).toBe(1)
  })

  it("-o writes to a file and exits 0", () => {
    const out = path.join(tmp, "out.json")
    const { stdout, code } = run([REAL, "--tag", "画布管理", "-o", out])
    expect(code).toBe(0)
    expect(stdout).toBe("")
    const doc = JSON.parse(readFileSync(out, "utf8"))
    expect(countOps(doc)).toBe(5)
  })

  it("--endpoint selects an exact method + path (trailing slash verbatim)", () => {
    const { stdout, code } = run([REAL, "--endpoint", "POST /api/v1/canvas/", "--format", "json"])
    expect(code).toBe(0)
    const doc = JSON.parse(stdout)
    expect(countOps(doc)).toBe(1)
    expect(doc.paths["/api/v1/canvas/"].post).toBeDefined()
  })
})

describe("cli — output format", () => {
  it("--format yaml produces YAML", () => {
    const { stdout, code } = run([REAL, "--operation", "get_canvas_details", "--format", "yaml"])
    expect(code).toBe(0)
    expect(stdout.trimStart().startsWith("openapi:")).toBe(true)
  })

  it("--format json overrides YAML-named output", () => {
    const out = path.join(tmp, "forced.json")
    run([REAL, "--operation", "get_canvas_details", "-o", out, "--format", "json"])
    // output is JSON regardless
    expect(() => JSON.parse(readFileSync(out, "utf8"))).not.toThrow()
  })

  it("--pretty pretty-prints JSON", () => {
    const min = run([REAL, "--operation", "get_canvas_details", "--format", "json"]).stdout
    const pretty = run([
      REAL,
      "--operation",
      "get_canvas_details",
      "--format",
      "json",
      "--pretty",
    ]).stdout
    expect(pretty.length).toBeGreaterThan(min.length)
    expect(pretty).toContain('\n  "')
  })
})

describe("cli — dry-run", () => {
  it("prints a stats report and no spec body", () => {
    const { stdout, code } = run([REAL, "--tag", "画布管理", "--dry-run"])
    expect(code).toBe(0)
    expect(stdout).toContain("Selected:")
    expect(stdout).toContain("Bytes:")
    // No spec body: the report doesn't start with a JSON object.
    expect(stdout.trimStart().startsWith("{")).toBe(false)
  })
})

describe("cli — validate", () => {
  it("--validate passes on valid output", () => {
    const { code, stderr } = run([
      REAL,
      "--operation",
      "get_canvas_details",
      "--validate",
      "--format",
      "json",
    ])
    expect(code).toBe(0)
    expect(stderr).not.toContain("Validation failed")
  })

  it("--validate exits 1 when swagger-parser rejects the output", () => {
    // Selection succeeds, but the response object lacks the required `description`,
    // which swagger-parser flags as an OpenAPI spec violation.
    const bad = path.join(tmp, "badres.json")
    const doc = {
      openapi: "3.0.0",
      info: { title: "t", version: "1" },
      paths: { "/x": { get: { operationId: "g", responses: { "200": {} } } } },
    }
    writeFileSync(bad, JSON.stringify(doc))
    const { code, stderr } = run([bad, "--operation", "g", "--validate", "--format", "json"])
    expect(code).toBe(1)
    expect(stderr).toContain("Validation failed")
  })
})

describe("cli — exit codes", () => {
  it("zero-match selection exits 3", () => {
    const { code, stderr } = run([REAL, "--operation", "does_not_exist"])
    expect(code).toBe(3)
    expect(stderr).toContain("0 selected")
  })

  it("no selector exits 2", () => {
    const { code, stderr } = run([REAL])
    expect(code).toBe(2)
    expect(stderr).toContain("No selector")
  })

  it("unknown flag exits 2", () => {
    const { stderr, code } = run([REAL, "--bogus"])
    expect(code).toBe(2)
    expect(stderr).toContain("Unknown option")
  })

  it("invalid --format value exits 2", () => {
    const { code } = run([REAL, "--operation", "get_canvas_details", "--format", "xml"])
    expect(code).toBe(2)
  })

  it("flag missing its value exits 2", () => {
    const { stderr, code } = run([REAL, "--operation"])
    expect(code).toBe(2)
    expect(stderr).toContain("requires a value")
  })

  it("does not swallow a following flag as a value (--operation --pretty)", () => {
    const { stderr, code } = run([REAL, "--operation", "--pretty"])
    expect(code).toBe(2)
    expect(stderr).toContain("requires a value")
  })

  it("invalid --endpoint exits 2", () => {
    const { code } = run([REAL, "--endpoint", "nonsense"])
    expect(code).toBe(2)
  })

  it("--help exits 0", () => {
    const { code, stdout } = run(["--help"])
    expect(code).toBe(0)
    expect(stdout).toContain("opensnip")
  })

  it("--help works with -h shorthand", () => {
    const { code, stdout } = run(["-h"])
    expect(code).toBe(0)
    expect(stdout).toContain("Selection")
  })
})

describe("cli — exclude", () => {
  it("--exclude-operation removes one operation from a tag selection", () => {
    const { stdout, code } = run([
      REAL,
      "--tag",
      "画布管理",
      "--exclude-operation",
      "create_canvas_endpoint_api_v1_canvas__post",
      "--format",
      "json",
    ])
    expect(code).toBe(0)
    expect(countOps(JSON.parse(stdout))).toBe(4) // 5 in tag - 1 excluded
  })
})

describe("cli — friendly error handling", () => {
  it("trims a stray leading space on the input path", () => {
    const { code, stderr } = run([
      ` ${REAL}`,
      "--operation",
      "get_canvas_details",
      "--format",
      "json",
    ])
    expect(code).toBe(0)
    expect(stderr).toBe("")
  })

  it("reports a friendly message for a missing input file (exit 1)", () => {
    const missing = path.join(tmp, "does-not-exist.json")
    const { code, stderr } = run([missing, "--operation", "x"])
    expect(code).toBe(1)
    expect(stderr).toContain("Input file not found:")
    expect(stderr).toContain(missing)
  })

  it("reports a friendly message for unparseable input (exit 1)", () => {
    const broken = path.join(tmp, "broken.json")
    writeFileSync(broken, "{ this is not valid json")
    const { code, stderr } = run([broken, "--operation", "x"])
    expect(code).toBe(1)
    expect(stderr).toContain("Failed to parse input as json")
  })

  it("reports a friendly message when the output directory is missing (exit 1)", () => {
    const out = path.join(tmp, "no-such-dir", "out.json")
    const { code, stderr } = run([REAL, "--operation", "get_canvas_details", "-o", out])
    expect(code).toBe(1)
    expect(stderr).toContain("Cannot write output")
  })
})
