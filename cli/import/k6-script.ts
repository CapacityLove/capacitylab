/**
 * Скрипт k6 читается деревом и не исполняется: прямой код функции сценария раскладывается на запросы, проверки и
 * паузы, а всё, что известно только при исполнении, становится записью `lost/script` со строкой и текстом.
 */
import type {
  AnonymousFunctionDeclaration,
  AnyNode,
  ArrowFunctionExpression,
  CallExpression,
  FunctionDeclaration,
  FunctionExpression,
  Program,
} from "acorn"
import { posix } from "node:path"
import type { CapabilityId } from "./capabilities.js"
import { negated, testOf } from "./conditions.js"
import type { FormatInput } from "./format.js"
import { walkScript, pointerOf, parseScript } from "./js.js"
import { importLimits, fieldsOf, importResult, isFields, numberOf, parseJsonFile, refuse } from "./limits.js"
import { Result } from "effect"
import { secondsOf } from "./load-schedule.js"
import {
  generated,
  joined,
  jsonTree,
  literal,
  literalText,
  Template,
  variable,
  type Check,
  type Test,
  type Extract,
  type Body,
  type FormPart,
  type JsonTree,
  type NamedValue,
  type Node,
  type Origin,
  type Request,
  type SourceCheck,
  type SourceExtract,
  type Table,
  type Value,
} from "./model.js"
import { cleanName, Names } from "./names.js"
import { parseCsv } from "../contracts/load-folder.js"
import { tableName, tableOf } from "./tables.js"
import { addressOf, bodyOf, FORM, headerOf, PlanFiles, requestNames, typeOfFile, utf8Of } from "./url.js"

/** Своя функция раскрывается на столько вызовов вглубь. */
const INLINE_DEPTH = 3
const WORK_MAX = 200_000
const HTTP_METHODS: Readonly<Record<string, string>> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  del: "DELETE",
  head: "HEAD",
  options: "OPTIONS",
}

type Draft = { -readonly [K in keyof Request]: Request[K] } & {
  extracts: SourceExtract[]
  checks: SourceCheck[]
  taken: Map<string, string>
}
type FunctionNode = FunctionDeclaration | AnonymousFunctionDeclaration | FunctionExpression | ArrowFunctionExpression
type TableInfo = { name: string; columns: ReadonlyMap<string, string>; order?: Table["order"] }

/** Что известно о выражении без исполнения. */
type Known =
  | Readonly<{ t: "tree"; tree: JsonTree }>
  | Readonly<{ t: "object"; fields: ReadonlyMap<string, Known> }>
  | Readonly<{ t: "array"; items: readonly Known[] }>
  /** `JSON.stringify(…)`. */
  | Readonly<{ t: "json"; tree: JsonTree }>
  | Readonly<{ t: "response"; request: Draft }>
  | Readonly<{ t: "part"; request: Draft; name: "headers" | "cookies" | "timings" | "body" | "duration" | "size" }>
  | Readonly<{ t: "taken"; request: Draft; from: Extract; wanted: string }>
  /** Элемент списка, который обходит цикл. */
  | Readonly<{ t: "item"; name: string; pointer: string }>
  /** `__ITER % 10`. */
  | Readonly<{ t: "remainder"; value: Value; by: number }>
  | Readonly<{ t: "contains"; request: Draft; text: string }>
  | Readonly<{ t: "file"; path: string }>
  | Readonly<{ t: "upload"; path: string; filename?: string; type?: string }>
  | Readonly<{ t: "table"; table: TableInfo }>
  | Readonly<{ t: "count"; table: TableInfo }>
  | Readonly<{ t: "index"; table: TableInfo; order: Table["order"]; whole: boolean }>
  | Readonly<{ t: "row"; table: TableInfo; order: Table["order"] }>
  | Readonly<{
      t: "range"
      min: number
      max: number
      whole: boolean
      /** Бросок, из которого число получено умножением. */
      roll?: object
    }>
  | Readonly<{ t: "function"; node: FunctionNode; scope: Scope }>
  /** Имя модуля или глобальное имя: `http.get`, `Math.floor`. */
  | Readonly<{ t: "name"; path: string }>
  | Readonly<{ t: "env"; name: string }>
  /** `new grpc.Client()`. */
  | Readonly<{ t: "grpc"; client: GrpcClient }>
  | Readonly<{ t: "nothing" }>

/** Клиент gRPC: схемы, которые он загрузил, и адрес. */
type GrpcClient = {
  schemas: { name: string; services: ReadonlySet<string> }[]
  fields: Map<string, string>
  url?: Value
}
/** Коды gRPC по номеру. */
const GRPC_CODES =
  "OK CANCELLED UNKNOWN INVALID_ARGUMENT DEADLINE_EXCEEDED NOT_FOUND ALREADY_EXISTS PERMISSION_DENIED RESOURCE_EXHAUSTED FAILED_PRECONDITION ABORTED OUT_OF_RANGE UNIMPLEMENTED INTERNAL UNAVAILABLE DATA_LOSS UNAUTHENTICATED".split(
    " ",
  )
