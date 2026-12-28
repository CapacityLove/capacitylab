import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { formatRepeatWarnings, repeatWarnings } from "../repeats.js"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const csv = (header: string, rows: number, row: (i: number) => string) =>
  `${header}\n${Array.from({ length: rows }, (_, i) => row(i)).join("\n")}\n`

/** A folder with one step per case; `status` is a structured workflow that calls and goes to libraries. */
function writeFolder() {
  const root = mkdtempSync(join(tmpdir(), "capacitylab-load-repeats-"))
  tempDirs.push(root)
  mkdirSync(join(root, "data"))
  writeFileSync(
    join(root, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
data:
  products: "data/products.csv"
  users: "data/users.csv"
  skus: "data/skus.csv"
  codes: "data/codes.csv"
secrets:
  - API_TOKEN
---

Repeat warnings fixture.
`,
  )
  writeFileSync(
    join(root, "data/products.csv"),
    csv("product_id,category", 10, (i) => `p-${i},c-${i % 3}`),
  )
  writeFileSync(
    join(root, "data/users.csv"),
    csv("user_id", 3, (i) => `u-${i}`),
  )
  writeFileSync(
    join(root, "data/skus.csv"),
    csv("sku,category", 150, (i) => `s-${i},c-${i % 3}`),
  )
  writeFileSync(
    join(root, "data/codes.csv"),
    csv("code", 10, (i) => `k-${i}`),
  )
  const get = (path: string, method = "get") =>
    `"{$sourceDescriptions.target.url}#/paths/${path.replaceAll("/", "~1")}/${method}"`
  writeFileSync(
    join(root, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "Repeats", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: browse
    inputs: {type: object, properties: {product: {type: object}, query: {type: string}, n: {type: integer}}}
    steps:
      - stepId: catalog
        operationPath: ${get("/api/catalog")}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: probe
        operationPath: ${get("/api/catalog", "head")}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: product
        operationPath: ${get("/api/products/{productId}")}
        parameters:
          - {name: productId, in: path, value: "$inputs.product#/product_id"}
          - {name: category, in: query, value: "$inputs.product#/category"}
          - {name: page, in: query, value: "1"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: search
        operationPath: ${get("/api/search")}
        parameters:
          - {name: q, in: query, value: "$inputs.query"}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: account
    inputs:
      type: object
      properties: {user: {type: object}, token: {type: string}, order: {type: string}, prod: {type: object}, code: {type: object}}
    steps:
      - stepId: me
        operationPath: ${get("/api/me")}
        parameters:
          - {name: X-User, in: header, value: "$inputs.user#/user_id"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: session
        operationPath: ${get("/api/session")}
        parameters:
          - {name: sid, in: cookie, value: "$inputs.user#/user_id"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: config
        operationPath: ${get("/api/config")}
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$inputs.token}"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: order
        operationPath: ${get("/api/orders/{orderId}")}
        parameters:
          - {name: orderId, in: path, value: "$inputs.order"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: pair
        operationPath: ${get("/api/pairs/{a}/{b}")}
        parameters:
          - {name: a, in: path, value: "$inputs.prod#/product_id"}
          - {name: b, in: path, value: "$inputs.code#/code"}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: cart
    inputs: {type: object, properties: {sku: {type: object}}}
    steps:
      - stepId: create
        operationPath: ${get("/api/carts", "post")}
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {cartId: "$response.body#/id"}
      - stepId: show
        operationPath: ${get("/api/carts/{cartId}")}
        parameters:
          - {name: cartId, in: path, value: "$steps.create.outputs.cartId"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: sku
        operationPath: ${get("/api/skus/{sku}")}
        parameters:
          - {name: sku, in: path, value: "$inputs.sku#/sku"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: category
        operationPath: ${get("/api/categories/{c}")}
        parameters:
          - {name: c, in: path, value: "$inputs.sku#/category"}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: status
    inputs: {type: object, properties: {sku: {type: object}}}
    steps:
      - stepId: health
        operationPath: ${get("/api/health")}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {first: "$response.body#/first"}
        onFailure:
          - {name: again, type: retry, retryLimit: 1, criteria: [{condition: "$statusCode == 503"}]}
          - {name: fallback, type: goto, workflowId: fallback}
      - stepId: stock
        operationPath: ${get("/api/stock/{sku}")}
        parameters:
          - {name: sku, in: path, value: "$inputs.sku#/user_id"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: use
        workflowId: lib
      - stepId: details
        workflowId: detail
        parameters:
          - {name: sku, value: "$steps.health.outputs.first"}
  - workflowId: lib
    steps:
      - stepId: ping
        operationPath: ${get("/api/lib")}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: detail
    inputs: {type: object, properties: {sku: {type: object}}}
    steps:
      - stepId: lookup
        operationPath: ${get("/api/details/{id}")}
        parameters:
          - {name: id, in: path, value: "$inputs.sku#/user_id"}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: fallback
    steps:
      - stepId: go
        operationPath: ${get("/api/fallback")}
        successCriteria: [{condition: "$statusCode == 200"}]
  - workflowId: unused
    steps:
      - stepId: never
        operationPath: ${get("/api/unused")}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 10}
  mix: {browse: 40, account: 30, cart: 20, status: 10}
  objective: {kind: none}
  units:
    browse: {one: view, many: views}
    account: {one: visit, many: visits}
    cart: {one: cart, many: carts}
    status: {one: check, many: checks}
  inputs:
    browse:
      product: {kind: row, data: products, order: random}
      n: {kind: iteration}
      query: {kind: template, parts: ["q-", "$inputs.n"]}
    account:
      user: {kind: row, data: users, order: sequential}
      token: {kind: secret, name: API_TOKEN}
      order: {kind: uuid}
      prod: {kind: row, data: products, order: sequential}
      code: {kind: row, data: codes, order: sequential}
    cart:
      sku: {kind: row, data: skus, order: random}
    status:
      sku: {kind: row, data: users, order: random}
  secrets: [API_TOKEN]
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
  )
  return root
}

function readFolder(root: string) {
  const folder = readLoadFolder(root)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  return folder.success
}

describe("repeat warnings", () => {
  test("report URLs that repeat, count distinct values, follow only what runs, and stay quiet on what varies", () => {
    const warnings = repeatWarnings(readFolder(writeFolder()))
    const pool = (workflow: string, step: string, path: string, urls: number, data: string[]) =>
      ({ workflow, step, method: "GET", path, kind: "small_pool", urls, data }) as const
    expect(warnings).toEqual([
      { workflow: "browse", step: "catalog", method: "GET", path: "/api/catalog", kind: "same_request" },
      { workflow: "browse", step: "probe", method: "HEAD", path: "/api/catalog", kind: "same_request" },
      // Two columns of one row input change together: 10 rows, 10 URLs (not 10 × 3).
      pool("browse", "product", "/api/products/{productId}", 10, ["products"]),
      // A header other than Authorization changes, the URL does not.
      { workflow: "account", step: "me", method: "GET", path: "/api/me", kind: "same_url" },
      // A secret is the same in every iteration.
      { workflow: "account", step: "config", method: "GET", path: "/api/config", kind: "same_request" },
      // Two sequential inputs share the iteration index: 10 URLs, not 10 × 10.
      pool("account", "pair", "/api/pairs/{a}/{b}", 10, ["products", "codes"]),
      // 150 rows, but the column has 3 distinct values.
      pool("cart", "category", "/api/categories/{c}", 3, ["skus"]),
      { workflow: "status", step: "health", method: "GET", path: "/api/health", kind: "same_request" },
      pool("status", "stock", "/api/stock/{sku}", 3, ["users"]),
      // Libraries the structured workflow goes to and calls; `detail` gets `sku` from a response, `unused` never runs.
      { workflow: "fallback", step: "go", method: "GET", path: "/api/fallback", kind: "same_request" },
      { workflow: "lib", step: "ping", method: "GET", path: "/api/lib", kind: "same_request" },
    ])
    // Not reported: an iteration template, a uuid, an earlier response, a per-user cookie, 150 distinct skus, a POST.
    const block = formatRepeatWarnings(warnings)!
    expect(block.split("\n")[0]).toContain("a CDN or proxy cache may answer them")
    expect(block).toContain("browse.catalog GET /api/catalog: the same request every iteration")
    expect(block).toContain("cart.category GET /api/categories/{c}: at most 3 distinct URLs (from skus)")
    expect(block).toContain("account.me GET /api/me: the same URL every iteration, only headers change")
  })

  test("the CLI prints the block in check and on stderr in compile, keeps exit 0 and skips --smoke", () => {
    const root = writeFolder()
    const cli = (...args: string[]) => {
      const run = Bun.spawnSync(["bun", join(import.meta.dir, "../cli.ts"), ...args], {
        stdout: "pipe",
        stderr: "pipe",
      })
      return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() }
    }
    const checked = cli("check", root)
    expect(checked.code).toBe(0)
    expect(checked.out).toContain(
      "advice [cached_url] browse.catalog GET /api/catalog: the same request every iteration",
    )
    const target = ["--target", "https://shop.example.com", "--rps", "5", "--duration", "10s"]
    const compiled = cli("compile", root, ...target)
    expect(compiled.code).toBe(0)
    expect(() => JSON.parse(compiled.out)).not.toThrow()
    expect(compiled.err).toContain("browse.catalog GET /api/catalog")
    const smoke = cli("compile", root, "--target", "https://shop.example.com", "--smoke")
    expect(smoke.code).toBe(0)
    expect(smoke.err).not.toContain("warnings:")
  }, 30_000) // spawns the CLI four times: slow on a busy machine

  test("the init starter (GET /) is reported, and no warnings print nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "capacitylab-load-repeats-init-"))
    tempDirs.push(root)
    const dir = join(root, "LOAD")
    expect(Result.isSuccess(initLoadFolder(dir, { application: "shop.example.com" }))).toBe(true)
    const folder = readLoadFolder(dir)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    expect(repeatWarnings(folder.success)).toEqual([
      { workflow: "browse", step: "home", method: "GET", path: "/", kind: "same_request" },
    ])
    expect(formatRepeatWarnings([])).toBeUndefined()
  })
})
