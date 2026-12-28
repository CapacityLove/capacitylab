/**
 * `$vars`: parameters of a run, declared in `variables` of LOAD/README.md. They are put into the parsed YAML before any
 * schema is checked; the digest is of the folder as written, so runs with other values are the same scenario.
 */
import type { Prepared } from "./prepare-command.js"
import { readFileSync } from "node:fs"
import { extname } from "node:path"
import { Predicate, Result, Schema } from "effect"
import { parse as parseYaml } from "yaml"
import { SECRET_LOOKING_HEADER } from "./contracts/business-operations.js"
import { durationMs } from "./duration.js"
import { secretKind } from "./import/secrets.js"
import { parseEnvFile } from "./secrets.js"

const VARIABLES_MAX = 64
const VARIABLE_BYTES = 1024
const NAME = /^[a-z][a-z0-9_]{0,39}$/u
export const VARIABLE_ENV_PREFIX = "CAPACITYLAB_VAR_"

const scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])
type Scalar = typeof scalar.Type
export const variablesSchema = Schema.Record(
  Schema.String.check(Schema.isPattern(NAME, { message: "is a name like tenant or max_rate: ^[a-z][a-z0-9_]{0,39}$" })),
  Schema.Struct({
    type: Schema.optionalKey(Schema.Literals(["string", "integer", "number", "boolean", "duration"])),
    /** Without it a run must name the value. */
    default: Schema.optionalKey(scalar),
    enum: Schema.optionalKey(Schema.Array(scalar).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
).check(Schema.isMaxProperties(VARIABLES_MAX))
export type VariableDeclarations = typeof variablesSchema.Type
type Declaration = VariableDeclarations[string]

/** Where the values come from, the strongest first. */
export type VariableSource = Readonly<{
  source: string
  values: Readonly<Record<string, unknown>>
  ignoreUnknown?: true
}>
export type ResolvedVariable = Readonly<{
  name: string
  value: Scalar
  source: string
  overridden: ReadonlyArray<Readonly<{ source: string; value: unknown }>>
}>

function typed(raw: unknown, { type = "string", enum: allowed }: Declaration): Result.Result<Scalar, string> {
  const value = valueOf(raw, type)
  if (value === undefined)
    return Result.fail(`${JSON.stringify(raw)} is not ${type === "integer" ? "an" : "a"} ${type}`)
  if (allowed !== undefined && !allowed.some((item) => valueOf(item, type) === value))
    return Result.fail(`${JSON.stringify(raw)} is not one of ${allowed.join(", ")}`)
  if (typeof value !== "string") return Result.succeed(value)
  if (new TextEncoder().encode(value).length > VARIABLE_BYTES)
    return Result.fail(`the value is above ${VARIABLE_BYTES} bytes`)
  // Without escaping in LOAD/ such text would become a reference instead of data.
  if (value.startsWith("$") || value.includes("{$"))
    return Result.fail(
      `${JSON.stringify(value)} would be read as an expression: a value cannot start with $ or have {$`,
    )
  return Result.succeed(value)
}

function valueOf(raw: unknown, type: NonNullable<Declaration["type"]>): Scalar | undefined {
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") return undefined
  switch (type) {
    case "string":
      return String(raw)
    case "boolean":
      return typeof raw === "boolean" ? raw : raw === "true" ? true : raw === "false" ? false : undefined
    case "duration":
      return durationMs(raw) === undefined ? undefined : String(raw)
    case "integer":
    case "number": {
      const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined
      return type === "number" || Number.isSafeInteger(value) ? value : undefined
    }
  }
}

/** Every declared variable with its value, or everything that is wrong with the values. */
export function resolveVariables(
  declared: VariableDeclarations,
  sources: ReadonlyArray<VariableSource>,
): Result.Result<ResolvedVariable[], string[]> {
  const issues: string[] = []
  const names = Object.keys(declared)
  for (const { source, values, ignoreUnknown } of sources)
    for (const name of Object.keys(values))
      if (ignoreUnknown !== true && !Object.hasOwn(declared, name))
        issues.push(`${source}: no variable \`${name}\` in README.md${didYouMean(name, names)}`)
  const resolved = Object.entries(declared).flatMap(([name, declaration]): ResolvedVariable[] => {
    if (SECRET_LOOKING_HEADER.test(name)) {
      issues.push(
        `variable \`${name}\` looks like a secret, and reports show variables: make it a secret (load-format 6)`,
      )
      return []
    }
    const given = [
      ...sources.flatMap(({ source, values }) =>
        Object.hasOwn(values, name) ? [{ source, value: values[name] }] : [],
      ),
      ...(declaration.default === undefined ? [] : [{ source: "default", value: declaration.default }]),
    ]
    const [first, ...overridden] = given
    if (first === undefined) {
      issues.push(
        `variable \`${name}\` has no value${declaration.description === undefined ? "" : ` (${declaration.description})`}: pass --var ${name}=<${declaration.type ?? "string"}>`,
      )
      return []
    }
    const value = typed(first.value, declaration)
    if (Result.isFailure(value)) {
      issues.push(`variable \`${name}\` (${first.source}): ${value.failure}`)
      return []
    }
    if (typeof value.success === "string" && secretKind(name, value.success, "text") === "shape") {
      issues.push(`variable \`${name}\` (${first.source}) holds a secret, and reports show variables: make it a secret`)
      return []
    }
    return [{ name, value: value.success, source: first.source, overridden }]
  })
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(resolved)
}

/** `; did you mean x?` for the closest name within two edits. */
export function didYouMean(name: string, known: readonly string[]): string {
  const best = known.map((item) => ({ item, far: distance(name, item) })).sort((a, b) => a.far - b.far)[0]
  if (best !== undefined && best.far <= 2) return `; did you mean \`${best.item}\`?`
  return known.length === 0 ? " (it declares none)" : ` (it declares ${known.slice(0, 10).join(", ")})`
}
function distance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (const [i, a] of [...left].entries())
    row = row.reduce<number[]>((next, up, j) => {
      next.push(j === 0 ? i + 1 : Math.min(up + 1, next[j - 1]! + 1, row[j - 1]! + (a === right[j - 1] ? 0 : 1)))
      return next
    }, [])
  return row[right.length]!
}

const WHOLE = /^\$vars\.([A-Za-z0-9_-]+)$/u
const INSIDE = /\{\$vars\.([^{}]*)\}/gu
export type VariableIssue = Readonly<{ pointer: string; message: string }>

/**
 * The tree with `$vars.name` (a whole string: the value with its type) and `{$vars.name}` (inside a string: its text)
 * replaced. `skip` lists pointers whose content stays as written.
 */
export function substituteVariables(
  tree: unknown,
  variables: readonly ResolvedVariable[],
  skip: (pointer: string) => "keep" | "refuse" | undefined = () => undefined,
): Readonly<{ tree: unknown; issues: readonly VariableIssue[] }> {
  const values = new Map(variables.map(({ name, value }) => [name, value]))
  const issues: VariableIssue[] = []
  const valueFor = (name: string, pointer: string): Scalar => {
    const value = values.get(name)
    if (value === undefined)
      issues.push({ pointer, message: `no variable \`${name}\` in README.md${didYouMean(name, [...values.keys()])}` })
    return value ?? ""
  }
  const text = (raw: string, pointer: string): unknown => {
    if (!raw.includes("$vars")) return raw
    const whole = WHOLE.exec(raw)
    if (whole !== null) return valueFor(whole[1]!, pointer)
    const rest = raw.replace(INSIDE, "")
    if (rest.includes("$vars")) {
      issues.push({ pointer, message: "write {$vars.name} inside a longer text" })
      return raw
    }
    // In an expression the value stays inside the quotes it was put in.
    const expression = pointer.endsWith("/condition") || rest.includes("$")
    return raw.replace(INSIDE, (_, name: string) => {
      const value = String(valueFor(name, pointer))
      if (expression && /['"\\`]/u.test(value))
        issues.push({
          pointer,
          message: `the value of \`${name}\` has quotes or a backslash and stands inside an expression`,
        })
      return value
    })
  }
  const walk = (node: unknown, pointer: string): unknown => {
    const how = skip(pointer)
    if (how === "keep") return node
    if (how === "refuse") {
      if (JSON.stringify(node ?? null).includes("$vars."))
        issues.push({ pointer, message: "$vars is not allowed here" })
      return node
    }
    if (typeof node === "string") return text(node, pointer)
    if (Array.isArray(node)) return node.map((item, index) => walk(item, `${pointer}/${index}`))
    if (!Predicate.isObject(node)) return node
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => {
        const at = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`
        if (key.includes("$vars.")) issues.push({ pointer: at, message: "$vars stands in values, not in names" })
        return [key, walk(item, at)]
      }),
    )
  }
  return { tree: walk(tree, ""), issues }
}

export const pairs = (flag: string, raw: readonly string[]): Result.Result<Record<string, string>, string> => {
  const out: Record<string, string> = {}
  for (const item of raw) {
    const at = item.indexOf("=")
    if (at <= 0) return Result.fail(`${flag} takes name=value, got ${JSON.stringify(item)}`)
    const name = item.slice(0, at)
    if (Object.hasOwn(out, name)) return Result.fail(`${flag} names ${name} twice`)
    out[name] = item.slice(at + 1)
  }
  return Result.succeed(out)
}

/** What a command line gives a folder: values of its variables and other files for its tables. */
export type FolderInputs = Readonly<{
  /** Before and after the profile's own `vars`, the strongest first. */
  flags: ReadonlyArray<VariableSource>
  profile?: string
  /** `--env`: a name of `x-capacitylab-load.environments`. */
  env?: string
  environment: VariableSource
  tables: Readonly<Record<string, string>>
  /** What the programs of the folder printed (cli/prepare-command.ts); without it a folder with such tables is refused. */
  prepared?: Prepared
}>

export function folderInputs(
  flags: Readonly<{
    var: readonly string[]
    vars: string | undefined
    profile: string | undefined
    env?: string | undefined
  }>,
  tables: readonly string[] = [],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Result.Result<FolderInputs, string> {
  return Result.gen(function* () {
    const given = yield* pairs("--var", flags.var)
    const files = yield* pairs("--data", tables)
    const fromFile = flags.vars === undefined ? undefined : yield* variablesFile(flags.vars)
    return {
      flags: [
        { source: "--var", values: given },
        ...(fromFile === undefined ? [] : [{ source: "--vars", values: fromFile }]),
      ],
      ...(flags.profile === undefined ? {} : { profile: flags.profile }),
      ...(flags.env === undefined ? {} : { env: flags.env }),
      environment: {
        source: "environment",
        ignoreUnknown: true as const,
        values: Object.fromEntries(
          Object.entries(env).flatMap(([name, value]) =>
            name.startsWith(VARIABLE_ENV_PREFIX) && value !== undefined && value !== ""
              ? [[name.slice(VARIABLE_ENV_PREFIX.length).toLowerCase(), value]]
              : [],
          ),
        ),
      },
      tables: files,
    }
  })
}

function variablesFile(path: string): Result.Result<Record<string, unknown>, string> {
  const extension = extname(path)
  const parsed = Result.try({
    try: (): unknown => {
      const text = readFileSync(path, "utf8")
      return [".yaml", ".yml", ".json"].includes(extension)
        ? parseYaml(text, { schema: "core", uniqueKeys: true, maxAliasCount: 0 })
        : parseEnvFile(text)
    },
    catch: (error) => `--vars ${path}: ${String(error).split("\n")[0]}`,
  })
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  return Predicate.isObject(parsed.success)
    ? Result.succeed(parsed.success as Record<string, unknown>)
    : Result.fail(`--vars ${path} is not a map of names to values`)
}
