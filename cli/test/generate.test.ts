// 6.34 authoring.code-dsl: the examples of load-format 9.1–9.5 written in TypeScript give the plans of their folders.
import { afterAll, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { loadTypes } from "../../scripts/build-load-types.js"

const ROOT = join(import.meta.dir, "../..")
// Внутри репозитория: компилятор типов ищется в node_modules вверх от файла.
const base = mkdtempSync(join(ROOT, ".generate-test-"))
const alone = mkdtempSync(join(tmpdir(), "capacitylab-generate-"))
afterAll(() => {
  rmSync(base, { recursive: true, force: true })
  rmSync(alone, { recursive: true, force: true })
})

const ENGINE = ["--engine", "blood"]
let made = 0
const project = (code: string, files: Readonly<Record<string, string>> = {}) => {
  const dir = join(base, `p${++made}`)
  for (const [path, content] of Object.entries({ "LOAD.ts": code, ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}
const cli = (cwd: string, ...args: readonly string[]) => {
  const { stdout, stderr, exitCode } = Bun.spawnSync([process.execPath, join(ROOT, "cli/cli.ts"), ...args], { cwd })
  return { code: exitCode, text: stdout.toString() + stderr.toString() }
}
const generate = (dir: string, ...flags: readonly string[]) => cli(dir, "generate", "LOAD.ts", ...flags)
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8")
const head = 'import { input, load, rawStep, row, secret, step, text, workflow } from "@capacitylab/load"\n'

const guide = readFileSync(join(ROOT, "landing/site/docs/load-format.md"), "utf8")
/** Папка примера `9.N`: блоки кода после строк вида «`LOAD/…`:». */
const folderOf = (section: string): Record<string, string> => {
  const from = guide.indexOf(`### ${section} `)
  const body = guide.slice(from, guide.indexOf("\n### ", from + 1))
  return Object.fromEntries(
    [...body.matchAll(/`(LOAD\/[^`]+)`:\n\n```\w+\n([\s\S]*?)```/gu)].map(([, path, text]) => [path!, text!]),
  )
}

const login = `step("login")
    .post("/api/auth/login", { json: { email: "loadtest@shop.example.com", password } })
    .expect(200)
    .output("token", "/token")`
const add = `step("add")
    .post("/api/cart/items", { json: { productId: product.column("product_id"), quantity: 1 } })
    .bearer(login.token)
    .expect(200, 201)
    .output("cartId", "/cartId")`
const shared = `target: "shop.example.com", region: "fra"`
const EXAMPLES: Readonly<
  Record<string, Readonly<{ code: string; targets: readonly string[]; files?: Record<string, string> }>>
> = {
  "9.1": {
    targets: ["https://shop.example.com"],
    code: `const home = workflow("home", {}, () => [step("home").get("/").expect(200)], { summary: "Open home page" })
export default load(
  { ${shared}, title: "Home page", model: { kind: "open", nominalRate: 5 }, mix: { home: 1 }, units: { home: { one: "visit", many: "visits" } } },
  [home],
)`,
  },
  "9.2": {
    targets: ["https://shop.example.com"],
    code: `const browse = workflow("browse", { product: row("products") }, ({ product }) => [
  step("list").get("/api/products").query("category", product.column("category")).query("page", 1).expect(200),
  step("product").get("/api/products/{productId}", { path: { productId: product.column("product_id") } }).expect(200),
], { summary: "Browse a category and open a product" })
const user = { product: row("products"), password: secret("SHOP_TEST_PASSWORD") }
const cart = workflow("add_to_cart", user, ({ product, password }) => {
  const login = ${login}
  return [login, ${add}]
}, { summary: "Log in and add a product to the cart" })
const checkout = workflow("checkout", user, ({ product, password }) => {
  const login = ${login}
  const add = ${add}
  return [login, add, step("order").post("/api/orders", { json: { cartId: add.cartId, paymentMethod: "test-card" } })
    .bearer(login.token).expect(201, "$response.body#/status == 'confirmed'")]
}, { summary: "Log in, add a product and place an order" })
export default load({
  ${shared}, title: "Shop load", model: { kind: "open", nominalRate: 10 },
  data: { products: [
    { product_id: "p-1001", category: "shoes" }, { product_id: "p-1002", category: "shoes" },
    { product_id: "p-2001", category: "bags" }, { product_id: "p-3001", category: "hats" },
  ] },
  mix: { browse: 70, add_to_cart: 20, checkout: 10 },
  units: {
    browse: { one: "product view", many: "product views" },
    add_to_cart: { one: "cart addition", many: "cart additions" },
    checkout: { one: "order", many: "orders" },
  },
}, [browse, cart, checkout])`,
  },
  "9.3": {
    targets: ["auth=https://auth.shop.example.com", "api=https://api.shop.example.com"],
    code: `const orders = workflow("orders", { password: secret("TEST_USER_PASSWORD") }, ({ password }) => {
  const token = step("token")
    .post("/oauth/token", { json: { username: "loadtest@shop.example.com", password } })
    .expect(200)
    .output("accessToken", "/access_token")
  return [token, step("my_orders").get("/v1/orders", { origin: "api" }).bearer(token.accessToken).query("limit", 20).expect(200)]
}, { summary: "Log in and list my orders" })
export default load({
  ${shared}, title: "Auth and API hosts", origins: ["auth", "api"], model: { kind: "open", nominalRate: 5 },
  mix: { orders: 1 }, units: { orders: { one: "order list", many: "order lists" } },
}, [orders])`,
  },
  "9.4": {
    targets: ["https://shop.example.com"],
    files: { "LOAD/data/avatar.png": "\x89PNG picture" },
    code: `const upload = workflow("upload", {}, () => [
  step("upload").post("/api/uploads", { multipart: [{ name: "title", value: "load test avatar" }, { name: "file", file: "avatar" }] }).expect(201),
], { summary: "Upload an avatar" })
export default load({
  ${shared}, title: "Avatar upload", model: { kind: "open", nominalRate: 2 },
  data: { avatar: { path: "data/avatar.png", filename: "avatar.png", contentType: "image/png" } },
  mix: { upload: 1 }, units: { upload: { one: "upload", many: "uploads" } },
}, [upload])`,
  },
  "9.5": {
    targets: ["https://shop.example.com"],
    files: { "LOAD/data/users.csv": "email\na@example.com\nb@example.com\n" },
    code: `const account = workflow("account", { user: row("users"), password: secret("SHOP_TEST_PASSWORD") }, ({ user, password }) => {
  const page = step("loginPage").get("/accounts/login/").expect(200)
    .output("csrf", { context: "$response.body", selector: "//input[@name='csrfmiddlewaretoken']/@value", type: "xpath" })
  return [
    page,
    step("login")
      .post("/accounts/login/", { form: { csrfmiddlewaretoken: page.csrf, username: user.column("email"), password } })
      .header("Referer", "https://shop.example.com/accounts/login/")
      .expect(302),
    step("me").get("/account/").expect(200),
  ]
}, { summary: "Log in through the form and open the account" })
export default load({
  ${shared}, title: "Shop login", data: { users: "data/users.csv" }, model: { kind: "open", nominalRate: 5 },
  mix: { account: 100 }, units: { account: { one: "login", many: "logins" } },
}, [account])`,
  },
}

for (const [section, { code, targets, files = {} }] of Object.entries(EXAMPLES))
  test(`${section}: the plan is the plan of the folder in the guide, and a second time the bytes are the same`, () => {
    const dir = project(head + code, files)
    const made = generate(dir, ...(Object.keys(files).length === 0 ? [] : ["--force"]))
    expect(made.code, made.text).toBe(0)
    const own = readdirSync(join(dir, "LOAD"), { recursive: true }).toSorted().map(String)
    const bytes = () => own.filter((path) => /\.(md|yaml|csv)$/u.test(path)).map((path) => read(dir, `LOAD/${path}`))
    const first = bytes()
    expect(generate(dir).code).toBe(0)
    expect(bytes()).toEqual(first)

    const byHand = project("", { ...folderOf(section), ...files })
    const plan = (of: string) => {
      const flags = targets.flatMap((target) => ["--target", target])
      const compiled = cli(
        of,
        "compile",
        "LOAD",
        ...flags,
        "--rps",
        "10",
        "--duration",
        "30s",
        "--out",
        "plan.json",
        ...ENGINE,
      )
      expect(compiled.code, compiled.text).toBe(0)
      // Отпечаток папки берётся с её текста: имя сценария и кавычки README у порождённой свои.
      return read(of, "plan.json").replace(/"loadPlanDigest": "sha256:[0-9a-f]{64}"/u, "")
    }
    expect(plan(dir)).toBe(plan(byHand))
  }, 60_000)

const small = (body: string) => `${head}const w = workflow("w", { password: secret("P") }, ({ password }) => {
  const login = step("login").post("/login", { json: { password } }).expect(200).output("token", "/token")
  ${body}
})
export default load({ target: "shop", mix: { w: 1 } }, [w])
`
test("the types refuse a misspelled output and a reference used as a value", () => {
  for (const [body, words] of [
    [`return [login, step("a").get("/a").bearer(login.tokn)]`, "tokn"],
    [`if (login.token) return [login]\n  return []`, "LOAD.ts(4,"],
    [`return [login, step("a").get("/a").header("x", login.token + "1")]`, "LOAD.ts(4,"],
    [`return [login, step("a").get("/a").header("x", \`t\${login.token}\`)]`, "LOAD.ts(4,"],
    [`return [login, step("a").get("/a").settings({ thinkk: "1s" })]`, "thinkk"],
  ] as const) {
    const dir = project(small(body))
    const refused = generate(dir)
    expect([refused.code, refused.text.includes(words)], refused.text).toEqual([2, true])
    expect(readdirSync(dir)).toEqual(["LOAD.ts"])
  }
}, 60_000)

test("without the types a reference still does not become a string, and nothing is random", () => {
  for (const [body, words] of [
    [`return [login, step("a").get("/a").header("x", "t" + String(login.token))]`, "$steps.login.outputs.token"],
    [`return [login, step("a" + Date.now()).get("/a")]`, "Date.now()"],
    [`return [login, step("a" + Math.random()).get("/a")]`, "Math.random()"],
    [`return [login, step("a" + new Date().getTime()).get("/a")]`, "new Date()"],
  ] as const) {
    const refused = generate(project(small(body)), "--no-typecheck")
    expect([refused.code, refused.text.includes(words)], refused.text).toEqual([2, true])
  }
})

test("a project without a compiler hears about it", () => {
  cpSync(project(small("return [login]")), alone, { recursive: true })
  const refused = generate(alone)
  expect([refused.code, refused.text.includes("--no-typecheck")]).toEqual([2, true])
  expect(generate(alone, "--no-typecheck").code).toBe(0)
})

test("check names a stale folder and leaves the digest alone", () => {
  const dir = project(small("return [login]"))
  expect(generate(dir).code).toBe(0)
  const digest = () => {
    const { text } = cli(dir, "check", "LOAD", "--json")
    return JSON.parse(text.slice(text.indexOf('{"schema"')).split("\n")[0]!) as {
      data: { digest: string }
      warnings: readonly { code: string }[]
    }
  }
  const fresh = digest()
  expect(fresh.warnings.map(({ code }) => code)).not.toContain("generated_stale")
  writeFileSync(join(dir, "LOAD.ts"), `${read(dir, "LOAD.ts")}// changed\n`)
  const stale = digest()
  expect(stale.warnings.map(({ code }) => code)).toContain("generated_stale")
  expect(stale.data.digest).toBe(fresh.data.digest)
  expect(generate(dir).code).toBe(0)
  expect(digest().data.digest).toBe(fresh.data.digest)
}, 30_000)

test("a hundred steps of an array are two workflows with the same weight", () => {
  const dir = project(`${head}const pages = Array.from({ length: 100 }, (_, index) => index)
const w = workflow("tour", {}, () => pages.map((page) => step(\`page_\${page}\`).get(\`/p/\${page}\`).expect(200)))
export default load({ target: "shop", mix: { tour: 3 } }, [w])
`)
  const made = generate(dir)
  expect(made.code, made.text).toBe(0)
  expect(made.text).toContain("longer than 64 steps")
  const { workflows, "x-capacitylab-load": settings } = Bun.YAML.parse(read(dir, "LOAD/scenario.arazzo.yaml")) as {
    workflows: readonly { workflowId: string; steps: readonly unknown[] }[]
    "x-capacitylab-load": { mix: unknown }
  }
  expect(workflows.map(({ workflowId, steps }) => [workflowId, steps.length])).toEqual([
    ["tour", 64],
    ["tour_2", 36],
  ])
  expect(settings.mix).toEqual({ tour: 3, tour_2: 3 })
})

test("an error of check names the line of the code, and a refused folder does not replace the old one", () => {
  const dir = project(small("return [login]"))
  expect(generate(dir).code).toBe(0)
  const before = read(dir, "LOAD/scenario.arazzo.yaml")
  for (const first of [true, false]) {
    const bad = `rawStep({ stepId: "bad step", operationPath: "{$sourceDescriptions.target.url}#/paths/~1a/get" })`
    writeFileSync(join(dir, "LOAD.ts"), small(first ? `return [\n    ${bad}, login]` : `return [login,\n    ${bad}]`))
    const refused = generate(dir)
    expect([refused.code, refused.text.includes("(LOAD.ts:5)")], refused.text).toEqual([2, true])
    expect(read(dir, "LOAD/scenario.arazzo.yaml")).toBe(before)
  }
}, 30_000)

test("a folder written by hand is not overwritten", () => {
  const dir = project(small("return [login]"), folderOf("9.1"))
  const refused = generate(dir)
  expect([refused.code, refused.text.includes("--force")]).toEqual([2, true])
  expect(read(dir, "LOAD/README.md")).toBe(folderOf("9.1")["LOAD/README.md"]!)
})

test("the types of the package are the types of the schema", async () => {
  const schema = await Bun.file(join(ROOT, "landing/site/schemas/load-folder/1/arazzo.json")).json()
  const squeezed = (text: string) => text.replace(/[\s()|]+/gu, "")
  expect(squeezed(read(ROOT, "sdk/load/schema.d.ts"))).toBe(squeezed(loadTypes(schema)))
})