/** `cartId` — так имя поля пишет JSON protobuf. */
const camelName = (field: string) => field.replace(/_+([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())

class Scope {
  private readonly names = new Map<string, Known | undefined>()
  /** `changed` — имена, которые отсюда переприсвоены снаружи. */
  constructor(
    private readonly parent?: Scope,
    private readonly changed?: Set<string>,
  ) {}
  declare(name: string, value: Known | undefined): void {
    this.names.set(name, value)
  }
  assign(name: string, value: Known | undefined): void {
    if (this.names.has(name) || this.parent === undefined) this.names.set(name, value)
    else {
      this.changed?.add(name)
      this.parent.assign(name, value)
    }
  }
  has(name: string): boolean {
    return this.names.has(name) || this.parent?.has(name) === true
  }
  get(name: string): Known | undefined {
    return this.names.has(name) ? this.names.get(name) : this.parent?.get(name)
  }
}

const tree = (value: JsonTree): Known => ({ t: "tree", tree: value })
const text = (value: Value): Known => tree(new Template(value))
/** Вставка, которая в JSON остаётся числом. */
const number = (value: Value): Known => tree(new Template(value, true))
const NOTHING: Known = { t: "nothing" }

export class K6Script {
  private readonly program: Program
  private readonly module = new Scope()
  private readonly exports = new Map<string, FunctionNode>()
  private readonly names = new Names()
  readonly tables: Record<string, Table> = {}
  readonly files = new PlanFiles()
  private readonly tableInfos: TableInfo[] = []
  private out: Node[] = []
  private depth = 0
  /** Вложенность выражения и общий счёт работы: скрипт не исполняется, но раскрывать его без конца нельзя. */
  private level = 0
  private work = 0
  /** Проверка, за провалом которой следует `fail()` или `return`: она проваливает запрос. */
  private strict = false
  /** Имя проверки, которая разбирается. */
  private checkName: string | undefined
  private saidUntyped = false
  /** Значение случайного числа: одно на имя, а не на чтение. */
  private readonly drawn = new WeakMap<object, Value>()
  /** Что уже известно о броске `Math.random()`: доля, в которой он лежит; `null` — ветки по нему кончились. */
  private readonly rolls = new WeakMap<object, readonly [from: number, to: number] | null>()
  private env: Readonly<Record<string, string>>
  followsRedirects = true
  /** `export const options`, если это литерал. */
  options: Record<string, unknown> | undefined

  constructor(
    private readonly source: string,
    private readonly input: FormatInput,
  ) {
    this.env = input.options.env
    const isTypeScript = /\.[cm]?tsx?$/u.test(input.file.name)
    this.program =
      parseScript(source, "module") ??
      parseScript(source, "script") ??
      refuse(
        isTypeScript ? "k6_typescript" : "k6_syntax",
        `${input.file.name}: not plain JavaScript${isTypeScript ? "" : " (or nested too deep)"}; TypeScript is not read: build one .js file first, e.g. esbuild --bundle`,
      )
    this.readModule()
  }

  // ---- Верхний уровень ----

  private readModule(): void {
    const lost: AnyNode[] = []
    // Функции видны до своего места.
    for (const statement of this.program.body) {
      const inner = "declaration" in statement ? statement.declaration : statement
      if (inner?.type === "FunctionDeclaration") {
        if (inner.id !== null) this.module.declare(inner.id.name, { t: "function", node: inner, scope: this.module })
        if (statement.type === "ExportDefaultDeclaration") this.exports.set("default", inner)
        else if (statement.type === "ExportNamedDeclaration") this.exports.set(inner.id!.name, inner)
      }
    }
    for (const statement of this.program.body) {
      if (statement.type === "ImportDeclaration") this.imports(statement)
      else if (statement.type === "ExportDefaultDeclaration") {
        const { declaration } = statement
        const value =
          declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration"
            ? undefined
            : this.evaluate(declaration, this.module)
        if (value?.t === "function") this.exports.set("default", value.node)
      } else {
        const inner = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement
        if (inner === null || inner === undefined || inner.type === "FunctionDeclaration") continue
        if (inner.type === "VariableDeclaration") {
          for (const { id, init } of inner.declarations) {
            // Непонятная константа названа там, где её читают.
            const value = init ? this.evaluate(init, this.module) : undefined
            this.bind(id, value, this.module)
            if (id.type === "Identifier" && value?.t === "function" && statement.type === "ExportNamedDeclaration")
              this.exports.set(id.name, value.node)
            if (id.type === "Identifier" && id.name === "options" && value !== undefined)
              this.options = this.plain(value)
          }
        } else if (inner.type === "ExpressionStatement" && this.evaluate(inner.expression, this.module) !== undefined)
          continue
        else if (inner.type !== "EmptyStatement") lost.push(inner)
      }
    }
    this.out = []
    for (const node of lost) this.input.report.row(this.input.table.script, this.at(node), this.textOf(node))
  }

  private imports(statement: Extract_<Program["body"][number], "ImportDeclaration">): void {
    const from = String(statement.source.value)
    for (const specifier of statement.specifiers) {
      const imported =
        specifier.type === "ImportSpecifier"
          ? specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : String(specifier.imported.value)
          : ""
      this.module.declare(specifier.local.name, { t: "name", path: moduleName(from, imported) })
    }
  }

  /** Значение настроек как обычный JSON; вставки в них — то, чего без запуска не узнать. */
  private plain(value: Known): Record<string, unknown> | undefined {
    const whole = this.treeOf(value)
    let isLiteral = whole !== undefined
    const read = JSON.parse(
      JSON.stringify(whole ?? null, (_key, item: unknown) => {
        if (!(item instanceof Template)) return item
        const known = literalText(item.parts)
        if (known === undefined) isLiteral = false
        return known ?? ""
      }),
    ) as unknown
    return isLiteral && isFields(read) ? { ...read } : undefined
  }

  // ---- Функции сценария ----

  has(name: string): boolean {
    return this.exports.has(name)
  }

  get functionNames(): readonly string[] {
    return [...this.exports.keys()]
  }

  /** Шаги функции; `data` — то, что вернула подготовка. */
  run(
    name: string,
    env: Readonly<Record<string, string>>,
    data?: Known,
  ): Readonly<{ nodes: readonly Node[]; result: Known | undefined }> {
    const node = this.exports.get(name)
    if (node === undefined) return { nodes: [], result: undefined }
    const outer = [this.out, this.env] as const
    this.out = []
    this.env = { ...env, ...this.input.options.env }
    const result = this.enter(node, data === undefined ? [] : [data], this.module)
    const nodes = this.out
    ;[this.out, this.env] = outer
    return { nodes, result }
  }

  origin(name: string): Origin {
    const node = this.exports.get(name)
    return node === undefined ? { file: this.input.file.name, pointer: "" } : this.at(node)
  }

  private enter(node: FunctionNode, args: readonly (Known | undefined)[], scope: Scope): Known | undefined {
    const inner = new Scope(scope)
    node.params.forEach((param, index) => {
      if (param.type === "AssignmentPattern")
        this.bind(param.left, args[index] ?? this.evaluate(param.right, scope), inner)
      else this.bind(param, args[index], inner)
    })
    return node.body.type === "BlockStatement"
      ? this.statements(node.body.body, inner)
      : this.evaluate(node.body, inner)
  }

  /** Операторы подряд; значение — что вернула функция. */
  private statements(body: readonly AnyNode[], scope: Scope): Known | undefined {
    for (const statement of body)
      if (statement.type === "FunctionDeclaration")
        scope.declare(statement.id!.name, { t: "function", node: statement as FunctionDeclaration, scope })
    for (const [index, statement] of body.entries()) {
      if (statement.type === "IfStatement") {
        const guarded = this.attempt(() => (this.guard(statement, scope) === true ? NOTHING : undefined))
        if (guarded !== undefined) continue
        const left = this.leaving(statement, body.slice(index + 1), scope)
        if (left !== undefined) return left
      }
      if (statement.type === "ReturnStatement") {
        if (!statement.argument) return NOTHING
        const value = this.attempt(() => this.evaluate(statement.argument!, scope))
        if (value === undefined) this.lose(statement, scope)
        return value
      }
      if (!this.attempt(() => (this.statement(statement, scope) ? NOTHING : undefined))) this.lose(statement, scope)
    }
    return NOTHING
  }

  /** Непонятое выражение не оставляет после себя половины шагов. */
  private attempt<A>(run: () => A | undefined): A | undefined {
    const before = this.out.length
    const value = run()
    if (value === undefined) this.out.length = before
    return value
  }

  private statement(statement: AnyNode, scope: Scope): boolean {
    switch (statement.type) {
      case "EmptyStatement":
      case "FunctionDeclaration":
        return true
      case "ExpressionStatement":
        return this.evaluate(statement.expression, scope) !== undefined
      case "VariableDeclaration":
        return statement.declarations.every(({ id, init }) => {
          const value = init ? this.evaluate(init, scope) : NOTHING
          return value !== undefined && this.bind(id, value, scope)
        })
      case "BlockStatement":
        // `return` внутри вложенного блока меняет ход функции.
        if (hasReturn(statement)) return false
        this.statements(statement.body, new Scope(scope))
        return true
      case "IfStatement": {
        const before = this.out.length
        const test = this.evaluate(statement.test, scope)
        const known =
          test?.t === "tree" && !(test.tree instanceof Template && literalText(test.tree.parts) === undefined)
        // Запрос внутри условия разбирался бы дважды.
        if (!known) return this.out.length === before && this.branches(statement, scope)
        const branch = truthy(test.tree) ? statement.consequent : statement.alternate
        if (branch && hasReturn(branch)) return false
        return branch === null || branch === undefined || this.statement(branch, scope)
      }
      case "ForStatement":
        return this.counted(statement, scope)
      case "ForOfStatement":
        return this.over(statement, scope)
      default:
        return false
    }
  }

  /** Условие, которое решится в прогоне: ветки сценария или случайный выбор. */
  private branches(statement: Extract_<AnyNode, "IfStatement">, scope: Scope): boolean {
    const { test, consequent, alternate } = statement
    if (hasReturn(consequent) || (alternate && hasReturn(alternate))) return false
    const once = alternate ? undefined : this.firstPass(test)
    if (once !== undefined) {
      const inner = new Scope(scope, new Set())
      const before = this.module.get(once)
      let nodes: readonly Node[] = []
      this.nested(
        () => void this.statements(consequent.type === "BlockStatement" ? consequent.body : [consequent], inner),
        (children) => (nodes = children),
      )
      // `if (!token) token = login()`: без присвоения это обычное условие.
      if (once === "" || this.module.get(once) !== before) {
        if (nodes.length > 0)
          this.out.push({
            _tag: "Group",
            name: this.textOf(test),
            once: true,
            children: nodes,
            origin: this.at(statement),
          })
        return true
      }
      return false
    }
    const chance = this.chance(test, scope)
    const found = chance === undefined ? this.test(test, scope) : undefined
    if (chance === undefined && found === undefined) return false
    const changed = new Set<string>()
    const inside = (branch: AnyNode | null | undefined): readonly Node[] => {
      let nodes: readonly Node[] = []
      const inner = new Scope(scope, changed)
      this.nested(
        () => {
          if (branch) this.statements(branch.type === "BlockStatement" ? branch.body : [branch], inner)
        },
        (children) => (nodes = children),
      )
      return nodes
    }
    this.fork(
      statement,
      test,
      chance?.share,
      found,
      this.within(chance, chance?.yes, () => inside(consequent)),
      this.within(chance, chance?.no, () => inside(alternate)),
    )
    // Что присвоила одна из веток, после них неизвестно.
    for (const name of changed) scope.assign(name, undefined)
    return true
  }

  /**
   * Условие «первый проход этого пользователя»: `__ITER === 0` — пустая строка, `!token` — имя переменной модуля, в
   * которой ещё ничего нет.
   */
  private firstPass(test: AnyNode): string | undefined {
    if (test.type === "BinaryExpression")
      return /^(?:__ITER|exec\.vu\.iterationIn\w+)\s*={2,3}\s*0$/u.test(this.textOf(test)) ? "" : undefined
    if (test.type !== "UnaryExpression" || test.operator !== "!" || test.argument.type !== "Identifier")
      return undefined
    const { name } = test.argument
    const value = this.module.get(name)
    const isEmpty = value === undefined || value.t === "nothing" || (value.t === "tree" && !truthy(value.tree))
    return this.module.has(name) && isEmpty ? name : undefined
  }

  private fork(
    node: AnyNode,
    test: AnyNode,
    chance: number | undefined,
    found: Test | undefined,
    then: readonly Node[],
    otherwise: readonly Node[],
  ): void {
    const origin = this.at(node)
    if (then.length + otherwise.length === 0) return
    if (chance === undefined) {
      this.out.push({ _tag: "If", condition: this.textOf(test), test: found!, then, otherwise, origin })
      return
    }
    const share = Math.round(chance * 10_000) / 100
    this.out.push({
      _tag: "Choose",
      branches: [
        { name: "then", weight: share, children: then },
        { name: "otherwise", weight: +(100 - share).toFixed(2), children: otherwise },
      ],
      origin,
    })
  }

  /** Разбирает ветку, помня, где в ней лежит бросок; после ветки он истрачен: независимым вторым условие не бывает. */
  private within<A>(chance: Chance | undefined, part: Part | undefined, run: () => A): A {
    if (chance !== undefined) this.rolls.set(chance.roll, part!)
    const value = run()
    if (chance !== undefined) this.rolls.set(chance.roll, null)
    return value
  }

  /** `Math.random() < 0.3` — доля проходов; в `else` того же броска — доля от остатка. */
  private chance(node: AnyNode, scope: Scope): Chance | undefined {
    if (node.type === "ParenthesizedExpression") return this.chance(node.expression, scope)
    if (node.type !== "BinaryExpression" || node.left.type === "PrivateIdentifier") return undefined
    const [left, right] = [this.evaluate(node.left, scope), this.evaluate(node.right, scope)]
    const limit = this.number(right)
    if (left?.t !== "range" || limit === undefined || left.whole || left.min !== 0 || left.max <= 0) return undefined
    const roll = left.roll ?? left
    const known = this.rolls.get(roll)
    if (known === null) return undefined
    const [from, to] = known ?? [0, 1]
    const at = Math.min(to, Math.max(from, limit / left.max))
    const share = to > from ? (at - from) / (to - from) : 1
    if (/^<=?$/u.test(node.operator)) return { roll, share, yes: [from, at], no: [at, to] }
    return /^>=?$/u.test(node.operator) ? { roll, share: 1 - share, yes: [at, to], no: [from, at] } : undefined
  }

  private test(node: AnyNode, scope: Scope): Test | undefined {
    const found: { request: Draft; status: number }[] = []
    const test = testOf(node, (inner) => {
      const known = this.evaluate(inner, scope)
      switch (known?.t) {
        case "nothing":
          return { literal: null }
        case "remainder":
          return { remainder: known.value, by: known.by }
        case "taken": {
          const value = this.valueOf(known)
          return value === undefined ? undefined : { value }
        }
        case "tree": {
          const literal = this.scalar(known)
          if (literal !== undefined) return { literal }
          return known.tree instanceof Template ? { value: known.tree.parts } : undefined
        }
        default:
          return undefined
      }
    })
    if (test === undefined) return undefined
    // Статус, о котором спрашивает условие, до него и должен дойти.
    walkScript(node, (inner) => {
      if (inner.type !== "BinaryExpression" || inner.left.type === "PrivateIdentifier") return
      const [left, right] = [this.evaluate(inner.left, scope), this.evaluate(inner.right, scope)]
      const status = this.number(right)
      if (left?.t === "taken" && left.from.kind === "status" && status !== undefined)
        found.push({ request: left.request, status })
    })
    for (const { request, status } of found)
      if (status >= 400 && status <= 599) request.alsoExpect = [...(request.alsoExpect ?? []), status]
    return test
  }

  /** `if (условие) return`: остаток функции идёт только без него. */
  private leaving(statement: AnyNode, rest: readonly AnyNode[], scope: Scope): Known | undefined {
    if (statement.type !== "IfStatement" || statement.alternate) return undefined
    const body = statement.consequent.type === "BlockStatement" ? statement.consequent.body : [statement.consequent]
    const last = body.at(-1)
    if (last?.type !== "ReturnStatement" || last.argument || !this.isOpen(statement.test, scope)) return undefined
    const isQuiet = body
      .slice(0, -1)
      .every((inner) => this.isFail(inner, scope) || (inner.type === "ExpressionStatement" && this.isLog(inner, scope)))
    if (!isQuiet) return undefined
    const chance = this.chance(statement.test, scope)
    const found = chance === undefined ? this.test(statement.test, scope) : undefined
    if (chance === undefined && found === undefined) return undefined
    let result: Known | undefined
    this.nested(
      () => (result = this.within(chance, chance?.no, () => this.statements(rest, scope))),
      (children) =>
        this.fork(
          statement,
          statement.test,
          chance === undefined ? undefined : 1 - chance.share,
          found === undefined ? undefined : negated(found),
          children,
          [],
        ),
    )
    return result ?? NOTHING
  }

  /** Решится ли выражение только в прогоне; запросов и проверок в нём нет. */
  private isOpen(node: AnyNode, scope: Scope): boolean {
    let calls = false
    walkScript(node, (inner) => {
      if (inner.type !== "CallExpression" || inner.callee.type === "Super") return
      const callee = this.evaluate(inner.callee, scope)
      if (callee?.t === "function" || (callee?.t === "name" && /^(?:http|k6)\./u.test(callee.path))) calls = true
    })
    if (calls) return false
    const test = this.evaluate(node, scope)
    return test?.t !== "tree" || (test.tree instanceof Template && literalText(test.tree.parts) === undefined)
  }
  private isLog(node: Extract_<AnyNode, "ExpressionStatement">, scope: Scope): boolean {
    if (node.expression.type !== "CallExpression" || node.expression.callee.type === "Super") return false
    const callee = this.evaluate(node.expression.callee, scope)
    return callee?.t === "name" && callee.path.startsWith("console.")
  }

  /** `if (!check(…)) { fail(…) }`: провал проверки кончает итерацию, поэтому она не мягкая. */
  private guard(statement: Extract_<AnyNode, "IfStatement">, scope: Scope): boolean | undefined {
    const { test, consequent, alternate } = statement
    if (
      test.type !== "UnaryExpression" ||
      test.operator !== "!" ||
      test.argument.type !== "CallExpression" ||
      alternate
    )
      return undefined
    const callee = this.evaluate(test.argument.callee as AnyNode, scope)
    if (callee?.t !== "name" || callee.path !== "k6.check") return undefined
    const body = consequent.type === "BlockStatement" ? consequent.body : [consequent]
    const stops = body.some((inner) => inner.type === "ReturnStatement" || this.isFail(inner, scope))
    const isPlain = body.every(
      (inner) =>
        (inner.type === "ReturnStatement" && !inner.argument) ||
        (inner.type === "ExpressionStatement" &&
          (this.isFail(inner, scope) || this.evaluate(inner.expression, scope)?.t === "nothing")),
    )
    return isPlain ? this.checked(test.argument, scope, stops) : undefined
  }

  private isFail(node: AnyNode, scope: Scope): boolean {
    const call = node.type === "ExpressionStatement" ? node.expression : node
    if (call.type !== "CallExpression" || call.callee.type === "Super") return false
    const callee = this.evaluate(call.callee, scope)
    return callee?.t === "name" && callee.path === "k6.fail"
  }

  private checked(call: AnyNode, scope: Scope, strict: boolean): boolean {
    const outer = this.strict
    this.strict = strict
    const value = this.evaluate(call, scope)
    this.strict = outer
    return value !== undefined
  }

  private counted(loop: Extract_<AnyNode, "ForStatement">, scope: Scope): boolean {
    const { init, test, update, body } = loop
    if (init?.type !== "VariableDeclaration" || init.declarations.length !== 1 || hasReturn(body)) return false
    const [declared] = init.declarations
    const name = declared!.id.type === "Identifier" ? declared!.id.name : ""
    const from = declared!.init ? this.number(this.evaluate(declared!.init, scope)) : undefined
    const steps =
      (update?.type === "UpdateExpression" && update.operator === "++") ||
      (update?.type === "AssignmentExpression" &&
        update.operator === "+=" &&
        this.number(this.evaluate(update.right, scope)) === 1)
    if (
      from === undefined ||
      !steps ||
      test?.type !== "BinaryExpression" ||
      (test.operator !== "<" && test.operator !== "<=")
    )
      return false
    if (test.left.type !== "Identifier" || test.left.name !== name) return false
    const to = this.number(this.evaluate(test.right, scope))
    if (to === undefined) return false
    if (carriedNames(body, (used) => scope.has(used))) return false
    const inner = new Scope(scope)
    const index = this.names.claim(name)
    inner.declare(name, number(variable(index)))
    const count = Math.max(0, to - from + (test.operator === "<=" ? 1 : 0))
    this.nested(
      () => this.statements(body.type === "BlockStatement" ? body.body : [body], inner),
      (children) => this.out.push({ _tag: "Loop", count, index, from, children, origin: this.at(loop) }),
    )
    return true
  }

  private over(loop: Extract_<AnyNode, "ForOfStatement">, scope: Scope): boolean {
    const { left, right, body } = loop
    const source = this.evaluate(right, scope)
    const list = this.treeOf(source ?? NOTHING)
    if (left.type !== "VariableDeclaration" || left.declarations[0]!.id.type !== "Identifier" || hasReturn(body))
      return false
    if (carriedNames(body, (used) => scope.has(used))) return false
    if (source?.t === "taken" && source.from.kind === "json") return this.each(loop, source, scope)
    if (!Array.isArray(list)) return false
    const values = (list as readonly JsonTree[]).map((item) =>
      item instanceof Template ? literalText(item.parts) : typeof item === "object" ? undefined : String(item),
    )
    if (!values.every((value): value is string => value !== undefined)) return false
    const name = this.names.claim(left.declarations[0]!.id.name)
    const inner = new Scope(scope)
    inner.declare(left.declarations[0]!.id.name, text(variable(name)))
    this.nested(
      () => this.statements(body.type === "BlockStatement" ? body.body : [body], inner),
      (children) => this.out.push({ _tag: "Loop", over: { variable: name, values }, children, origin: this.at(loop) }),
    )
    return true
  }

  /** `for (const p of res.json("items"))`: список станет известен в прогоне. */
  private each(loop: Extract_<AnyNode, "ForOfStatement">, source: TakenValue, scope: Scope): boolean {
    const { left, body, right } = loop
    if (left.type !== "VariableDeclaration" || left.declarations[0]!.id.type !== "Identifier") return false
    const name = this.names.claim(left.declarations[0]!.id.name)
    const list = this.valueOf(source)
    if (list === undefined) return false
    const inner = new Scope(scope)
    inner.declare(left.declarations[0]!.id.name, { t: "item", name, pointer: "" })
    this.nested(
      () => this.statements(body.type === "BlockStatement" ? body.body : [body], inner),
      (children) =>
        this.out.push({
          _tag: "Loop",
          while: this.textOf(right),
          each: { variable: name, list },
          children,
          origin: this.at(loop),
        }),
    )
    return true
  }

  private nested(run: () => void, wrap: (children: readonly Node[]) => void): void {
    const outer = this.out
    const children: Node[] = []
    this.out = children
    run()
    this.out = outer
    wrap(children)
  }

  /** Кусок скрипта, который не понят: его переменные дальше недоступны. */
  private lose(node: AnyNode, scope: Scope): void {
    const provides: string[] = []
    const roots = new Set<string>()
    walkScript(node, (inner) => {
      if (inner.type === "Identifier") {
        const known = scope.get(inner.name)
        if (known?.t === "name") roots.add(known.path.split(".")[0]!)
        if (known?.t === "grpc") roots.add("grpc")
      }
      const target =
        inner.type === "VariableDeclarator" ? inner.id : inner.type === "AssignmentExpression" ? inner.left : undefined
      const names =
        target?.type === "Identifier"
          ? [target.name]
          : target?.type === "ObjectPattern"
            ? target.properties.flatMap((property) =>
                property.type === "Property" && property.value.type === "Identifier" ? [property.value.name] : [],
              )
            : []
      for (const name of names) {
        const unique = this.names.claim(name)
        provides.push(unique)
        if (scope.has(name)) scope.assign(name, text(variable(unique)))
        else scope.declare(name, text(variable(unique)))
      }
    })
    const capability: CapabilityId = roots.has("grpc") ? "grpc" : roots.has("browser") ? "browser" : "script"
    this.out.push({ _tag: "Unsupported", capability, element: this.textOf(node), provides, origin: this.at(node) })
  }

  private bind(target: AnyNode, value: Known | undefined, scope: Scope): boolean {
    if (target.type === "Identifier") {
      scope.declare(target.name, value)
      return true
    }
    if (value === undefined) return false
    if (target.type === "ArrayPattern")
      return target.elements.every((element, index) => {
        const inner = element === null ? NOTHING : this.member(value, String(index))
        return inner !== undefined && (element === null || this.bind(element, inner, scope))
      })
    if (target.type !== "ObjectPattern") return false
    return target.properties.every((property) => {
      if (property.type !== "Property" || property.computed || property.key.type !== "Identifier") return false
      const inner = this.member(value, property.key.name)
      return inner !== undefined && this.bind(property.value, inner, scope)
    })
  }

  private at(node: AnyNode): Origin {
    return { file: this.input.file.name, pointer: "", line: node.loc?.start.line ?? 1 }
  }
  private textOf(node: AnyNode): string {
    return this.source.slice(node.start, node.end)
  }

  // ---- Выражения ----

  private evaluate(node: AnyNode, scope: Scope): Known | undefined {
    if (++this.work > WORK_MAX)
      refuse("too_many_nodes", `${this.input.file.name}: the script unfolds into too many steps`)
    if (this.level > importLimits.depth) return undefined
    this.level++
    const value = this.read(node, scope)
    this.level--
    return value
  }

  private read(node: AnyNode, scope: Scope): Known | undefined {
    switch (node.type) {
      case "Literal":
        return node.value === null || ["string", "number", "boolean"].includes(typeof node.value)
          ? tree(jsonTree(node.value))
          : undefined
      case "TemplateLiteral":
        return this.template(node, scope)
      case "Identifier":
        if (node.name === "__VU") return number(generated({ kind: "user" }))
        if (node.name === "__ITER") return number(generated({ kind: "iteration" }))
        if (node.name === "undefined") return NOTHING
        return scope.has(node.name) ? scope.get(node.name) : { t: "name", path: node.name }
      case "ParenthesizedExpression":
      case "ChainExpression":
        return this.evaluate(node.expression, scope)
      case "AwaitExpression":
        return this.evaluate(node.argument, scope)
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return { t: "function", node: node as FunctionNode, scope }
      case "ObjectExpression": {
        const fields = new Map<string, Known>()
        for (const property of node.properties) {
          if (property.type === "SpreadElement") {
            const inner = this.evaluate(property.argument, scope)
            if (inner?.t !== "object") return undefined
            for (const [key, value] of inner.fields) fields.set(key, value)
            continue
          }
          const key =
            !property.computed && property.key.type === "Identifier"
              ? property.key.name
              : this.string(this.evaluate(property.key, scope))
          const value = this.evaluate(property.value, scope)
          if (key === undefined || value === undefined) return undefined
          fields.set(key, value)
        }
        return { t: "object", fields }
      }
      case "ArrayExpression": {
        const items = node.elements.map((item) =>
          item === null || item.type === "SpreadElement" ? undefined : this.evaluate(item, scope),
        )
        return items.every((item): item is Known => item !== undefined) ? { t: "array", items } : undefined
      }
      case "MemberExpression": {
        const object = this.evaluate(node.object, scope)
        if (object === undefined) return undefined
        if (!node.computed)
          return node.property.type === "Identifier" ? this.member(object, node.property.name) : undefined
        const index = this.evaluate(node.property, scope)
        if (index?.t === "index" && object.t === "table" && index.whole)
          return { t: "row", table: object.table, order: index.order }
        const key = this.string(index)
        return key === undefined ? undefined : this.member(object, key)
      }
      case "CallExpression":
        return this.call(node, scope)
      case "NewExpression":
        return this.construct(node.callee as AnyNode, node.arguments, scope)
      case "TaggedTemplateExpression": {
        const tag = this.evaluate(node.tag, scope)
        return tag?.t === "name" && tag.path === "http.url" ? this.template(node.quasi, scope) : undefined
      }
      case "AssignmentExpression": {
        const value = node.operator === "=" ? this.evaluate(node.right, scope) : undefined
        if (value === undefined || node.left.type !== "Identifier") return undefined
        scope.assign(node.left.name, value)
        return value
      }
      case "ConditionalExpression": {
        const test = this.evaluate(node.test, scope)
        if (test?.t !== "tree" || (test.tree instanceof Template && literalText(test.tree.parts) === undefined))
          return undefined
        return this.evaluate(truthy(test.tree) ? node.consequent : node.alternate, scope)
      }
      case "UnaryExpression": {
        const value = this.number(this.evaluate(node.argument, scope))
        return node.operator === "-" && value !== undefined
          ? tree(-value)
          : node.operator === "+" && value !== undefined
            ? tree(value)
            : undefined
      }
      case "LogicalExpression": {
        if (node.operator === "||" && this.isFail(node.right, scope))
          return this.checked(node.left, scope, true) ? NOTHING : undefined
        const left = this.evaluate(node.left, scope)
        // Переменная среды без значения: дальше идёт умолчание скрипта.
        if (left?.t === "env") return node.operator === "&&" ? undefined : this.evaluate(node.right, scope)
        if (left?.t === "nothing") return node.operator === "&&" ? left : this.evaluate(node.right, scope)
        if (left?.t !== "tree" || (left.tree instanceof Template && literalText(left.tree.parts) === undefined))
          return undefined
        const goes = node.operator === "??" ? left.tree === null : truthy(left.tree) === (node.operator === "&&")
        return goes ? this.evaluate(node.right, scope) : left
      }
      case "BinaryExpression":
        return node.left.type === "PrivateIdentifier"
          ? undefined
          : this.binary(node.operator, this.evaluate(node.left, scope), this.evaluate(node.right, scope))
      default:
        return undefined
    }
  }

  private template(node: Extract_<AnyNode, "TemplateLiteral">, scope: Scope): Known | undefined {
    const parts: Value[] = []
    for (const [index, quasi] of node.quasis.entries()) {
      parts.push(literal(quasi.value.cooked ?? ""))
      const inner = node.expressions[index]
      if (inner === undefined) continue
      const value = this.valueOf(this.evaluate(inner, scope))
      if (value === undefined) return undefined
      parts.push(value)
    }
    return text(joined(parts.flat()))
  }

  private binary(operator: string, left: Known | undefined, right: Known | undefined): Known | undefined {
    if (left === undefined || right === undefined) return undefined
    const [a, b] = [rangeOf(left), rangeOf(right)]
    if (a !== undefined && b !== undefined) {
      if (operator === "+") return ranged(a.min + b.min, a.max + b.max, a.whole && b.whole)
      if (operator === "-") return ranged(a.min - b.max, a.max - b.min, a.whole && b.whole)
      const fixed = a.min === a.max || b.min === b.max
      const roll = left.t === "range" ? (left.roll ?? left) : right.t === "range" ? (right.roll ?? right) : undefined
      if (operator === "*" && fixed)
        return ranged(a.min * b.min, a.max * b.max, a.whole && b.whole && a.min === a.max && b.min === b.max, roll)
      if (operator === "/" && b.min === b.max && b.min !== 0) return ranged(a.min / b.min, a.max / b.min, false, roll)
      if (a.min === a.max && b.min === b.max) {
        if (/^={2,3}$/u.test(operator)) return tree(a.min === b.min)
        if (/^!={1,2}$/u.test(operator)) return tree(a.min !== b.min)
        if (operator === "<") return tree(a.min < b.min)
        if (operator === ">") return tree(a.min > b.min)
        if (operator === "%") return tree(a.min % b.min)
      }
      return undefined
    }
    if (operator === "%" && left.t === "tree" && left.tree instanceof Template && b !== undefined && b.min === b.max)
      return b.whole && b.min > 0 ? { t: "remainder", value: left.tree.parts, by: b.min } : undefined
    // `Math.random() * users.length` и `__ITER % users.length`.
    if (operator === "*" && left.t === "range" && left.min === 0 && left.max === 1 && right.t === "count")
      return { t: "index", table: right.table, order: "random", whole: false }
    if (operator === "%" && right.t === "count" && left.t === "tree" && left.tree instanceof Template) {
      const [only] = left.tree.parts
      if (left.tree.parts.length !== 1 || only?._tag !== "Generated") return undefined
      if (only.generator.kind === "user") return { t: "index", table: right.table, order: "user", whole: true }
      if (only.generator.kind !== "iteration") return undefined
      return { t: "index", table: right.table, order: "sequential", whole: true }
    }
    const [one, two] = [this.string(left), this.string(right)]
    if (one !== undefined && two !== undefined && /^[!=]={1,2}$/u.test(operator))
      return tree(operator.startsWith("!") ? one !== two : one === two)
    if (operator !== "+") return undefined
    const [first, second] = [this.valueOf(left), this.valueOf(right)]
    return first === undefined || second === undefined ? undefined : text(joined([...first, ...second]))
  }

  private member(object: Known, key: string): Known | undefined {
    switch (object.t) {
      case "name":
        if (object.path === "__ENV") return this.fromEnv(key)
        if (
          /^exec\.(?:scenario\.iterationIn(?:Test|Instance)|vu\.iterationIn(?:Scenario|Instance))$/u.test(
            `${object.path}.${key}`,
          )
        )
          return number(generated({ kind: "iteration" }))
        if (/^exec\.vu\.idIn(?:Test|Instance)$/u.test(`${object.path}.${key}`))
          return number(generated({ kind: "user" }))
        return { t: "name", path: `${object.path}.${key}` }
      case "object":
        return object.fields.get(key) ?? NOTHING
      case "array":
        return key === "length" ? tree(object.items.length) : object.items[Number(key)]
      case "tree": {
        const { tree: value } = object
        if (Array.isArray(value)) {
          if (key === "length") return tree(value.length)
          const item = (value as readonly JsonTree[])[Number(key)]
          return item === undefined ? undefined : tree(item)
        }
        if (value instanceof Template || typeof value !== "object" || value === null) return undefined
        const item = (value as Readonly<Record<string, JsonTree>>)[key]
        return item === undefined ? undefined : tree(item)
      }
      case "response":
        if (key === "status") return { t: "taken", request: object.request, from: { kind: "status" }, wanted: "status" }
        if (object.request.grpc !== undefined)
          return key === "message"
            ? { t: "taken", request: object.request, from: { kind: "json", pointer: "" }, wanted: "message" }
            : undefined
        return key === "headers" || key === "cookies" || key === "timings" || key === "body"
          ? { t: "part", request: object.request, name: key }
          : undefined
      case "part":
        if (object.name === "headers")
          return { t: "taken", request: object.request, from: { kind: "header", name: key.toLowerCase() }, wanted: key }
        if (object.name === "timings") return key === "duration" ? { ...object, name: "duration" } : undefined
        if (object.name === "body") return key === "length" ? { ...object, name: "size" } : undefined
        // `res.cookies.sid[0].value`.
        return object.name === "cookies"
          ? {
              t: "taken",
              request: object.request,
              from: { kind: "other", capability: "extract_cookie", detail: { name: key } },
              wanted: key,
            }
          : undefined
      case "taken": {
        const { from } = object
        if (from.kind === "other" && from.capability === "extract_cookie")
          return key === "0" || key === "value" ? object : undefined
        if (from.kind !== "json" || key === "length") return undefined
        return {
          ...object,
          from: {
            kind: "json",
            pointer: `${from.pointer}${pointerOf([this.fieldNames.get(object.request)?.get(key) ?? key])}`,
          },
          wanted: /^\d+$/u.test(key) ? object.wanted : key,
        }
      }
      case "item":
        return key === "length" ? undefined : { ...object, pointer: `${object.pointer}${pointerOf([key])}` }
      case "table":
        return key === "length" ? { t: "count", table: object.table } : undefined
      case "row": {
        const column = object.table.columns.get(key)
        if (column === undefined) return undefined
        this.tables[object.table.name] = {
          ...this.tables[object.table.name]!,
          order: (object.table.order ??= object.order),
        }
        return tree(new Template([{ _tag: "Column", table: object.table.name, column }], true))
      }
      default:
        return undefined
    }
  }

  private fromEnv(name: string): Known {
    const value = this.env[name]
    return value === undefined ? { t: "env", name } : text(literal(value))
  }

  // ---- Вызовы ----

  private call(node: CallExpression, scope: Scope): Known | undefined {
    const { callee } = node
    const args = node.arguments
    if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
      const object = this.evaluate(callee.object, scope)
      if (object?.t === "grpc" && /^(?:asyncI|i)nvoke$/u.test(callee.property.name))
        return this.invoke(object.client, args, scope, node)
      if (object !== undefined && object.t !== "name") return this.method(object, callee.property.name, args, scope)
    }
    const target = callee.type === "Super" ? undefined : this.evaluate(callee, scope)
    if (target?.t === "function") {
      if (this.depth >= INLINE_DEPTH) return undefined
      const values = args.map((arg) => (arg.type === "SpreadElement" ? undefined : this.evaluate(arg, scope)))
      if (values.includes(undefined)) return undefined
      this.depth++
      const result = this.enter(target.node, values, target.scope)
      this.depth--
      return result
    }
    return target?.t === "name" ? this.builtin(target.path, node, scope) : undefined
  }

  // ---- gRPC ----

  private grpc(client: GrpcClient, name: string, args: readonly AnyNode[], scope: Scope): Known | undefined {
    const values = args.map((arg) => this.evaluate(arg, scope))
    switch (name) {
      case "close":
        return NOTHING
      case "load": {
        const [folders, ...names] = values
        const roots = folders?.t === "array" ? folders.items.map((item) => this.string(item) ?? ".") : ["."]
        const files = names.map((item) => this.string(item))
        return files.length > 0 && files.every((file) => file !== undefined && this.schema(client, roots, file, false))
          ? NOTHING
          : undefined
      }
      case "loadProtoset": {
        const path = this.string(values[0])
        const bytes = path === undefined ? undefined : this.neighbour(path)
        if (bytes === undefined) return undefined
        // Набор описаний здесь не разбирается: его сервисы проверит `check`.
        client.schemas.push({ name: this.files.addSchema(path!, bytes, false), services: new Set() })
        return NOTHING
      }
      case "connect": {
        const [address, params] = [this.valueOf(values[0]), values[1] ?? NOTHING]
        const option = (key: string) => (params.t === "object" ? params.fields.get(key) : undefined)
        if (address === undefined || option("tls") !== undefined || option("reflect") !== undefined) return undefined
        const isPlain = option("plaintext")
        client.url = joined([
          ...literal(isPlain?.t === "tree" && isPlain.tree === true ? "http://" : "https://"),
          ...address,
        ])
        return NOTHING
      }
      default:
        return undefined
    }
  }

  private neighbour(path: string): Uint8Array | undefined {
    const bytes = this.input.neighbours.read(path)
    if (bytes === undefined)
      this.input.report.rowOnce(this.input.table.file_missing, { file: this.input.file.name, pointer: "" }, path)
    return bytes
  }

  /** Схема и всё, что она берёт через `import`. */
  private schema(client: GrpcClient, roots: readonly string[], file: string, imported: boolean): boolean {
    if (file.startsWith("google/protobuf/")) return true
    const places = roots.map((root) => (/^\.?\/?$/u.test(root) ? file : `${root.replace(/\/$/u, "")}/${file}`))
    const bytes =
      places.map((place) => this.input.neighbours.read(place)).find((found) => found !== undefined) ??
      this.neighbour(places[0] ?? file)
    if (bytes === undefined) return false
    const source = new TextDecoder().decode(bytes).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "")
    const path = posix.normalize(file)
    // Схема ложится в папку под своим путём: за её пределы он не выводит.
    if (path.startsWith("..") || posix.isAbsolute(path)) return false
    const isKnown = Object.values(this.files.files).some(({ schema }) => schema?.path === `data/proto/${path}`)
    const name = this.files.addSchema(path, bytes, imported)
    for (const [, field] of source.matchAll(/\b([a-z]\w*_\w*)\s*=\s*\d+/gu))
      client.fields.set(camelName(field!), field!)
    const scope = /\bpackage\s+([\w.]+)\s*;/u.exec(source)?.[1]
    const services = [...source.matchAll(/\bservice\s+(\w+)\s*\{/gu)].map(([, service]) =>
      scope === undefined ? service! : `${scope}.${service!}`,
    )
    if (!imported) client.schemas.push({ name, services: new Set(services) })
    if (isKnown && imported) return true
    return [...source.matchAll(/\bimport\s+(?:public\s+|weak\s+)?"([^"]+)"/gu)].every(([, inner]) =>
      this.schema(client, roots, inner!, true),
    )
  }

  /** `client.invoke("shop.Cart/Add", {…}, {metadata, timeout, tags})`. */
  private invoke(client: GrpcClient, args: readonly AnyNode[], scope: Scope, node: AnyNode): Known | undefined {
    const [method, data = NOTHING, params = NOTHING] = args.map((arg) => this.evaluate(arg, scope))
    const path = this.string(method)?.replace(/^\//u, "")
    const service = path?.split("/")[0]
    const message = this.treeOf(data.t === "nothing" ? tree({}) : data)
    const { url } = client
    if (path === undefined || !/^[\w.]+\/\w+$/u.test(path) || message === undefined || url === undefined)
      return undefined
    const schema =
      client.schemas.find(({ services }) => services.has(service!)) ??
      client.schemas.find(({ services }) => services.size === 0)
    if (schema === undefined) return undefined
    const setting = (name: string): Known => (params.t === "object" ? (params.fields.get(name) ?? NOTHING) : NOTHING)
    const known = new Map([...(params.t === "object" ? params.fields : [])])
    known.set("headers", setting("metadata"))
    const request = this.request(
      "POST",
      text([...url, ...literal(`/${path}`)]),
      NOTHING,
      { t: "object", fields: known },
      this.at(node),
    )
    if (request === undefined) return undefined
    const named = (item: JsonTree): JsonTree => {
      if (item instanceof Template || typeof item !== "object" || item === null) return item
      if (Array.isArray(item)) return (item as readonly JsonTree[]).map(named)
      return Object.fromEntries(
        Object.entries(item).map(([key, inner]) => [client.fields.get(key) ?? key, named(inner)]),
      )
    }
    const { followsRedirects: _, success: __, ...call } = request
    const hasName = setting("tags").t === "object" && call.name !== requestNames("POST", literal(`/${path}`)).name
    const draft: Draft = {
      ...call,
      ...(hasName ? {} : { name: path.split(".").at(-1)!, stepId: cleanName(path.split("/")[1]!, "call") }),
      success: "200..399",
      body: { kind: "json", contentType: "application/grpc", value: named(message) },
      grpc: { schema: schema.name },
    }
    this.fieldNames.set(draft, client.fields)
    this.out.push(draft)
    return { t: "response", request: draft }
  }
  /** Имена полей ответа: JSON в k6 пишет их иначе, чем схема. */
  private readonly fieldNames = new Map<Draft, ReadonlyMap<string, string>>()

  private method(object: Known, name: string, args: readonly AnyNode[], scope: Scope): Known | undefined {
    if (object.t === "grpc") return this.grpc(object.client, name, args, scope)
    const first = args[0] === undefined ? undefined : this.evaluate(args[0], scope)
    if (object.t === "response" && name === "json") {
      if (args.length === 0)
        return { t: "taken", request: object.request, from: { kind: "json", pointer: "" }, wanted: "body" }
      const path = this.string(first)
      // Путь gjson: запросы и модификаторы — не одно место.
      if (path === undefined || /[#*?|@()\\!{}[\]]/u.test(path)) return undefined
      const names = path.split(".")
      return {
        t: "taken",
        request: object.request,
        from: { kind: "json", pointer: pointerOf(names) },
        wanted: names.findLast((item) => !/^\d+$/u.test(item)) ?? "value",
      }
    }
    if (object.t === "part" && object.name === "body" && name === "includes") {
      const found = this.string(first)
      return found === undefined ? undefined : { t: "contains", request: object.request, text: found }
    }
    if (name === "toString" && args.length === 0) {
      const value = this.valueOf(object)
      return value === undefined ? undefined : text(value)
    }
    if (object.t === "part" && object.name === "headers" && name === "get")
      return this.string(first) === undefined ? undefined : this.member(object, this.string(first)!)
    return undefined
  }

  private builtin(path: string, node: CallExpression, scope: Scope): Known | undefined {
    const args = node.arguments
    const value = (index: number) =>
      args[index] === undefined || args[index].type === "SpreadElement" ? undefined : this.evaluate(args[index], scope)
    const http = /^http\.(\w+)$/u.exec(path)?.[1]
    if (http !== undefined && Object.hasOwn(HTTP_METHODS, http)) {
      const hasBody = http !== "get" && http !== "head"
      return this.respond(
        HTTP_METHODS[http]!,
        value(0),
        hasBody ? args[1] : undefined,
        args[hasBody ? 2 : 1],
        scope,
        node,
      )
    }
    switch (path) {
      case "http.request":
      case "http.asyncRequest": {
        const method = this.string(value(0))
        return method === undefined
          ? undefined
          : this.respond(method.toUpperCase(), value(1), args[2], args[3], scope, node)
      }
      case "http.batch":
        return this.batch(args[0], scope, node)
      case "http.file": {
        const file = value(0)
        const [filename, type] = [this.string(value(1)), this.string(value(2))]
        return file?.t === "file"
          ? {
              t: "upload",
              path: file.path,
              ...(filename === undefined ? {} : { filename }),
              ...(type === undefined ? {} : { type }),
            }
          : undefined
      }
      case "http.expectedStatuses": {
        const statuses = args.map((_, index) => this.number(value(index)))
        return tree(statuses.includes(undefined) ? [] : (statuses as number[]))
      }
      case "http.setResponseCallback":
      case "k6.randomSeed":
        return NOTHING
      case "k6.sleep": {
        const range = rangeOf(value(0) ?? NOTHING)
        if (range === undefined) return undefined
        const [minMs, maxMs] = [Math.max(0, range.min * 1000), Math.max(0, range.max * 1000)]
        this.out.push({ _tag: "Pause", minMs, maxMs, origin: this.at(node) })
        return NOTHING
      }
      case "k6.group": {
        const name = this.string(value(0))
        const body = value(1)
        if (name === undefined || body?.t !== "function") return undefined
        let result: Known | undefined
        this.nested(
          () => (result = this.enter(body.node, [], body.scope)),
          (children) => this.out.push({ _tag: "Group", name, children, origin: this.at(node) }),
        )
        return result ?? NOTHING
      }
      case "k6.check":
        return this.checks(value(0), args[1], scope)
      case "JSON.stringify": {
        const inner = this.treeOf(value(0) ?? NOTHING)
        return inner === undefined || args.length > 1 ? undefined : { t: "json", tree: inner }
      }
      case "JSON.parse": {
        const inner = value(0)
        if (inner?.t === "file") return this.data(inner.path, "json")
        return inner?.t === "json"
          ? tree(inner.tree)
          : inner?.t === "part" && inner.name === "body"
            ? { t: "taken", request: inner.request, from: { kind: "json", pointer: "" }, wanted: "body" }
            : undefined
      }
      case "papaparse.parse": {
        const inner = value(0)
        const rows = inner?.t === "file" ? this.data(inner.path, "csv") : undefined
        return rows === undefined ? undefined : { t: "object", fields: new Map([["data", rows]]) }
      }
      case "open": {
        const file = this.string(value(0))
        return file === undefined ? undefined : { t: "file", path: file }
      }
      case "require": {
        const from = this.string(value(0))
        return from === undefined ? undefined : { t: "name", path: moduleName(from, "") }
      }
      case "Math.random":
        return { t: "range", min: 0, max: 1, whole: false }
      case "Math.floor":
      case "Math.round":
      case "Math.ceil":
      case "parseInt":
      case "Number": {
        const inner = value(0)
        if (inner?.t === "index") return { ...inner, whole: true }
        const range = inner === undefined ? undefined : rangeOf(inner)
        if (range === undefined) {
          const number = numberOf(this.string(inner))
          return number === undefined ? undefined : tree(number)
        }
        if (range.whole || path === "Number") return inner
        // Верхняя граница случайного дробного не достигается.
        const max = path === "Math.floor" || path === "parseInt" ? Math.ceil(range.max) - 1 : Math.ceil(range.max)
        return ranged(
          Math.floor(range.min) + (path === "Math.ceil" ? 1 : 0),
          range.min === range.max ? Math.floor(range.max) : max,
          true,
        )
      }
      case "String":
      case "encodeURIComponent": {
        const inner = this.valueOf(value(0))
        if (inner === undefined) return undefined
        const known = literalText(inner)
        return text(known === undefined || path === "String" ? inner : literal(encodeURIComponent(known)))
      }
      case "Date.now":
        return number(generated({ kind: "date", format: "unix_ms" }))
      case "date.toISOString":
        return text(generated({ kind: "date", format: "datetime" }))
      case "uuidv4":
      case "crypto.randomUUID":
        return text(generated({ kind: "uuid" }))
      case "randomIntBetween": {
        const [min, max] = [this.number(value(0)), this.number(value(1))]
        return min === undefined || max === undefined ? undefined : ranged(min, max, true)
      }
      case "randomString": {
        const length = this.number(value(0))
        const alphabet = args.length > 1 ? this.string(value(1)) : "abcdefghijklmnopqrstuvwxyz"
        return length === undefined || alphabet === undefined
          ? undefined
          : text(generated({ kind: "random-string", length, alphabet }))
      }
      case "randomItem": {
        const list = value(0)
        return list?.t === "table" ? { t: "row", table: list.table, order: "random" } : undefined
      }
      default:
        if (path.startsWith("faker.")) {
          const what = path.slice("faker.".length)
          return text(generated(/(?:^|\.)uuid$/iu.test(what) ? { kind: "uuid" } : { kind: "fake", what }))
        }
        if (path.startsWith("console.")) return NOTHING
        if (path.startsWith("metric.")) {
          this.input.report.rowOnce(this.input.table.slo_custom_metric, this.at(node), "own metrics of the script")
          return NOTHING
        }
        return undefined
    }
  }

  private construct(callee: AnyNode, args: readonly AnyNode[], scope: Scope): Known | undefined {
    const target = this.evaluate(callee, scope)
    if (target?.t !== "name") return undefined
    if (target.path === "grpc.Client") return { t: "grpc", client: { schemas: [], fields: new Map() } }
    if (target.path === "Date" && args.length === 0) return { t: "name", path: "date" }
    if (/^k6\/metrics\./u.test(target.path)) return { t: "name", path: "metric" }
    if (target.path !== "SharedArray") return undefined
    const load = args[1] === undefined ? undefined : this.evaluate(args[1], scope)
    if (load?.t !== "function") return undefined
    return this.attempt(() => this.enter(load.node, [], load.scope))
  }

  // ---- Таблицы ----

  /** Файл данных: список плоских объектов — таблица, прочий JSON — просто значение. */
  private data(path: string, kind: "json" | "csv"): Known | undefined {
    const bytes = this.input.neighbours.read(path)
    if (bytes === undefined) {
      this.input.report.rowOnce(this.input.table.file_missing, { file: this.input.file.name, pointer: "" }, path)
      return undefined
    }
    const name = tableName(path)
    const content = new TextDecoder().decode(bytes)
    if (kind === "csv") {
      const parsed = parseCsv(content)
      if (Result.isFailure(parsed)) return undefined
      const [header = [], ...rows] = parsed.success
      return this.table(name, header, rows, new Set())
    }
    const parsed = importResult(() => parseJsonFile(content, path))
    if (Result.isFailure(parsed)) return undefined
    const list = parsed.success
    if (!Array.isArray(list) || list.length === 0 || !list.every(isFields)) return tree(jsonTree(list))
    const columns = Object.keys(list[0] as object).filter((key) =>
      list.every((row) => typeof fieldsOf(row)[key] !== "object" && fieldsOf(row)[key] !== undefined),
    )
    const numeric = new Set(columns.filter((key) => list.every((row) => typeof fieldsOf(row)[key] === "number")))
    return this.table(
      name,
      columns,
      list.map((row) => columns.map((key) => String(fieldsOf(row)[key]))),
      numeric,
    )
  }

  private table(
    name: string,
    header: readonly string[],
    rows: readonly (readonly string[])[],
    numeric: ReadonlySet<string>,
  ): Known | undefined {
    const known = this.tableInfos.find((info) => info.name === name)
    if (known !== undefined) return { t: "table", table: known }
    if (header.length === 0 || rows.length === 0) return undefined
    const { table, columns } = tableOf(header, rows, { numeric })
    const info: TableInfo = { name, columns }
    this.tableInfos.push(info)
    this.tables[name] = table
    return { t: "table", table: info }
  }

  // ---- Запросы ----

  private respond(
    method: string,
    url: Known | undefined,
    body: AnyNode | undefined,
    params: AnyNode | undefined,
    scope: Scope,
    node: AnyNode,
  ): Known | undefined {
    const known = (item: AnyNode | undefined) => (item === undefined ? NOTHING : this.evaluate(item, scope))
    const request = this.request(method, url, known(body), known(params), this.at(node))
    if (request === undefined) return undefined
    this.out.push(request)
    return { t: "response", request }
  }

  private batch(list: AnyNode | undefined, scope: Scope, node: AnyNode): Known | undefined {
    const items = list === undefined ? undefined : this.evaluate(list, scope)
    const entries =
      items?.t === "array"
        ? items.items.map((item, index) => [String(index), item] as const)
        : items?.t === "object"
          ? [...items.fields]
          : undefined
    if (entries === undefined || entries.length === 0) return undefined
    const requests = entries.map(([key, item]) => {
      const part = (name: string, index: number): Known =>
        item.t === "array"
          ? (item.items[index] ?? NOTHING)
          : item.t === "object"
            ? (item.fields.get(name) ?? NOTHING)
            : NOTHING
      const isUrl = item.t === "tree"
      const method = isUrl ? "GET" : this.string(part("method", 0))
      return [
        key,
        method === undefined
          ? undefined
          : this.request(
              method.toUpperCase(),
              isUrl ? item : part("url", 1),
              part("body", 2),
              part("params", 3),
              this.at(node),
            ),
      ] as const
    })
    if (requests.some(([, request]) => request === undefined)) return undefined
    this.out.push({ _tag: "Parallel", children: requests.map(([, request]) => request!), origin: this.at(node) })
    return {
      t: "object",
      fields: new Map(requests.map(([key, request]) => [key, { t: "response", request: request! }])),
    }
  }

  private request(
    method: string,
    url: Known | undefined,
    body: Known | undefined,
    params: Known | undefined,
    origin: Origin,
  ): Draft | undefined {
    const { report, table } = this.input
    const value = this.valueOf(url)
    if (value === undefined || body === undefined || params === undefined) return undefined
    const address = addressOf(value, () => undefined)
    if (address === undefined || (address.server !== "" && !/^https?:/u.test(address.server))) return undefined
    if (address.unresolved !== undefined) report.rowOnce(table.target_unknown, origin, `__ENV.${address.unresolved}`)
    const setting = (name: string): Known => (params.t === "object" ? (params.fields.get(name) ?? NOTHING) : NOTHING)
    const named = (known: Known): readonly NamedValue[] | undefined => {
      if (known.t === "nothing") return []
      if (known.t !== "object") return undefined
      const pairs = [...known.fields].map(([name, item]) => {
        const inner = item.t === "object" ? item.fields.get("value") : item
        return { name, value: this.valueOf(inner) }
      })
      return pairs.every((pair): pair is NamedValue => pair.value !== undefined) ? pairs : undefined
    }
    const headers = named(setting("headers"))
    const cookies = named(setting("cookies"))
    if (headers === undefined || cookies === undefined) return undefined
    const written = [...headers]
    const content = this.body(body, written, origin)
    if (content === undefined) return undefined
    const names = requestNames(method, address.path)
    const tags = setting("tags")
    const name = tags.t === "object" ? this.string(tags.fields.get("name")) : undefined
    const timeout = this.treeOf(setting("timeout"))
    const seconds = secondsOf(timeout instanceof Template ? literalText(timeout.parts) : timeout, "ms")
    const redirects = this.number(setting("redirects"))
    const statuses = this.treeOf(setting("responseCallback"))
    const auth = this.string(setting("auth"))
    // Имя и пароль k6 берёт из адреса: `http://user:pass@host/`.
    const [user = "", ...password] = decodeURIComponent(address.userinfo ?? "").split(":")
    const needs = [
      ...(setting("jar").t === "nothing" ? [] : [{ capability: "cookie_jar", detail: {}, element: "jar of its own" }]),
      ...(auth === "ntlm" ? [{ capability: "auth_other", detail: {}, element: `auth ${auth}` }] : []),
    ]
    return {
      _tag: "Request",
      name: name ?? names.name,
      stepId: name === undefined ? names.stepId : cleanName(name, names.stepId),
      method,
      server: address.server,
      path: address.path,
      query: address.query,
      headers: written,
      cookies,
      ...content,
      // Ошибка у k6 — всё, кроме 200–399.
      success: "200..399",
      expect: Array.isArray(statuses) ? statuses.filter((status): status is number => typeof status === "number") : [],
      checks: [],
      extracts: [],
      taken: new Map(),
      ...(seconds === undefined || seconds === 0 ? {} : { timeoutMs: Math.round(seconds * 1000) }),
      ...(this.followsRedirects && redirects !== 0 ? { followsRedirects: true } : {}),
      ...(needs.length === 0 ? {} : { needs }),
      ...(auth === "digest" && address.userinfo !== undefined
        ? { auth: { type: "digest", username: literal(user), secret: literal(password.join(":")) } }
        : {}),
      origin,
    }
  }

  /** Объект уходит формой, `JSON.stringify` — JSON, строка — как есть. */
  private body(
    known: Known,
    headers: NamedValue[],
    origin: Origin,
  ): Readonly<{ body?: Body; disabled?: string }> | undefined {
    if (known.t === "nothing" || (known.t === "tree" && known.tree === null)) return {}
    const declared = literalText(headerOf(headers, "content-type") ?? [])
    const type = declared === undefined || declared === "" ? undefined : declared
    if (known.t === "object") {
      const entries = [...known.fields]
      if (entries.some(([, item]) => item.t === "upload")) return this.multipart(entries, origin)
      const fields = entries.map(([name, item]) => ({ name, value: this.valueOf(item) }))
      if (!fields.every((field): field is NamedValue => field.value !== undefined)) return undefined
      return { body: { kind: "form", fields } }
    }
    if (type === undefined) this.untyped(origin)
    if (known.t === "json") {
      if (type === undefined || /json/iu.test(type))
        return { body: { kind: "json", contentType: type ?? "application/json", value: known.tree } }
      const plain = this.valueOf(known)
      return plain === undefined ? undefined : { body: { kind: "text", contentType: type, value: plain } }
    }
    if (known.t === "file") {
      const bytes = this.input.neighbours.read(known.path)
      const content = bytes === undefined ? undefined : utf8Of(bytes)
      if (bytes === undefined) {
        this.input.report.row(this.input.table.file_missing, origin, known.path)
        return { disabled: "the file of its body is missing" }
      }
      if (content === undefined)
        return {
          body: {
            kind: "opaque",
            contentType: type ?? "application/octet-stream",
            bytes: bytes.length,
            file: this.files.add(known.path, type ?? "application/octet-stream", bytes),
          },
        }
      const read = bodyOf(literal(content), type ?? "text/plain")
      return read === undefined ? {} : { body: read }
    }
    const value = this.valueOf(known)
    if (value === undefined) return undefined
    const read = bodyOf(value, type ?? "text/plain")
    if (type === undefined && read !== undefined) return { body: read }
    return read === undefined ? {} : { body: read.kind === "form" && type !== FORM ? { ...read } : read }
  }

  private untyped(origin: Origin): void {
    if (this.saidUntyped) return
    this.saidUntyped = true
    this.input.report.add({
      code: "content_type_added",
      level: "changed",
      origin,
      element: "a body without Content-Type",
      reason: "k6 sends such a body without a type, and here every body has one",
      action: "check the type that was written",
    })
  }

  private multipart(
    entries: readonly (readonly [string, Known])[],
    origin: Origin,
  ): Readonly<{ body: Body; disabled?: string }> | undefined {
    let disabled: string | undefined
    const parts: FormPart[] = []
    for (const [name, item] of entries) {
      if (item.t !== "upload") {
        const value = this.valueOf(item)
        if (value === undefined) return undefined
        parts.push({ name, value })
        continue
      }
      const bytes = this.input.neighbours.read(item.path)
      if (bytes === undefined) {
        this.input.report.row(this.input.table.file_missing, origin, item.path)
        disabled = "a file of its form is missing"
        parts.push({ name, value: [] })
      } else
        parts.push({
          name,
          file: this.files.add(item.filename ?? item.path, item.type ?? typeOfFile(item.path), bytes),
        })
    }
    return { body: { kind: "multipart", parts }, ...(disabled === undefined ? {} : { disabled }) }
  }

  // ---- Проверки ----

  /** `check(res, {"имя": (r) => условие})`: запрос они не проваливают, поэтому все — мягкие. */
  private checks(subject: Known | undefined, list: AnyNode | undefined, scope: Scope): Known | undefined {
    if (subject === undefined || list?.type !== "ObjectExpression") return undefined
    for (const property of list.properties) {
      if (property.type !== "Property") return undefined
      const { value } = property
      const isArrow = value.type === "ArrowFunctionExpression"
      const body = isArrow && value.body.type !== "BlockStatement" ? value.body : onlyReturn(value)
      const inner = new Scope(scope)
      const param =
        value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression" ? value.params[0] : undefined
      if (param?.type === "Identifier") inner.declare(param.name, subject)
      const element = this.textOf(property)
      this.checkName = property.key.type === "Literal" ? String(property.key.value) : undefined
      if (body === undefined || !this.condition(body, inner, element, this.at(property))) {
        if (subject.t !== "response") return undefined
        this.addCheck(
          subject.request,
          { kind: "other", capability: "check_condition", detail: { text: element } },
          element,
          this.at(property),
        )
      }
    }
    this.checkName = undefined
    return tree(true)
  }

  private addCheck(request: Draft, check: Check, element: string, origin: Origin): true {
    const name = this.checkName
    request.checks.push({ check, soft: !this.strict, origin, element, ...(name === undefined ? {} : { name }) })
    return true
  }

  private condition(node: AnyNode, scope: Scope, element: string, origin: Origin): boolean {
    if (node.type === "ParenthesizedExpression") return this.condition(node.expression, scope, element, origin)
    if (node.type === "LogicalExpression") {
      if (node.operator === "&&")
        return [node.left, node.right].every((side) => this.condition(side, scope, element, origin))
      const statuses = this.anyStatus(node, scope)
      if (statuses === undefined) return false
      statuses.request.expect = statuses.values
      return true
    }
    if (node.type === "UnaryExpression" && node.operator === "!") {
      const inner = this.evaluate(node.argument, scope)
      return (
        inner?.t === "contains" &&
        this.addCheck(
          inner.request,
          { kind: "other", capability: "check_negate", detail: { contains: inner.text } },
          element,
          origin,
        )
      )
    }
    if (node.type !== "BinaryExpression" || node.left.type === "PrivateIdentifier") {
      const known = this.evaluate(node, scope)
      // `r && …`: ответ есть всегда, иначе проверять нечего.
      if (known?.t === "response") return true
      if (known?.t === "contains" && known.text !== "")
        return this.addCheck(known.request, { kind: "text", contains: known.text }, element, origin)
      return false
    }
    const left = this.evaluate(node.left, scope)
    const right = this.evaluate(node.right, scope)
    if (left === undefined || right === undefined) return false
    const { operator } = node
    const isEqual = /^={2,3}$/u.test(operator)
    if (left.t === "taken" && left.from.kind === "status" && left.request.grpc !== undefined) {
      const code =
        right.t === "name"
          ? /^grpc\.Status(\w+)$/u
              .exec(right.path)?.[1]
              ?.replace(/(?<=[a-z])(?=[A-Z])/gu, "_")
              .toUpperCase()
          : GRPC_CODES[this.number(right) ?? -1]
      if (!isEqual || code === undefined || !GRPC_CODES.includes(code.replace("CANCELED", "CANCELLED"))) return false
      const ok = code.replace("CANCELED", "CANCELLED")
      left.request.grpc = { schema: left.request.grpc.schema, ...(ok === "OK" ? {} : { ok: [ok] }) }
      return true
    }
    if (left.t === "taken" && left.from.kind === "status") {
      const status = this.number(right)
      if (status === undefined) return false
      if (/^!={1,2}$/u.test(operator))
        return this.addCheck(
          left.request,
          { kind: "other", capability: "check_negate", detail: { statuses: [status] } },
          element,
          origin,
        )
      if (isEqual) left.request.expect = [status]
      // `>= 200 && < 300` — «успех»: статусы остаются неназванными.
      return isEqual || (/^[<>]=?$/u.test(operator) && status >= 199 && status <= 400)
    }
    if (left.t === "part") {
      const limit = this.number(right)
      if (limit === undefined || (left.name !== "duration" && left.name !== "size")) return false
      if (left.name === "duration" && operator.startsWith("<"))
        return this.addCheck(
          left.request,
          { kind: "other", capability: "check_response_time", detail: { maxMs: limit } },
          element,
          origin,
        )
      return (
        left.name === "size" &&
        this.addCheck(
          left.request,
          { kind: "other", capability: "check_size", detail: { operator, size: limit } },
          element,
          origin,
        )
      )
    }
    if (left.t !== "taken") return false
    const { from, request } = left
    const isNothing = right.t === "nothing" || (right.t === "tree" && right.tree === null) || this.string(right) === ""
    if (from.kind === "json" && from.pointer !== "" && /^!={1,2}$/u.test(operator) && isNothing)
      return this.addCheck(request, { kind: "present", pointer: from.pointer }, element, origin)
    const expected = this.scalar(right)
    if (!isEqual || expected === undefined) return false
    if (from.kind === "json" && from.pointer !== "")
      return this.addCheck(request, { kind: "json", pointer: from.pointer, expected }, element, origin)
    return (
      from.kind === "header" &&
      typeof expected === "string" &&
      this.addCheck(request, { kind: "header", name: from.name, expected }, element, origin)
    )
  }

  /** `r.status === 200 || r.status === 201`. */
  private anyStatus(node: AnyNode, scope: Scope): Readonly<{ request: Draft; values: number[] }> | undefined {
    if (node.type === "LogicalExpression" && node.operator === "||") {
      const [left, right] = [this.anyStatus(node.left, scope), this.anyStatus(node.right, scope)]
      return left === undefined || right === undefined
        ? undefined
        : { request: left.request, values: [...left.values, ...right.values] }
    }
    if (node.type !== "BinaryExpression" || !/^={2,3}$/u.test(node.operator) || node.left.type === "PrivateIdentifier")
      return undefined
    const left = this.evaluate(node.left, scope)
    const status = this.number(this.evaluate(node.right, scope))
    return left?.t === "taken" && left.from.kind === "status" && status !== undefined
      ? { request: left.request, values: [status] }
      : undefined
  }

  // ---- Приведение ----

  private scalar(known: Known): string | number | boolean | null | undefined {
    if (known.t !== "tree") return undefined
    if (known.tree instanceof Template) return literalText(known.tree.parts)
    return typeof known.tree === "object" && known.tree !== null
      ? undefined
      : (known.tree as string | number | boolean | null)
  }

  private string(known: Known | undefined): string | undefined {
    const value = known === undefined ? undefined : this.scalar(known)
    return value === undefined || value === null ? undefined : String(value)
  }

  private number(known: Known | undefined): number | undefined {
    const value = known === undefined ? undefined : this.scalar(known)
    return typeof value === "number" || typeof value === "string" ? numberOf(value) : undefined
  }

  /** Дерево JSON; вставка сохраняет тип значения. */
  private treeOf(known: Known): JsonTree | undefined {
    switch (known.t) {
      case "tree":
        return known.tree
      case "array": {
        const items = known.items.map((item) => this.treeOf(item))
        return items.every((item): item is JsonTree => item !== undefined) ? items : undefined
      }
      case "object": {
        const fields = [...known.fields].flatMap(([key, item]) =>
          item.t === "nothing" ? [] : [[key, this.treeOf(item)] as const],
        )
        return fields.every((field): field is readonly [string, JsonTree] => field[1] !== undefined)
          ? Object.fromEntries(fields)
          : undefined
      }
      case "taken":
      case "item":
      case "range":
      case "env": {
        const value = this.valueOf(known)
        return value === undefined ? undefined : new Template(value, known.t !== "env")
      }
      default:
        return undefined
    }
  }

  /** Текст со вставками. */
  private valueOf(known: Known | undefined): Value | undefined {
    switch (known?.t) {
      case "tree": {
        if (known.tree instanceof Template) return known.tree.parts
        return typeof known.tree === "object" ? undefined : literal(String(known.tree))
      }
      case "json": {
        const values = JSON.stringify(known.tree, (_key, item: unknown) =>
          item instanceof Template ? (literalText(item.parts) ?? "\uE002") : item,
        )
        return values.includes("\uE002") ? undefined : literal(values)
      }
      case "taken":
        // Кода gRPC среди значений ответа нет: его место — проверка.
        if (known.request.grpc !== undefined && known.from.kind === "status") return undefined
        return variable(this.extract(known.request, known.from, known.wanted))
      case "item":
        return [{ _tag: "Variable", name: known.name, ...(known.pointer === "" ? {} : { pointer: known.pointer }) }]
      case "range":
        if (!known.whole || known.min < 0 || known.max <= known.min) return undefined
        // `const id = randomIntBetween(…)`: одно число во всех местах, где стоит имя.
        if (!this.drawn.has(known)) this.drawn.set(known, generated({ kind: "random", min: known.min, max: known.max }))
        return this.drawn.get(known)
      case "env":
        return variable(known.name)
      default:
        return undefined
    }
  }

  /** Выход запроса; одно место ответа достаётся один раз. */
  private extract(request: Draft, from: Extract, wanted: string): string {
    const key = JSON.stringify(from)
    const known = request.taken.get(key)
    if (known !== undefined) return known
    const name = this.names.claim(cleanName(wanted, "value", 40))
    request.taken.set(key, name)
    request.extracts.push({ name, from, origin: request.origin, element: `${request.name}: ${wanted}` })
    return name
  }
}

/** Условие на бросок `Math.random()`: доля проходов и где бросок лежит в каждой из веток. */
type Part = readonly [from: number, to: number]
type Chance = Readonly<{ roll: object; share: number; yes: Part; no: Part }>
type TakenValue = Known extends infer K ? (K extends { t: "taken" } ? K : never) : never
type Extract_<A, T extends string> = A extends { type: T } ? A : never

const truthy = (value: JsonTree): boolean =>
  value instanceof Template ? literalText(value.parts) !== "" : Boolean(value)
const ranged = (min: number, max: number, whole: boolean, roll?: object): Known =>
  min === max ? tree(min) : { t: "range", min, max, whole, ...(roll === undefined ? {} : { roll }) }

/** Имена, которые проход цикла берёт у прошлого: тело читается один раз, и во всех проходах стояло бы первое значение. */
function carriedNames(body: AnyNode, isOuter: (name: string) => boolean): boolean {
  const own = new Set<string>()
  const assigned = new Set<string>()
  walkScript(body, (node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier") own.add(node.id.name)
    const target =
      node.type === "AssignmentExpression" ? node.left : node.type === "UpdateExpression" ? node.argument : undefined
    if (target?.type === "Identifier") assigned.add(target.name)
  })
  const early = new Set<string>()
  const read = new Set<string>()
  const stepped = new Set<string>()
  /** `self` — имя, которому присваивают это выражение: `n = n + 1` само по себе запросов не меняет. */
  const visit = (node: AnyNode, done: Set<string>, self?: string): void => {
    if (node.type === "Identifier") {
      if (node.name === self) stepped.add(node.name)
      else {
        read.add(node.name)
        if (!done.has(node.name)) early.add(node.name)
      }
      return
    }
    if (node.type === "UpdateExpression" && node.argument.type === "Identifier") {
      stepped.add(node.argument.name)
      return
    }
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
      const { name } = node.left
      visit(node.right, done, name)
      if (node.operator === "=") done.add(name)
      else stepped.add(name)
      return
    }
    // Присвоенное в ветке после неё может и не быть присвоено.
    const inner = node.type === "IfStatement" ? new Set(done) : done
    for (const [key, value] of Object.entries(node)) {
      if ((key === "property" || key === "key") && (node as { computed?: boolean }).computed !== true) continue
      for (const child of Array.isArray(value) ? value : [value])
        if (typeof child === "object" && child !== null && typeof (child as AnyNode).type === "string")
          visit(child as AnyNode, inner, self)
    }
  }
  visit(body, new Set())
  return [...assigned].some(
    (name) => !own.has(name) && isOuter(name) && (early.has(name) || (stepped.has(name) && read.has(name))),
  )
}
function rangeOf(known: Known): Readonly<{ min: number; max: number; whole: boolean }> | undefined {
  if (known.t === "range") return known
  if (known.t === "tree" && typeof known.tree === "number")
    return { min: known.tree, max: known.tree, whole: Number.isInteger(known.tree) }
  const number =
    known.t === "tree" && known.tree instanceof Template ? numberOf(literalText(known.tree.parts)) : undefined
  return number === undefined ? undefined : { min: number, max: number, whole: Number.isInteger(number) }
}

function hasReturn(root: AnyNode): boolean {
  const queue: AnyNode[] = [root]
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    if (node.type === "ReturnStatement" || node.type === "BreakStatement" || node.type === "ContinueStatement")
      return true
    if (/Function/u.test(node.type)) continue
    for (const value of Object.values(node))
      for (const child of Array.isArray(value) ? value : [value])
        if (typeof child === "object" && child !== null && typeof (child as AnyNode).type === "string")
          queue.push(child as AnyNode)
  }
  return false
}

/** Тело проверки из одного `return`. */
function onlyReturn(node: AnyNode): AnyNode | undefined {
  if (
    (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression") ||
    node.body.type !== "BlockStatement"
  )
    return undefined
  const [only, ...rest] = node.body.body
  return only?.type === "ReturnStatement" && rest.length === 0 && only.argument ? only.argument : undefined
}

/** Каноническое имя того, что импортировано: псевдонимы и способ импорта не важны. */
function moduleName(from: string, imported: string): string {
  const name = imported === "" || imported === "default" ? "" : imported
  if (from === "k6") return name === "" ? "k6" : `k6.${name}`
  if (from === "k6/http") return name === "" ? "http" : `http.${name}`
  if (from === "k6/execution") return name === "" ? "exec" : `exec.${name}`
  if (from === "k6/data") return name === "" ? "k6/data" : name
  if (from === "k6/metrics") return `k6/metrics.${name}`
  if (from === "k6/browser" || from === "k6/experimental/browser") return "browser"
  if (from === "k6/net/grpc") return "grpc"
  if (/faker/u.test(from)) return name === "" || name === "faker" ? "faker" : `faker.${name}`
  if (from.startsWith("k6/")) return `${from}.${name}`
  if (/papaparse/u.test(from)) return name === "" ? "papaparse" : `papaparse.${name}`
  // Своё имя у чужого модуля: узнаются только помощники k6-utils.
  if (/jslib\.k6\.io\/k6-utils\//u.test(from)) return name === "" ? "k6-utils" : name
  return `module ${from}.${name}`
}
