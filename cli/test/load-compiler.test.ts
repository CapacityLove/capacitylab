import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { capabilityRefusal, requirementsOf } from "../../shared/requirements.js"
import { workloadDataInputIssues } from "../contracts/workload-data.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { compileExecutionSpec, parseDurationSeconds, parseStages } from "../spec.js"
import { parseEnvFile, resolveSecrets } from "../secrets.js"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-load-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

// Minimal valid 2-byte JPEG-like binary fixture
const FAKE_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])

function writeWeightedFolder(root: string) {
  mkdirSync(join(root, "data"), { recursive: true })
  writeFileSync(
    join(root, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
data:
  sample:
    path: "data/sample.jpg"
    filename: "sample.jpg"
    contentType: "image/jpeg"
  items: "data/items.csv"
secrets:
  - API_TOKEN
---

Example weighted workload with image upload and secret.
`,
    "utf8",
  )
  writeFileSync(join(root, "data/sample.jpg"), FAKE_JPEG)
  writeFileSync(join(root, "data/items.csv"), "sku,photo\nshoe-1,sample\n", "utf8")
  writeFileSync(
    join(root, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
$self: "https://shop.example.com/LOAD/shop.arazzo.yaml"
info:
  title: "Shop weighted load"
  description: "Weighted browse + upload"
  version: "1"
sourceDescriptions:
  - name: "target"
    url: "./openapi.yaml"
    type: "openapi"
workflows:
  - workflowId: "browse"
    summary: "Browse catalog"
    steps:
      - stepId: "list"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1catalog/get"
        successCriteria:
          - condition: "$statusCode == 200"
  - workflowId: "upload"
    summary: "Upload product photo"
    inputs:
      type: "object"
      properties:
        row:
          type: "object"
        token:
          type: "string"
    steps:
      - stepId: "create"
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1products/post"
        parameters:
          - name: "Authorization"
            in: "header"
            value: "Bearer {$inputs.token}"
        requestBody:
          contentType: "multipart/form-data"
          payload:
            - name: "sku"
              value: ""
            - file: "sample"
              name: "photo"
          replacements:
            - target: "/0/value"
              value: "$inputs.row#/sku"
            - target: "/1/file"
              value: "$inputs.row#/photo"
        successCriteria:
          - condition: "$statusCode == 201"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model:
    kind: "open"
    nominalRate: 10
  mix:
    browse: 80
    upload: 20
  objective:
    kind: "none"
  units:
    browse:
      one: "просмотр"
      many: "просмотров"
    upload:
      one: "загрузка"
      many: "загрузок"
  inputs:
    upload:
      row:
        data: "items"
        kind: "row"
        order: "sequential"
      token:
        kind: "secret"
        name: "API_TOKEN"
  secrets:
    - "API_TOKEN"
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
    "utf8",
  )
}

describe("LOAD folder parsing and execution-spec compilation", () => {
  test("parses weighted workflows, CSV rows, binary image and secrets, and splits RPS by mix weights", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)

    const parsed = readLoadFolder(dir)
    expect(Result.isSuccess(parsed)).toBe(true)
    if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))

    expect(parsed.success.secretNames).toEqual(["API_TOKEN"])
    expect(parsed.success.parsedData["items"]).toEqual([{ sku: "shoe-1", photo: "sample" }])
    expect(parsed.success.binaryFiles["sample"]?.bytes).toBe(FAKE_JPEG.length)
    expect(parsed.success.binaryFiles["sample"]?.content).toBe(Buffer.from(FAKE_JPEG).toString("base64"))

    const compiled = compileExecutionSpec(parsed.success, {
      target: "https://shop.example.com/",
      rps: 50,
      durationSeconds: 60,
    })
    expect(Result.isSuccess(compiled)).toBe(true)
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)

    // Weights 80 / 20 -> 40 rps and 10 rps
    const byId = Object.fromEntries(compiled.success.workflows.map((w) => [w.id, w]))
    expect(byId["browse"]?.share).toBeCloseTo(0.8)
    expect(byId["browse"]?.peakRps).toBeCloseTo(40)
    expect(byId["upload"]?.share).toBeCloseTo(0.2)
    expect(byId["upload"]?.peakRps).toBeCloseTo(10)

    // Secret slots are mapped; secret values never appear in the plan JSON
    expect(compiled.success.secretSlots).toEqual({ API_TOKEN: "CAPACITYLAB_SECRET_0" })
    const specText = JSON.stringify(compiled.success.plan)
    expect(specText).toContain("CAPACITYLAB_SECRET_0")
    expect(specText).toContain(Buffer.from(FAKE_JPEG).toString("base64"))
  })

  test("--adaptive-hold puts adaptiveHold in the plan; a smoke run or a schedule of ramps only is refused", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)
    const parsed = readLoadFolder(dir)
    if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))
    const stages = Result.getOrThrow(parseStages("10:10s,10:60s,20:10s,20:60s"))
    const compiled = compileExecutionSpec(parsed.success, {
      target: "https://shop.example.com",
      stages,
      startRps: 0,
      adaptiveHold: true,
    })
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    expect(compiled.success.plan.adaptiveHold).toEqual({ minSeconds: 20 })
    // The holds keep their full length in the plan: the price and the window are for hold.max.
    expect(compiled.success.totalDurationSeconds).toBe(140)
    expect(
      compileExecutionSpec(parsed.success, { target: "https://shop.example.com", stages }).pipe(Result.getOrThrow).plan
        .adaptiveHold,
    ).toBeUndefined()

    const smoke = compileExecutionSpec(parsed.success, {
      target: "https://shop.example.com",
      smoke: true,
      adaptiveHold: true,
    })
    expect(Result.isFailure(smoke) && smoke.failure).toContain("--smoke")
    const ramps = compileExecutionSpec(parsed.success, {
      target: "https://shop.example.com",
      stages: Result.getOrThrow(parseStages("10:30s,20:30s")),
      startRps: 0,
      adaptiveHold: true,
    })
    expect(Result.isFailure(ramps) && ramps.failure).toContain("has none")
    const constant = compileExecutionSpec(parsed.success, {
      target: "https://shop.example.com",
      rps: 10,
      durationSeconds: 60,
      adaptiveHold: true,
    })
    expect(Result.isSuccess(constant)).toBe(true)
  })

  test("compiles --smoke as one iteration of every workflow in mix", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)
    const parsed = readLoadFolder(dir)
    if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))

    const compiled = compileExecutionSpec(parsed.success, {
      target: "http://127.0.0.1:8080",
      smoke: true,
    })
    expect(Result.isSuccess(compiled)).toBe(true)
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)

    const { workflows } = compiled.success.plan
    expect(workflows).toHaveLength(2)
    for (const workflow of workflows) {
      expect(workflow.arrivals).toEqual({ kind: "once" })
      expect(workflow.maxInFlight).toBe(1)
    }
  })

  test("compiles --stages proportionally across weighted workflows", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)
    const parsed = readLoadFolder(dir)
    if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))

    const stages = parseStages("10:15s,100:30s")
    expect(Result.isSuccess(stages)).toBe(true)
    if (Result.isFailure(stages)) throw new Error(stages.failure)

    const compiled = compileExecutionSpec(parsed.success, {
      target: "https://shop.example.com",
      stages: stages.success,
      startRps: 0,
    })
    expect(Result.isSuccess(compiled)).toBe(true)
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)

    const ratesOf = (id: string) =>
      compiled.success.plan.workflows
        .find((workflow) => workflow.id === id)
        ?.phases.map(({ durationSeconds, startRateMilli, rateMilli }) => [durationSeconds, startRateMilli, rateMilli])
    expect(ratesOf("browse")).toEqual([
      [15, 0, 8000],
      [30, 8000, 80000],
    ])
    expect(ratesOf("upload")).toEqual([
      [15, 0, 2000],
      [30, 2000, 20000],
    ])
  })

  test("refuses unnamed files and secret-like CSV columns with clear pointers", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)
    writeFileSync(join(dir, "extra.txt"), "stray", "utf8")

    const extra = readLoadFolder(dir)
    expect(Result.isFailure(extra)).toBe(true)
    if (Result.isFailure(extra)) {
      expect(formatLoadFolderRefusal(extra.failure)).toContain("/LOAD/extra.txt")
    }

    rmSync(join(dir, "extra.txt"))
    writeFileSync(join(dir, "data/items.csv"), "sku,password\nshoe-1,hunter2\n", "utf8")
    const badCsv = readLoadFolder(dir)
    expect(Result.isFailure(badCsv)).toBe(true)
    if (Result.isFailure(badCsv)) {
      expect(badCsv.failure.code).toBe("data_secret_like_column")
      expect(formatLoadFolderRefusal(badCsv.failure)).toContain("/LOAD/data/items.csv")
    }
  })

  test("file parts of a form need an engine that sends them; their data is checked before the run", () => {
    const folder = (change: (dir: string) => void) => {
      const dir = makeTempDir()
      writeWeightedFolder(dir)
      change(dir)
      return readLoadFolder(dir)
    }
    const { plan } = Result.getOrThrow(
      compileExecutionSpec(Result.getOrThrow(folder(() => {})), { target: "https://shop.example.com", smoke: true }),
    )
    expect([...requirementsOf(plan)]).toEqual([["http.multipart-files", ["create"]]])
    expect(capabilityRefusal(plan, { name: "An older engine", capabilities: [] })?.message).toContain(
      "http.multipart-files (step create)",
    )

    const row = folder((dir) => writeFileSync(join(dir, "data/items.csv"), "sku,photo\na,sample\nb,missing\n"))
    expect(Result.isFailure(row) && formatLoadFolderRefusal(row.failure)).toContain(
      'Row 2 of data `items` must name a binary data file for this body, not "missing"',
    )
    const six = folder((dir) => {
      const path = join(dir, "shop.arazzo.yaml")
      const part = '            - file: "sample"\n              name: "photo"\n'
      writeFileSync(path, readFileSync(path, "utf8").replace(part, part.repeat(6)))
    })
    expect(Result.isFailure(six) && formatLoadFolderRefusal(six.failure)).toContain("at most five files")
  })

  test("a form takes 20 MiB of files and not a byte more", () => {
    const issues = (size: number) =>
      workloadDataInputIssues({
        operations: [{ id: "a", body: { kind: "multipart", value: [{ name: "f", file: "big" }] } }],
        businessOperations: [{ inputs: {}, steps: [step] }],
        data: {
          big: {
            format: "binary",
            filename: "a.bin",
            contentType: "a/b",
            content: Buffer.alloc(size).toString("base64"),
          },
        },
      } as unknown as Parameters<typeof workloadDataInputIssues>[0]).map(({ issue }) => issue)
    const step = { stepId: "s", operationId: "a", parameters: [], replacements: [], successCriteria: [], outputs: {} }
    expect(issues(20 * 1024 * 1024)).toEqual([])
    expect(issues(20 * 1024 * 1024 + 1)).toContain("Multipart files can exceed 20 MiB of decoded bytes")
  })

  test("refuses data files over the total with the real limit in the message", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)
    const rows = `${"a".repeat(80)},sample\n`.repeat(50_000)
    writeFileSync(join(dir, "data/items.csv"), "sku,photo\n" + rows, "utf8")
    writeFileSync(join(dir, "data/extra.csv"), "sku,photo\n" + rows, "utf8")
    const readme = join(dir, "README.md")
    writeFileSync(
      readme,
      readFileSync(readme, "utf8").replace(
        '  items: "data/items.csv"',
        '  items: "data/items.csv"\n  extra: "data/extra.csv"',
      ),
      "utf8",
    )
    const parsed = readLoadFolder(dir)
    expect(Result.isFailure(parsed)).toBe(true)
    if (Result.isFailure(parsed)) {
      const message = formatLoadFolderRefusal(parsed.failure)
      expect(message).toContain("Data files exceed 8 MiB in total")
      expect(message).not.toContain("4 MiB")
    }
  })

  test("refuses a literal in a header the run writes itself: the engine would drop it (#504)", () => {
    const refusal = (header: string) => {
      const dir = makeTempDir()
      writeWeightedFolder(dir)
      const path = join(dir, "shop.arazzo.yaml")
      const operation = '#/paths/~1api~1catalog/get"\n'
      const text = readFileSync(path, "utf8")
      expect(text).toContain(operation)
      writeFileSync(
        path,
        text.replace(
          operation,
          `${operation}        parameters:\n          - {name: "${header}", in: "header", value: "mine"}\n`,
        ),
        "utf8",
      )
      const parsed = readLoadFolder(dir)
      return Result.isFailure(parsed) ? formatLoadFolderRefusal(parsed.failure) : undefined
    }
    for (const header of ["Traceparent", "x-capacitylab-load-run-id"]) {
      expect(refusal(header)).toContain(`The run writes \`${header}\` itself`)
      expect(refusal(header)).toContain("/workflows/0/steps/0/parameters/0")
    }
    // Dropped as well, but accepted so far: a scenario may carry its own.
    expect(refusal("baggage")).toBeUndefined()
    expect(refusal("tracestate")).toBeUndefined()
    expect(refusal("Host")).toContain("Hop-by-hop")
  })

  test("refuses the removed field generator and names the Arazzo 1.1 pointer instead", () => {
    const dir = makeTempDir()
    writeWeightedFolder(dir)
    const path = join(dir, "shop.arazzo.yaml")
    const text = readFileSync(path, "utf8")
      .replace('        token:\n          type: "string"', '        token:\n          type: "string"\n        sku: {}')
      .replace(
        '      token:\n        kind: "secret"',
        '      sku:\n        kind: "field"\n        input: "row"\n        pointer: "/sku"\n      token:\n        kind: "secret"',
      )
    expect(text).toContain('kind: "field"')
    writeFileSync(path, text, "utf8")
    const parsed = readLoadFolder(dir)
    if (Result.isSuccess(parsed)) throw new Error("a field generator was accepted")
    const message = formatLoadFolderRefusal(parsed.failure)
    expect(message).toContain("/x-capacitylab-load/inputs/upload/sku")
    expect(message).toContain("$inputs.<row input>#/<column>")
  })

  test("check refuses regex syntax the generator engine refuses, at its place (task 14d)", () => {
    const refusal = (edit: (text: string) => string): string => {
      const dir = makeTempDir()
      writeWeightedFolder(dir)
      const path = join(dir, "shop.arazzo.yaml")
      const before = readFileSync(path, "utf8")
      const after = edit(before)
      expect(after).not.toBe(before)
      writeFileSync(path, after, "utf8")
      const parsed = readLoadFolder(dir)
      return Result.isFailure(parsed) ? formatLoadFolderRefusal(parsed.failure) : ""
    }
    const criterion = (pattern: string) => (text: string) =>
      text.replace(
        '          - condition: "$statusCode == 200"\n',
        `          - condition: "$statusCode == 200"\n          - context: "$response.body"\n            type: "jsonpath"\n            condition: "$[?match(@.sku, '${pattern}')]"\n`,
      )
    const lookahead = refusal(criterion("(?=shoe)[a-z]+"))
    expect(lookahead).toContain("/workflows/0/steps/0/successCriteria/1/condition")
    expect(lookahead).toContain("not I-Regexp (RFC 9485)")
    expect(refusal(criterion("[a-z]+?"))).toContain("successCriteria/1/condition")
    // The RFC 9535 check passes these; RE2 refuses the count, I-Regexp \p{Cn} in a class.
    expect(refusal(criterion("x{1001}"))).toContain("not I-Regexp")
    // Escaped for YAML, then for the JSONPath string: the pattern is [\p{Cn}].
    expect(refusal(criterion(String.raw`[\\\\p{Cn}]`))).toContain('"[\\\\p{Cn}]" is not I-Regexp')
    // I-Regexp is accepted: the criterion reaches the ordinary checks.
    expect(refusal(criterion("shoe-[0-9]{1,3}"))).not.toContain("I-Regexp")

    // A condition with {$..} is compiled only after substitution; a selector always as written.
    const interpolated = refusal((text) =>
      text.replace(
        '          - condition: "$statusCode == 200"\n',
        `          - condition: "$statusCode == 200"\n          - context: "$response.body"\n            type: "jsonpath"\n            condition: "$['{$inputs.token}'][?match(@.sku, '(?=x)')]"\n`,
      ),
    )
    expect(interpolated).not.toContain("I-Regexp")
    const selector = refusal((text) =>
      text.replace(
        '          - condition: "$statusCode == 201"\n',
        `          - condition: "$statusCode == 201"\n        outputs:\n          sku:\n            context: "$response.body"\n            type: "jsonpath"\n            selector: "$['{$inputs.token}'][?match(@.sku, '(?=x)')]"\n`,
      ),
    )
    expect(selector).toContain("/workflows/1/steps/0/outputs/sku/selector")
    expect(selector).toContain("not I-Regexp")

    const schemaPattern = (pattern: string) => (text: string) =>
      text.replace(
        '        token:\n          type: "string"',
        () => `        token:\n          type: "string"\n          pattern: '${pattern}'`,
      )
    const backreference = refusal(schemaPattern("^(a)\\1$"))
    expect(backreference).toContain("/workflows/1/inputs/properties/token/pattern")
    expect(backreference).toContain("is not RE2")
    expect(refusal(schemaPattern("^\\p{Alphabetic}+$"))).toContain("/workflows/1/inputs/properties/token/pattern")
    expect(refusal(schemaPattern("^[A-Za-z0-9]+$"))).not.toContain("RE2")
  })

  test("parses durations, env files, and resolves secrets without leaking values", () => {
    expect(Result.getOrThrow(parseDurationSeconds("45s"))).toBe(45)
    expect(Result.getOrThrow(parseDurationSeconds("2m"))).toBe(120)
    expect(Result.isFailure(parseDurationSeconds("0s"))).toBe(true)

    const parsedEnv = parseEnvFile(`# comment\nAPI_TOKEN="super-secret-value"\nEMPTY=\n`)
    expect(parsedEnv).toEqual({ API_TOKEN: "super-secret-value", EMPTY: "" })

    const dir = makeTempDir()
    const envPath = join(dir, ".secrets.env")
    writeFileSync(envPath, "API_TOKEN=tok-123\n", "utf8")

    const resolved = resolveSecrets({ API_TOKEN: "CAPACITYLAB_SECRET_0" }, envPath, {})
    expect(Result.isSuccess(resolved)).toBe(true)
    if (Result.isSuccess(resolved)) {
      expect(resolved.success).toEqual({ CAPACITYLAB_SECRET_0: "tok-123" })
    }

    const missing = resolveSecrets({ API_TOKEN: "CAPACITYLAB_SECRET_0" }, undefined, {})
    expect(Result.isFailure(missing)).toBe(true)
    if (Result.isFailure(missing)) {
      expect(missing.failure).toContain("API_TOKEN")
    }
  })

  test("supports multiple sourceDescriptions (subdomains) in one workflow with named targets", () => {
    const dir = makeTempDir()
    writeFileSync(
      join(dir, "README.md"),
      `---
capacitylab: "load-folder/1"
application: "acme.example.com"
arazzo: "multi.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---
Multi-subdomain auth -> api flow.
`,
      "utf8",
    )
    writeFileSync(
      join(dir, "multi.arazzo.yaml"),
      // A 1.0.x document still imports.
      `arazzo: "1.0.1"
info:
  title: "Multi-subdomain flow"
  version: "1"
sourceDescriptions:
  - name: "auth"
    url: "./auth.yaml"
    type: "openapi"
  - name: "api"
    url: "./api.yaml"
    type: "openapi"
workflows:
  - workflowId: "checkout"
    summary: "Login on auth, fetch orders on api"
    steps:
      - stepId: "login"
        operationPath: "{$sourceDescriptions.auth.url}#/paths/~1login/post"
        successCriteria:
          - condition: "$statusCode == 200"
        outputs:
          token: "$response.body#/token"
      - stepId: "orders"
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1orders/get"
        parameters:
          - name: "X-Session-Token"
            in: "header"
            value: "$steps.login.outputs.token"
        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model:
    kind: "open"
    nominalRate: 5
  mix:
    checkout: 100
  objective:
    kind: "none"
  units:
    checkout:
      one: "покупка"
      many: "покупок"
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
      "utf8",
    )

    const parsed = readLoadFolder(dir)
    expect(Result.isSuccess(parsed)).toBe(true)
    if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))
    expect(parsed.success.sourceNames).toEqual(["auth", "api"])

    // Missing one of the declared sources fails with clear error
    const missingTarget = compileExecutionSpec(parsed.success, {
      targets: { auth: "https://auth.acme.example.com" },
      smoke: true,
    })
    expect(Result.isFailure(missingTarget)).toBe(true)
    if (Result.isFailure(missingTarget)) {
      expect(missingTarget.failure).toContain("api")
    }

    // Unknown source name fails with clear error
    const unknownTarget = compileExecutionSpec(parsed.success, {
      targets: {
        auth: "https://auth.acme.example.com",
        api: "https://api.acme.example.com",
        ghost: "https://ghost.acme.example.com",
      },
      smoke: true,
    })
    expect(Result.isFailure(unknownTarget)).toBe(true)
    if (Result.isFailure(unknownTarget)) {
      expect(unknownTarget.failure).toContain("ghost")
    }

    // Valid multi-target compilation maps targetBaseUrls and per-operation deploymentId
    const compiled = compileExecutionSpec(parsed.success, {
      targets: {
        auth: "https://auth.acme.example.com",
        api: "https://api.acme.example.com",
      },
      smoke: true,
    })
    expect(Result.isSuccess(compiled)).toBe(true)
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)

    const { plan } = compiled.success
    expect(plan.targets).toEqual({
      auth: "https://auth.acme.example.com",
      api: "https://api.acme.example.com",
    })
    expect(plan.operations.find((op) => op.id === "login")?.deploymentId).toBe("auth")
    expect(plan.operations.find((op) => op.id === "orders")?.deploymentId).toBe("api")
    expect(plan.workflows[0]?.deploymentId).toBe("auth")
  })

  test("initLoadFolder creates a valid starter LOAD/ folder that compiles cleanly and refuses overwrite without --force", () => {
    const dir = join(makeTempDir(), "LOAD")
    const created = initLoadFolder(dir, { application: "demo.example.com" })
    expect(Result.isSuccess(created)).toBe(true)

    const parsed = readLoadFolder(dir)
    expect(Result.isSuccess(parsed)).toBe(true)
    if (Result.isFailure(parsed)) throw new Error(formatLoadFolderRefusal(parsed.failure))
    expect(parsed.success.manifest.application).toBe("demo.example.com")

    const compiled = compileExecutionSpec(parsed.success, {
      target: "https://demo.example.com",
      smoke: true,
    })
    expect(Result.isSuccess(compiled)).toBe(true)

    const duplicate = initLoadFolder(dir, { application: "other.example.com" })
    expect(Result.isFailure(duplicate)).toBe(true)

    const forced = initLoadFolder(dir, { application: "other.example.com", force: true })
    expect(Result.isSuccess(forced)).toBe(true)
  })
})
