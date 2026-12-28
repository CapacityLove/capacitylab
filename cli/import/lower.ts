/**
 * Понижение `Plan` до того, что понимает LOAD/: дерево сценария становится списком шагов Arazzo, ссылки — выходами и
 * входами, а чего нет — записями отчёта по таблице возможностей. Каждая запись стоит здесь один раз.
 */
import { Result } from "effect"
import {
  SECRET_LOOKING_HEADER,
  businessOperationBounds,
  literalIssue,
  parseStepValue,
} from "../../shared/program/business-expressions.js"
import { BODYLESS_METHODS, COMMON_METHODS } from "../../shared/program/operation.js"
import { requestFormBounds } from "../../shared/program/request-forms.js"
import { operationValueMaxLength } from "../contracts/workload-operation.js"
import { MAX_BLOCK_DEPTH, MAX_BRANCHES } from "../../shared/program/workflow-model.js"
import { quoted, type Capability, type CapabilityId, type CapabilityTable, type Detail } from "./capabilities.js"
import { fakeType } from "./fake-names.js"
import { hostOf } from "./filter.js"
import { fieldsOf, importLimits, refuse, type Fields } from "./limits.js"
import {
  allScenarios,
  literalText,
  mapTree,
  requestsOf,
  type Body,
  type Generator,
  type JsonTree,
  type Node,
  type Operand,
  type Origin,
  type Part,
  type Place,
  type Plan,
  type Request,
  type Scenario,
  type Socket,
  type SourceCheck,
  type SourceExtract,
  type Test,
  type Value,
} from "./model.js"
import { cleanName, Names, sourceName, Titles } from "./names.js"
import { isIdSegment } from "./path-template.js"
import type { Reporter } from "./report.js"
import { SECRET_FIELD, type Secrets } from "./secrets.js"

const LOAD = "x-capacitylab-load"
const CLIENT = "x-capacitylab-client"
/** Методы, у которых в OpenAPI есть своё поле, кроме общих. */
const POINTER_METHODS = new Set(["OPTIONS", "TRACE", "QUERY"])
const METHOD = /^[A-Z][A-Z0-9-]{0,31}$/u
const SOURCES_MAX = 8
const WORKFLOWS_MAX = businessOperationBounds.businessOperations
const BODY_MAX_BYTES = 64 * 1024
/** Статусы, когда исходник не назвал ничего: набор берут оба движка, диапазон `2xx` — только новый. */
const DEFAULT_STATUSES = [200, 201, 202, 204] as const
const PAUSE_MAX_MS = 600_000
const GROUPS_MAX = 64
const GROUP_NAME_MAX = 64
/** Предел проходов цикла по условию, у которого в исходнике предела нет. */
const WHILE_PASSES_MAX = 1000
const LOOP_PASSES_MAX = 10_000
const CHECK_NAME_MAX = 80
/** Срок итерации структурного workflow: умолчание формата и предел. */
const ITERATION_SECONDS = 300
const ITERATION_SECONDS_MAX = 3600
const WEIGHT_MAX = 1000
const TIMEOUT_MAX_MS = 3_600_000
const QUERYSTRING_MAX_BYTES = 4096
const SOCKET_MESSAGES_MAX = 64
const TEXT_CHECK_MAX = 4096
/** Литерал, который план прочёл бы как ссылку (`PAYLOAD_EXPRESSION` разбора Arazzo). */
const REFERENCE_LIKE =
  /^\$\$|\{\$\$|(?:^|\{)\$(?:(?:fn|user|inputs|steps|workflows|outputs|response|request|room|run|workflow|step)\.|(?:url|method|statusCode)(?:$|\}))/u
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/u
/** Сегмент, который можно написать прямо в пути; остальные идут параметром. */
const PLAIN_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@-]*$/u
const XPATH_ATTRIBUTE =
  /^\/\/[A-Za-z][A-Za-z0-9_-]{0,63}(?:\[@[A-Za-z][A-Za-z0-9_-]{0,63}=(?:'[^']{0,256}'|"[^"]{0,256}")\]){1,4}\/@[A-Za-z][A-Za-z0-9_-]{0,63}$/u

type Json = Record<string, unknown>
/** Почему шаг выключен: слова для файла и список зависимых в записи отчёта. */
type Problem = Readonly<{ reason: string; dependents: string[] }>
/** Откуда взято значение: место в исходнике и имя для отчёта. */
type Asker = Pick<Request, "name" | "origin">
type Known =
  | Readonly<{ kind: "output"; step: string; name: string; use: (optional?: true) => void }>
  | Readonly<{ kind: "literal"; value: Value }>
  /** Готовое выражение: элемент списка, номер прохода. */
  | Readonly<{ kind: "expression"; text: string; use?: () => void }>
  | (Problem & Readonly<{ kind: "broken" }>)

export type LoweredWorkflow = Readonly<{
  workflow: Json
  id: string
  weight: number
  inputs: Json
  checks: Json
  /** Срок итерации, если умолчания структурному workflow мало. */
  maxSeconds?: number
  /** Причина, если выключен весь workflow. */
  disabled?: string
  /** Имя сценария исходника: у случайного выбора в корне workflow несколько. */
  source?: string
}>
export const originKey = ({ file, pointer }: Origin): string => `${file}#${pointer}`

export type Lowered = Readonly<{
  sources: readonly Readonly<{ name: string; server: string }>[]
  workflows: readonly LoweredWorkflow[]
  setup?: string
  teardown?: string
  secrets: readonly string[]
  /** Место запроса в исходнике → имя его шага. */
  steps: ReadonlyMap<string, string>
  /** Сколько запросов стало включёнными шагами. */
  moved: number
  hasDisabled: boolean
}>

/** Имена, занятые папкой, в которую импорт добавляется (`--merge`). */
export type Reserved = Readonly<{
  steps: readonly string[]
  titles: readonly string[]
  sources: readonly Readonly<{ name: string; server: string }>[]
}>
/** Выход шага, который достаёт значение; без `expression` потерю называет `row`. */
export function outputExpression(
  { from, match, fallback, transform }: Omit<SourceExtract, "name" | "origin" | "element">,
  table: CapabilityTable,
): Readonly<{ expression: unknown; row?: Capability }> {
  let expression: unknown
  let row: Capability | undefined
  if (from.kind === "json") expression = from.pointer === "" ? "$response.body" : `$response.body#${from.pointer}`
  else if (from.kind === "header") expression = `$response.header.${from.name}`
  else if (from.kind === "status") expression = "$statusCode"
  else if (from.kind === "xpath" && XPATH_ATTRIBUTE.test(from.selector))
    expression = { context: "$response.body", selector: from.selector, type: "xpath" }
  else {
    row = from.kind === "xpath" ? table.extract_xpath : table[from.capability as CapabilityId]
    expression = row.write?.(from.kind === "xpath" ? { selector: from.selector } : from.detail)
  }
  if (expression !== undefined && (match !== undefined || fallback !== undefined || transform !== undefined))
    expression = {
      ...(typeof expression === "string" ? { context: expression } : (expression as Json)),
      ...(match === undefined ? {} : { match }),
      ...(fallback === undefined || match === "all" ? {} : { default: fallback }),
      ...(transform === undefined ? {} : { transform }),
    }
  return { expression, ...(row === undefined ? {} : { row }) }
}

const NOTHING_RESERVED: Reserved = { steps: [], titles: [], sources: [] }

export function lowerPlan(
  plan: Plan,
  table: CapabilityTable,
  report: Reporter,
  secrets: Secrets,
  reserved: Reserved = NOTHING_RESERVED,
): Lowered {
  return new Lowering(plan, table, report, secrets, reserved).run()
}

type Variant = { shape: string; id: string; title: string; usedIn: Set<string> }
type StepDraft = {
  step: Json
  outputs: Map<string, { expression: unknown; used: boolean; optional: boolean }>
  checks: unknown[]
}

class Lowering {
  private readonly stepNames = new Names()
  private readonly stepTitles = new Titles()
  private readonly workflowNames = new Names()
  private readonly workflowTitles = new Titles()
  private readonly variants = new Map<string, Variant[]>()
  readonly sources: { name: string; server: string }[] = []
  private readonly usedSecrets = new Set<string>()
  /** Выходы подготовки: их читает вход `{kind: setup}`. */
  private readonly setupOutputs = new Map<string, Known>()
  /** Кто достаёт имя: сценарий, в котором его нет, назовёт потерю. */
  private readonly extractedBy = new Map<string, Set<string>>()
  private readonly brokenVariables = new Map<string, Problem>()
  private readonly flows: Flow[] = []
  /** Замеров групп в прогоне не больше предела. */
  private groups = 0
  readonly stepOf = new Map<string, string>()
  moved = 0
  hasDisabled = false

  constructor(
    readonly plan: Plan,
    readonly table: CapabilityTable,
    readonly report: Reporter,
    readonly secrets: Secrets,
    reserved: Reserved,
  ) {
    for (const name of reserved.steps) this.stepNames.claim(name)
    for (const title of reserved.titles) this.stepTitles.claim(title)
    this.nameSources(reserved)
  }

  run(): Lowered {
    const { plan } = this
    for (const scenario of allScenarios(plan))
      for (const request of requestsOf(scenario.nodes))
        for (const { name } of request.extracts)
          this.extractedBy.set(name, (this.extractedBy.get(name) ?? new Set()).add(scenario.name))
    const setup = plan.setup === undefined ? undefined : this.scenario(plan.setup, "setup")
    const scenarios = plan.scenarios.flatMap((scenario) => this.branches(scenario))
    if (scenarios.length > WORKFLOWS_MAX)
      refuse(
        "too_many_workflows",
        `${scenarios.length} scenarios, at most ${WORKFLOWS_MAX}: choose fewer (--folder, --tag, --path, --include)`,
      )
    const weights = wholeWeights(scenarios.map(({ weight }) => weight))
    const load = scenarios.map((scenario, index) => ({ ...this.scenario(scenario, "load"), weight: weights[index]! }))
    const teardown = plan.teardown === undefined ? undefined : this.scenario(plan.teardown, "teardown")
    for (const flow of this.flows) flow.writeOutputs()
    const workflows = [...(setup === undefined ? [] : [setup]), ...load, ...(teardown === undefined ? [] : [teardown])]
    return {
      sources: this.sources,
      workflows,
      // Выключенная подготовка подготовкой быть не может: она остаётся в смеси выключенной.
      ...(setup === undefined || setup.disabled !== undefined ? {} : { setup: setup.id }),
      ...(teardown === undefined || teardown.disabled !== undefined ? {} : { teardown: teardown.id }),
      secrets: [...this.usedSecrets].sort(),
      steps: this.stepOf,
      moved: this.moved,
      hasDisabled: this.hasDisabled,
    }
  }

  // ---- Источники ----

  private nameSources(reserved: Reserved): void {
    const counts = new Map<string, number>()
    for (const scenario of allScenarios(this.plan))
      for (const { server } of requestsOf(scenario.nodes)) counts.set(server, (counts.get(server) ?? 0) + 1)
    const names = new Names(40)
    for (const source of reserved.sources) names.claim(source.name)
    const known = new Map(reserved.sources.map(({ name, server }) => [server, name]))
    // Имя — по алфавиту адресов, а не по порядку в файле: перемешанная запись даёт те же имена.
    for (const server of [...counts.keys()].sort())
      if (!known.has(server)) known.set(server, names.claim(server === "" ? "target" : sourceName(hostOf(server))))
    // Первый источник получает безымянный --target: им становится самый частый.
    const ordered = [...counts].sort(([a, left], [b, right]) => right - left || (a < b ? -1 : 1))
    this.sources.push(...ordered.map(([server]) => ({ name: known.get(server)!, server })))
    const total = new Set([...reserved.sources.map(({ name }) => name), ...this.sources.map(({ name }) => name)])
    if (total.size > SOURCES_MAX)
      refuse(
        "too_many_hosts",
        `${total.size} servers, at most ${SOURCES_MAX}: choose with --host (${ordered.map(([server, count]) => `${hostOf(server)} ${count}`).join(", ")})`,
      )
  }

  // ---- Сценарии ----

  /** Случайный выбор в корне сценария — это отдельные workflow с весами. */
  private branches(scenario: Scenario): readonly Scenario[] {
    const root = scenario.nodes.filter((node) => node._tag !== "Pause")
    const [only] = root
    if (root.length !== 1 || only?._tag !== "Choose" || only.rotate === true) return [scenario]
    // Ветка без запросов («иначе ничего») своим workflow быть не может.
    if (only.branches.some(({ weight, children }) => weight > 0 && requestsOf(children).length === 0)) return [scenario]
    const total = only.branches.reduce((sum, branch) => sum + branch.weight, 0)
    const at = scenario.nodes.indexOf(only)
    const [before, after] = [scenario.nodes.slice(0, at), scenario.nodes.slice(at + 1)]
    return only.branches
      .filter((branch) => branch.weight > 0)
      .map((branch) => ({
        ...scenario,
        name: `${scenario.name} ${branch.name}`,
        weight: (scenario.weight * branch.weight) / total,
        // Паузы вокруг выбора были у каждого прохода: они остаются у каждой ветви.
        nodes: [...before, ...branch.children, ...after],
        source: scenario.source ?? scenario.name,
      }))
  }

  private scenario(scenario: Scenario, role: "setup" | "load" | "teardown"): LoweredWorkflow {
    const id = this.workflowNames.claim(cleanName(scenario.name, role === "load" ? "scenario" : role))
    const flow = new Flow(this, id, scenario, role)
    this.flows.push(flow)
    flow.nodes(scenario.nodes, [])
    const lowered = flow.finish(
      this.workflowTitles.claim(scenario.name),
      role === "setup" ? this.setupOutputs : undefined,
    )
    return { ...lowered, weight: 1, source: scenario.source ?? scenario.name }
  }

  // ---- Общее для шагов ----

  sourceOf(server: string): string {
    return this.sources.find((source) => source.server === server)!.name
  }

  /** Имя шага: та же форма запроса — то же имя в разных workflow, другая — `_2`, `_3`. */
  operation(base: string, shape: string, title: string, workflow: string): Readonly<{ id: string; title: string }> {
    const known = this.variants.get(base) ?? []
    this.variants.set(base, known)
    const same = known.find((variant) => variant.shape === shape && !variant.usedIn.has(workflow))
    if (same !== undefined) {
      same.usedIn.add(workflow)
      return same
    }
    const variant = {
      shape,
      id: this.stepNames.claim(base),
      title: this.stepTitles.claim(title),
      usedIn: new Set([workflow]),
    }
    known.push(variant)
    return variant
  }

  takeGroup(): boolean {
    return ++this.groups <= GROUPS_MAX
  }

  useSecret(name: string): void {
    this.usedSecrets.add(name)
  }

  setupValue(name: string): Known | undefined {
    return this.setupOutputs.get(name)
  }

  /** Имя достаёт запрос другого сценария. */
  extractedElsewhere(name: string, scenario: string): boolean {
    const owners = this.extractedBy.get(name)
    return owners !== undefined && !(owners.size === 1 && owners.has(scenario))
  }

  /** Переменная без значения или непереносимая: одна запись на имя, дальше только зависимые шаги. */
  brokenVariable(name: string, make: () => Problem): Problem {
    const known = this.brokenVariables.get(name)
    if (known !== undefined) return known
    const problem = make()
    this.brokenVariables.set(name, problem)
    return problem
  }
}

/** Дробные веса — целыми 1–1000 в той же пропорции. */
export function wholeWeights(weights: readonly number[]): readonly number[] {
  for (const scale of [1, 10, 100, 1000]) {
    const scaled = weights.map((weight) => weight * scale)
    if (scaled.every((weight) => Math.abs(weight - Math.round(weight)) < 1e-6 && weight <= WEIGHT_MAX))
      return scaled.map((weight) => Math.max(1, Math.round(weight)))
  }
  const top = Math.max(...weights)
  return weights.map((weight) => Math.max(1, Math.round((weight / top) * WEIGHT_MAX)))
}

/** Один workflow: идёт по дереву и пишет шаги по порядку. */
class Flow {
  private steps: Json[] = []
  private readonly drafts: StepDraft[] = []
  private readonly inputs = new Map<string, Json>()
  private readonly inputNames = new Names()
  private readonly rows = new Map<string, string>()
  private readonly scope = new Map<string, Known>()
  private readonly made = new Map<Generator, Part>()
  private readonly checks: Json = {}
  /** Подготовка пользователя и то, что она ему оставляет. */
  private userSteps: Json[] = []
  private readonly userNames = new Names()
  private readonly userValues: Json = {}
  private pause: Wait = NO_WAIT
  private depth = 0
  private blocks = 0
  /** Последний написанный запрос: о нём спрашивает `last_sample_ok`. */
  private last: string | undefined
  /** Сколько длятся паузы самого долгого прохода. */
  private longestMs = 0
  private enabled = 0
  private tooLong: string[] | undefined
  /** Почему выключены шаги, которые сейчас пишутся: ветка условия, выключенный блок. */
  private off: Problem | undefined

  constructor(
    private readonly all: Lowering,
    private readonly id: string,
    private readonly source: Scenario,
    private readonly role: "setup" | "load" | "teardown",
  ) {
    if (source.disabled !== undefined) this.off = { reason: source.disabled, dependents: [] }
  }

  private get table() {
    return this.all.table
  }
  private get report() {
    return this.all.report
  }

  // ---- Дерево ----

  nodes(nodes: readonly Node[], prefix: readonly string[]): void {
    for (const node of nodes) this.node(node, prefix)
  }

  private node(node: Node, prefix: readonly string[]): void {
    switch (node._tag) {
      case "Request":
        return this.request(node, prefix)
      case "Pause":
        if (node.from !== undefined) return this.valuePause(node.from, node.origin)
        this.pause = added(this.pause, node)
        this.longestMs += node.maxMs
        return
      case "Group": {
        if (node.once === true) return this.once(node, prefix)
        const row: Capability = this.table.group
        // Имя группы — путь через «/», выражений в нём нет.
        const name = [...node.name.replace(/[/${}]+/gu, " ").trim()].slice(0, GROUP_NAME_MAX).join("").trim()
        const isRoom = name !== "" && this.depth < MAX_BLOCK_DEPTH && requestsOf(node.children).length > 0
        if (row.write !== undefined && isRoom && this.all.takeGroup()) {
          this.block(node.name, node.children, prefix, () => row.write!({ name }))
          return
        }
        if (isRoom) this.report.rowOnce(row, node.origin, "groups", `${this.id}: ${node.name}`)
        return this.nodes(node.children, [...prefix, cleanName(node.name, "group", 24)])
      }
      case "Loop":
        return this.loop(node, prefix)
      case "If":
        return this.condition(node, prefix)
      case "Choose":
        return this.choose(node, prefix)
      case "Parallel": {
        const row: Capability = this.table.parallel
        if (row.write === undefined || this.depth >= MAX_BLOCK_DEPTH) {
          this.report.rowOnce(row, node.origin, "parallel requests", this.id)
          return this.nodes(node.children, prefix)
        }
        this.block("together", node.children, prefix, (_id, inner) => {
          for (const step of inner.slice(1)) step["dependsOn"] = []
          return row.write!({})
        })
        return
      }
      case "Unsupported": {
        const row: Capability = this.table[node.capability as CapabilityId] ?? this.table.unsupported_element
        const dependents = this.report.row(row, node.origin, node.element)
        for (const name of node.provides)
          this.scope.set(name, {
            kind: "broken",
            reason: `reads ${name}, which comes from a part that is not carried over`,
            dependents,
          })
        return
      }
    }
  }

  /**
   * Шаги «один раз на пользователя» — его подготовка. Вырезать их из середины нельзя: порядок запросов стал бы другим,
   * поэтому подготовкой становятся только первые шаги сценария.
   */
  private once(node: Extract<Node, { _tag: "Group" }>, prefix: readonly string[]): void {
    const row: Capability = this.table.once_only
    const isFirst = this.steps.length === 0 && this.depth === 0 && this.userSteps.length === 0 && this.enabled === 0
    if (row.write === undefined || !isFirst || !this.isClosed || this.off !== undefined) {
      this.report.row(row, node.origin, node.name)
      return this.nodes(node.children, prefix)
    }
    const [scope, made, longest] = [new Map(this.scope), new Set(this.made.keys()), this.longestMs]
    this.nodes(node.children, prefix)
    this.flushPause()
    // Выключенная целиком подготовка — просто выключенные шаги.
    if (this.enabled === 0) return
    this.userSteps = this.steps.splice(0)
    this.enabled = 0
    this.longestMs = longest
    // Созданное в подготовке итерации не достаётся: у неё вход свой.
    for (const generator of [...this.made.keys()]) if (!made.has(generator)) this.made.delete(generator)
    const steps = new Map(this.drafts.map(({ step }) => [step["stepId"], step]))
    for (const [name, known] of this.scope) {
      if (known.kind !== "output" || scope.get(name) === known) continue
      const kept = this.userNames.claim(cleanName(name, "value", 60))
      this.scope.set(name, {
        kind: "expression",
        text: `$user.${kept}`,
        use: () => {
          known.use()
          this.userValues[kept] = null
          const step = steps.get(known.step)!
          const settings = fieldsOf(step[LOAD])
          const set = fieldsOf(fieldsOf(settings["user"])["set"])
          step[LOAD] = {
            ...settings,
            user: { set: { ...set, [kept]: `$steps.${known.step}.outputs.${known.name}` } },
          }
        },
      })
    }
    this.report.add({
      code: "once_only",
      level: "changed",
      origin: node.origin,
      element: node.name,
      reason: `these steps run before the first iteration of a user, and a user whose steps fail three times leaves${this.source.keepsCookies === true ? "" : "; their cookies stay with the user, and the source cleared them after one iteration"}`,
      action: "check `userSetup` of the workflow: its retries, who may leave and which cookies the steps need",
    })
  }

  /**
   * Шаг с вложенными `steps`; настройки блока даёт `settings`, когда внутренние шаги уже написаны. undefined — писать
   * нечего.
   */
  private block(
    name: string,
    children: readonly Node[],
    prefix: readonly string[],
    settings: (id: string, inner: readonly Json[]) => unknown,
    enter?: (id: string) => void,
  ): string | undefined {
    this.flushPause()
    const id = this.blockId(name)
    enter?.(id)
    const inner = this.inside(() => this.nodes(children, prefix))
    if (inner.length === 0) return undefined
    this.push(id, settings(id, inner) as Json, inner)
    return id
  }

  private blockId(name: string): string {
    return this.all.operation(cleanName(name, "block"), `block ${this.id} ${this.blocks++}`, name, this.id).id
  }

  /** Шаги, которые пишет `run`; пауза в конце остаётся внутри. */
  private inside(run: () => void): Json[] {
    const outer = this.steps
    const inner: Json[] = []
    this.steps = inner
    this.depth++
    run()
    this.flushPause()
    this.depth--
    this.steps = outer
    return inner
  }

  private push(stepId: string, settings: Json, steps?: readonly Json[]): void {
    // Блок из одних выключенных шагов формат не берёт: выключен он сам, причина — первого шага.
    const reasons = (steps ?? []).map((step) => (step[LOAD] as Json | undefined)?.["disabled"])
    const off = reasons.length > 0 && reasons.every((reason) => reason !== undefined) ? { disabled: reasons[0] } : {}
    this.steps.push({ stepId, [LOAD]: { ...settings, ...off, ...(steps === undefined ? {} : { steps }) } })
  }

  /** Накопленная пауза — после прошлого запроса этого списка, иначе своим шагом. */
  private flushPause(): void {
    const wait = this.takePause(this.source.origin)
    if (wait === undefined) return
    const last = this.steps.at(-1)
    const client = last?.[CLIENT] as { pause?: Json } | undefined
    const isOff = (last?.[LOAD] as Json | undefined)?.["disabled"] !== undefined
    if (last?.["operationPath"] !== undefined && !isOff && client?.pause?.["after"] === undefined)
      last[CLIENT] = { ...client, pause: { ...client?.pause, after: wait } }
    else this.push(this.blockId("pause"), { pause: wait })
  }

  private valuePause({ value, unit }: Readonly<{ value: Value; unit: string }>, origin: Origin): void {
    const reference = this.read(value, origin)
    if (reference === undefined || !/^\$(?:steps|inputs)\./u.test(reference)) {
      this.report.row(this.table.pause_distribution, origin, "a pause from a value")
      return
    }
    this.flushPause()
    this.push(this.blockId("pause"), { pause: { value: reference, unit, max: durationText(PAUSE_MAX_MS) } })
  }

  private loop(node: Extract<Node, { _tag: "Loop" }>, prefix: readonly string[]): void {
    const index = node.index ?? "$loop.index"
    if (node.over !== undefined)
      return this.unrolled(node, prefix, this.table.loop_unrolled, node.over.variable, node.over.values)
    const isDeep = this.depth >= MAX_BLOCK_DEPTH
    const lost = (row: Capability, element: string) => {
      this.report.row(row, node.origin, element)
      this.scope.set(index, { kind: "literal", value: [{ _tag: "Literal", text: String(node.from ?? 0) }] })
      this.pass(node.children, prefix)
      this.scope.delete(index)
    }
    if (node.count !== undefined) {
      const { count } = node
      const row: Capability = this.table.loop
      if (count <= 0) return
      const size = requestsOf(node.children).length
      const fits = count <= importLimits.unrolledPasses && count * size <= businessOperationBounds.steps
      const passes = Array.from({ length: count === 1 || fits ? count : 1 }, (_, pass) =>
        String(pass + (node.from ?? 0)),
      )
      if (count === 1 || (fits && (row.write === undefined || isDeep || hasFresh(node.children))))
        return this.unrolled(node, prefix, this.table.loop_unrolled, index, passes, count)
      if (row.write === undefined || isDeep || count > LOOP_PASSES_MAX) return lost(row, `loop of ${count} passes`)
      return this.repeated(node, prefix, index, count, () => row.write!({ times: count }))
    }
    if (node.duringMs !== undefined) {
      const seconds = Math.round(node.duringMs / 1000)
      const row: Capability = this.table.during
      if (row.write === undefined || isDeep || seconds < 1 || seconds > ITERATION_SECONDS_MAX)
        return lost(row, `loop for ${seconds}s`)
      this.longestMs += node.duringMs
      return this.repeated(node, prefix, index, 1, () => row.write!({ seconds }))
    }
    if (node.each !== undefined) {
      const { variable, list } = node.each
      const row: Capability = this.table.loop_each
      const reference = isDeep ? undefined : this.read(list, node.origin)
      if (row.write === undefined || reference === undefined || !reference.startsWith("$steps."))
        return lost(row, `loop over ${node.while ?? variable}`)
      const as = this.inputNames.claim(cleanName(variable.replace(/^\$/u, ""), "item", 60))
      const outer = this.scope.get(variable)
      this.scope.set(variable, { kind: "expression", text: `$inputs.${as}` })
      this.repeated(node, prefix, index, 1, () => row.write!({ list: reference, as }))
      if (outer === undefined) this.scope.delete(variable)
      else this.scope.set(variable, outer)
      return
    }
    const row: Capability = this.table.loop_while
    if (node.test === undefined || row.write === undefined || isDeep)
      return lost(row, `loop while ${node.while ?? "?"}`)
    const { test, until } = node
    const before = { steps: this.steps.length, last: this.last, drafts: this.drafts.length }
    let condition: string | undefined
    this.repeated(node, prefix, index, 1, () => {
      // До первого прохода выходов тела ещё нет.
      condition = this.test(
        test,
        node.origin,
        new Set(this.drafts.slice(before.drafts).map(({ step }) => step["stepId"])),
      )
      return condition === undefined ? {} : row.write!({ condition, until, times: WHILE_PASSES_MAX })
    })
    if (condition === undefined) this.report.row(row, node.origin, `loop while ${node.while ?? "?"}`)
    else this.report.rowOnce(this.table.loop_limit, node.origin, `loop while ${node.while ?? "?"}`)
  }

  /** Цикл блоком; номер прохода — `$loop.<блок>.index`. */
  private repeated(
    node: Extract<Node, { _tag: "Loop" }>,
    prefix: readonly string[],
    index: string,
    passes: number,
    settings: () => unknown,
  ): void {
    if (hasFresh(node.children)) this.report.rowOnce(this.table.loop_same_values, node.origin, "loop")
    const outer = this.scope.get(index)
    const before = this.longestMs
    this.block(
      "loop",
      node.children,
      prefix,
      () => settings(),
      (id) => this.scope.set(index, { kind: "expression", text: numbered(`$loop.${id}.index`, node.from ?? 0) }),
    )
    this.longestMs = before + (this.longestMs - before) * passes
    if (outer === undefined) this.scope.delete(index)
    else this.scope.set(index, outer)
  }

  /** Проходы отдельными шагами: переменная — значение прохода. */
  private unrolled(
    { children, origin }: Extract<Node, { _tag: "Loop" }>,
    prefix: readonly string[],
    row: Capability,
    variable: string,
    values: readonly string[],
    count = values.length,
  ): void {
    const fits =
      values.length <= importLimits.unrolledPasses &&
      values.length * requestsOf(children).length <= businessOperationBounds.steps
    const outer = this.scope.get(variable)
    for (const value of fits ? values : values.slice(0, 1)) {
      this.scope.set(variable, { kind: "literal", value: [{ _tag: "Literal", text: value }] })
      this.pass(children, prefix)
    }
    if (outer === undefined) this.scope.delete(variable)
    else this.scope.set(variable, outer)
    if (count > 1) this.report.row(fits ? row : this.table.loop, origin, `loop of ${count} passes`)
  }

  /** Проход развёрнутого цикла: созданные в нём значения следующему проходу не достаются. */
  private pass(children: readonly Node[], prefix: readonly string[]): void {
    const before = new Set(this.made.keys())
    this.nodes(children, prefix)
    for (const generator of [...this.made.keys()]) if (!before.has(generator)) this.made.delete(generator)
  }

  private condition(node: Extract<Node, { _tag: "If" }>, prefix: readonly string[]): void {
    if (node.known !== undefined) return this.nodes(node.known ? node.then : node.otherwise, prefix)
    const row: Capability = this.table.condition
    const text =
      node.test === undefined || row.write === undefined || this.depth >= MAX_BLOCK_DEPTH
        ? undefined
        : this.test(node.test, node.origin)
    if (text !== undefined) {
      const id = this.block("when", node.then, prefix, () => row.write!({ condition: text }))
      const otherwise = id === undefined ? `!(${text})` : `$steps.${id}.outcome == 'skipped'`
      this.block("otherwise", node.otherwise, prefix, () => row.write!({ condition: otherwise }))
      return
    }
    const dependents = this.report.row(row, node.origin, `if ${node.condition}`)
    this.switchedOff({ reason: `runs only under a condition: ${node.condition}`, dependents }, () =>
      this.nodes([...node.then, ...node.otherwise], prefix),
    )
  }

  /** Условие языком LOAD/; undefined — в нём есть то, что не перенесено. `late` — шаги, которых может ещё не быть. */
  private test(test: Test, origin: Origin, late: ReadonlySet<unknown> = new Set()): string | undefined {
    if ("all" in test || "any" in test) {
      const inner = ("all" in test ? test.all : test.any).map((part) => this.test(part, origin, late))
      return inner.includes(undefined)
        ? undefined
        : inner.map((part) => `(${part})`).join("all" in test ? " && " : " || ")
    }
    if ("not" in test) {
      const inner = this.test(test.not, origin, late)
      return inner === undefined ? undefined : `!(${inner})`
    }
    if ("present" in test) {
      const reference = this.read(test.present, origin, true)
      return reference === undefined ? undefined : `$fn.exists(${reference}) == true`
    }
    const [left, right] = [this.operand(test.left, origin, late), this.operand(test.right, origin, late)]
    return left === undefined || right === undefined ? undefined : `${left} ${test.op} ${right}`
  }

  private operand(operand: Operand, origin: Origin, late: ReadonlySet<unknown>): string | undefined {
    if ("literal" in operand)
      return typeof operand.literal === "string"
        ? `'${operand.literal.replaceAll("'", "''")}'`
        : String(operand.literal)
    if ("lastOk" in operand) {
      if (this.last === undefined) return undefined
      return late.has(this.last) ? `$fn.default($steps.${this.last}.ok, true)` : `$steps.${this.last}.ok`
    }
    const text = this.read("value" in operand ? operand.value : operand.remainder, origin)
    if (text === undefined) return undefined
    if ("remainder" in operand) return text.startsWith("$") ? `$fn.calc(${text} % ${operand.by})` : undefined
    const step = /^\$steps\.([^.]+)\./u.exec(text)?.[1]
    return late.has(step) ? `$fn.default(${text}, '')` : text
  }

  /** Одна ссылка или литерал в кавычках: место в условии или в паузе. `optional` — значения может не быть. */
  private read(value: Value, origin: Origin, optional?: true): string | undefined {
    const problems: Problem[] = []
    const parts = this.resolved(value, { origin, name: "a condition" }, problems, 0)
    if (problems.length > 0) return undefined
    const text = literalText(parts)
    if (text !== undefined) return `'${text.replaceAll("'", "''")}'`
    const [only] = parts
    return parts.length === 1 && only?._tag !== "Secret" ? this.reference(only!, optional) : undefined
  }

  private choose(node: Extract<Node, { _tag: "Choose" }>, prefix: readonly string[]): void {
    const row: Capability = this.table.random_branch
    if (row.write !== undefined && node.branches.length <= MAX_BRANCHES && this.depth < MAX_BLOCK_DEPTH) {
      this.flushPause()
      const id = this.blockId("choose")
      const names = new Names(64)
      const before = this.longestMs
      let longest = 0
      // Вес — целое число: у долей процента все веса растут вместе.
      const scale = node.branches.every(({ weight }) => Number.isInteger(weight)) ? 1 : 100
      const branches = node.branches.map(({ name, weight, children }) => {
        this.longestMs = before
        const steps = this.inside(() => this.nodes(children, prefix))
        longest = Math.max(longest, this.longestMs)
        return {
          name: names.claim(cleanName(name, "branch")),
          weight: Math.round(weight * scale),
          ...(steps.length === 0 ? {} : { steps }),
        }
      })
      this.longestMs = longest
      if (branches.some(({ steps }) => steps !== undefined))
        this.push(id, row.write({ rotate: node.rotate, branches }) as Json)
      return
    }
    const top = Math.max(...node.branches.map(({ weight }) => weight))
    const chosen = node.branches.findIndex(({ weight }) => weight === top)
    const dependents = this.report.row(
      row,
      node.origin,
      node.branches.map(({ name, weight }) => `${name} ${weight}`).join(", "),
    )
    node.branches.forEach((branch, index) => {
      const inside = [...prefix, cleanName(branch.name, "branch", 24)]
      if (index === chosen) return this.nodes(branch.children, inside)
      this.switchedOff({ reason: `another branch of a random choice (weight ${branch.weight})`, dependents }, () =>
        this.nodes(branch.children, inside),
      )
    })
  }

  private switchedOff(problem: Problem, run: () => void): void {
    const outer = this.off
    this.off = outer ?? problem
    run()
    this.off = outer
  }

  // ---- Запрос ----

  private request(request: Request, prefix: readonly string[]): void {
    const problems: Problem[] = this.off === undefined ? [] : [this.off]
    if (request.disabled !== undefined) problems.push({ reason: request.disabled, dependents: [] })
    const lost = (capability: Capability, element: string, reason = capability.reason) => {
      problems.push({ reason, dependents: this.report.row(capability, request.origin, element) })
    }
    const step: Json = {}
    const extra: Json = {}
    const settings: Json = {}
    const mergeStep = (fields: unknown) => {
      for (const [key, value] of Object.entries((fields ?? {}) as Fields))
        if (key === LOAD) Object.assign(settings, value)
        else extra[key] = value
    }
    for (const { capability, detail, element } of request.needs ?? []) {
      const row: Capability = this.table[capability as CapabilityId]
      const written = row.write?.(detail)
      if (written === undefined) this.report.rowOnce(row, request.origin, element, this.label(request))
      else mergeStep(written)
    }
    const render = (value: Value, place: Place, raw = false) => this.value(value, place, request, problems, raw)
    if (request.auth !== undefined) {
      const { type, username, secret, password, settings: rest } = request.auth
      const row: Capability = {
        digest: this.table.auth_digest,
        jwt: this.table.auth_jwt,
        oauth2: this.table.auth_oauth2,
      }[type]
      const written = row.write?.({
        ...(secret.length === 0 ? {} : { secret: this.signer(secret, request, problems) }),
        ...(password === undefined ? {} : { password: this.signer(password, request, problems) }),
        ...(username === undefined ? {} : { username: render(username, { in: "json", name: "username" }) }),
        ...(rest === undefined
          ? {}
          : { settings: mapTree(rest, (leaf, place) => render(leaf.parts, place, leaf.raw) as JsonTree) }),
      })
      if (written === undefined) lost(row, `${type} authorization`)
      else mergeStep(written)
    }
    if (request.followsRedirects === true) {
      const row: Capability = this.table.redirects
      if (row.write === undefined) this.report.rowOnce(row, request.origin, "redirects", this.id)
      else mergeStep(row.write({}))
    }
    const method = request.method.toUpperCase()
    const own: Capability = this.table.method
    const isKnown = COMMON_METHODS.includes(method)
    const isSent = isKnown || (METHOD.test(method) && method !== "CONNECT" && own.write !== undefined)
    if (!isSent) lost(own, `method ${method}`, `the method ${method} is not supported`)
    // Метод, поля которого в описании API нет, пишется настройкой, а адрес кончается путём.
    const isNamed = isSent && !isKnown && !POINTER_METHODS.has(method)
    if (isNamed) mergeStep(own.write!({ method }))

    const parameters: Json[] = []
    const path = this.path(request, render, parameters, problems)
    this.query(request, render, parameters)
    const names = new Set<string>()
    for (const { name, value } of request.headers) {
      if (names.has(name.toLowerCase()) || (value.length === 0 && SECRET_LOOKING_HEADER.test(name))) continue
      names.add(name.toLowerCase())
      parameters.push({ name, in: "header", value: render(value, { in: "header", name }) })
    }
    const cookies = new Set<string>()
    for (const { name, value } of request.cookies) {
      if (cookies.has(name)) continue
      cookies.add(name)
      const text = literalText(value)
      if (text !== undefined && !COOKIE_VALUE.test(text))
        problems.push({
          reason: `the cookie ${name} has characters a cookie cannot carry`,
          dependents: this.report.add({
            code: "cookie_value",
            level: "lost",
            origin: request.origin,
            element: `cookie ${name}`,
            reason: "a cookie value cannot hold spaces, quotes, commas or semicolons",
            action: "write the value as the browser encodes it",
          }),
        })
      parameters.push({ name, in: "cookie", value: render(value, { in: "cookie", name }) })
    }
    const body = request.body === undefined ? undefined : this.body(request.body, method, request, render, problems)

    const session = request.socket === undefined ? undefined : this.session(request.socket, request, render)
    const { statuses, expected, criteria, checks } =
      session === undefined
        ? this.criteria(request, method)
        : { statuses: "$statusCode == 101", expected: undefined, criteria: [], checks: [] }
    if (request.grpc !== undefined) {
      const { schema, ok } = request.grpc
      const row: Capability = this.table.grpc
      const deadline = request.timeoutMs === undefined ? undefined : durationText(Math.max(1, request.timeoutMs))
      const written = row.write?.({ schema, ok, deadline })
      if (written === undefined) lost(row, request.name)
      else mergeStep(written)
    } else if (expected !== undefined) mergeStep(expected)
    const source = this.all.sourceOf(request.server)
    const base = cleanName(
      [...prefix.slice(-2), request.stepId ?? cleanName(request.name, method.toLowerCase())].join("_"),
      method.toLowerCase(),
    )
    const shape = JSON.stringify([
      source,
      method,
      path,
      statuses ?? expected,
      criteria,
      checks,
      shapeOf(body),
      session,
      request.timeoutMs,
      ...(request.auth === undefined ? [] : [request.auth.type]),
      ...(request.grpc === undefined ? [] : [request.grpc]),
    ])
    const operation = this.all.operation(base, shape, request.name, this.id)
    const label = `${this.id}/${operation.id}`

    step["stepId"] = operation.id
    this.all.stepOf.set(originKey(request.origin), operation.id)
    if (operation.title !== operation.id) step["description"] = operation.title
    step["operationPath"] =
      `{$sourceDescriptions.${source}.url}#/paths/${path.replaceAll("~", "~0").replaceAll("/", "~1")}${isNamed ? "" : `/${isSent ? method.toLowerCase() : "get"}`}`
    // Выключенный шаг исчезнет, а пауза перед ним — нет: она достаётся следующему.
    const isSkipped = problems.length > 0 || this.enabled >= businessOperationBounds.steps
    const waits = isSkipped ? undefined : this.takePause(request.origin)
    if (waits !== undefined) step[CLIENT] = { pause: { before: waits } }
    if (request.timeoutMs !== undefined && request.grpc === undefined)
      step["timeout"] = Math.min(TIMEOUT_MAX_MS, Math.max(1, Math.round(request.timeoutMs)))
    if (parameters.length > 0) step["parameters"] = parameters
    if (body !== undefined) step["requestBody"] = body
    if (session !== undefined) step["x-capacitylab-websocket"] = session
    const conditions = [...(statuses === undefined || request.grpc !== undefined ? [] : [statuses]), ...criteria]
    if (conditions.length > 0) step["successCriteria"] = conditions.map((condition) => ({ condition }))
    Object.assign(step, extra)

    if (problems.length === 0 && this.enabled >= businessOperationBounds.steps) {
      this.tooLong ??= this.report.add({
        code: "workflow_too_long",
        level: "lost",
        origin: request.origin,
        element: this.source.name,
        reason: `an iteration sends at most ${businessOperationBounds.steps} requests`,
        action: "the steps above the limit are switched off: split the path or drop what the test does not need",
        ask: true,
      })
      problems.push({
        reason: `above the limit of ${businessOperationBounds.steps} requests in one workflow`,
        dependents: this.tooLong,
      })
    }
    const [first] = problems
    if (first !== undefined) {
      settings["disabled"] = first.reason.slice(0, 200)
      for (const { dependents } of problems) if (!dependents.includes(label)) dependents.push(label)
      this.all.hasDisabled = true
    } else {
      this.enabled++
      this.all.moved++
      if (checks.length > 0) this.checks[operation.id] = checks
      this.last = operation.id
    }
    if (Object.keys(settings).length > 0) step[LOAD] = settings
    const draft: StepDraft = { step, outputs: new Map(), checks }
    this.drafts.push(draft)
    this.extracts(request, operation.id, draft, first)
    this.steps.push(step)
  }

  private label(request: Asker): string {
    return `${this.id}: ${request.name}`
  }

  private takePause(origin: Origin): unknown {
    const { minMs, maxMs, normal } = this.pause
    this.pause = NO_WAIT
    if (Math.round(maxMs) <= 0) return undefined
    if (maxMs > PAUSE_MAX_MS)
      this.report.add({
        code: "pause_shortened",
        level: "changed",
        origin,
        element: `pause of ${Math.round(maxMs / 1000)}s`,
        reason: "a pause is at most 10 minutes",
        action: "nothing, if users do not wait longer",
      })
    const [from, to] = [minMs, maxMs].map((ms) => Math.max(0, Math.min(PAUSE_MAX_MS, Math.round(ms)))) as [
      number,
      number,
    ]
    if (normal !== undefined && normal.stddevMs >= 1 && normal.meanMs <= to)
      return {
        normal: { mean: durationText(Math.round(normal.meanMs)), stddev: durationText(Math.round(normal.stddevMs)) },
        ...(from > 0 ? { min: durationText(from) } : {}),
        max: durationText(to),
      }
    return from === to ? durationText(from) : `${durationText(from)}-${durationText(to)}`
  }

  private path(
    request: Request,
    render: (value: Value, place: Place) => unknown,
    parameters: Json[],
    problems: Problem[],
  ): string {
    const names = new Names(64)
    const segments = segmentsOf(request.path)
    const bad = (reason: string) =>
      problems.push({
        reason,
        dependents: this.report.add({
          code: "path",
          level: "lost",
          origin: request.origin,
          element: "path",
          reason,
          action: "write the path by hand and enable the step",
        }),
      })
    if (segments.slice(1, -1).some((segment) => segment.length === 0)) bad("the path has an empty segment (//)")
    const written = segments.map((segment, index) => {
      if (index === 0 && segment.length === 0) return ""
      const text = literalText(segment)
      if (text !== undefined && PLAIN_SEGMENT.test(text) && !isIdSegment(text)) return text
      const decoded = text === undefined ? undefined : decodeSegment(text)
      if (decoded !== undefined && (/[/\\?#\r\n]/u.test(decoded) || decoded === "." || decoded === ".."))
        bad("a path segment holds an encoded slash or a character a segment cannot carry")
      const variable = segment.find((part) => part._tag !== "Literal")
      const wanted =
        variable === undefined
          ? isIdSegment(text ?? "")
            ? "id"
            : "segment"
          : variable._tag === "Column"
            ? variable.column
            : variable._tag === "Variable" || variable._tag === "Secret"
              ? variable.name
              : "id"
      const name = names.claim(cleanName(wanted, "id", 40))
      parameters.push({
        name,
        in: "path",
        value:
          decoded === undefined
            ? render(segment, { in: "path", name })
            : render([{ _tag: "Literal", text: decoded }], { in: "path", name }),
      })
      return `{${name}}`
    })
    const path = written.join("/")
    return path.startsWith("/") ? path : `/${path}`
  }

  private query(request: Request, render: (value: Value, place: Place) => unknown, parameters: Json[]): void {
    const names = request.query.map(({ name }) => name)
    const plain = new Set(names).size === names.length && names.every((name) => name !== "" && name.length <= 80)
    if (plain) {
      for (const { name, value } of request.query)
        parameters.push({ name, in: "query", value: render(value, { in: "query", name }) })
      return
    }
    // Повторяющиеся имена: строка запроса целиком, буквальные куски — уже закодированные.
    const parts: Part[] = []
    for (const [index, { name, value }] of request.query.entries()) {
      parts.push({ _tag: "Literal", text: `${index === 0 ? "" : "&"}${encodeURIComponent(name)}=` })
      for (const part of value)
        parts.push(part._tag === "Literal" ? { ...part, text: encodeURIComponent(part.text) } : part)
    }
    const text = render(parts, { in: "query", name: "querystring" })
    if (typeof text === "string" && Buffer.byteLength(text) <= QUERYSTRING_MAX_BYTES)
      parameters.push({ name: "query", in: "querystring", value: text })
    else
      this.report.add({
        code: "query_too_long",
        level: "lost",
        origin: request.origin,
        element: "query string",
        reason: `a query string with repeated names is at most ${QUERYSTRING_MAX_BYTES} bytes`,
        action: "shorten the list in the step",
      })
  }

  private body(
    body: Body,
    method: string,
    request: Request,
    render: (value: Value, place: Place, raw?: boolean) => unknown,
    problems: Problem[],
  ): Json | undefined {
    const large = (element: string, reason: string) => {
      const row: Capability = this.table.body_binary
      problems.push({ reason, dependents: this.report.row(row, request.origin, element) })
      return undefined
    }
    if (BODYLESS_METHODS.includes(method)) {
      problems.push({
        reason: `${method} with a body is not supported`,
        dependents: this.report.add({
          code: "body_not_allowed",
          level: "lost",
          origin: request.origin,
          element: `${method} body`,
          reason: `${method} cannot carry a body here`,
          action: "send the filter in the query or use POST",
        }),
      })
      return undefined
    }
    switch (body.kind) {
      case "opaque":
        if (body.capability !== undefined) {
          const row: Capability = this.table[body.capability as CapabilityId]
          problems.push({ reason: row.reason, dependents: this.report.row(row, request.origin, "request body") })
          return undefined
        }
        // Под текстовым типом формат ждёт текст, а не файл.
        if (body.file !== undefined && !/json|urlencoded|^text\/|^multipart\//iu.test(body.contentType)) {
          const written = (this.table.body_binary as Capability).write?.({ file: body.file })
          if (written !== undefined) return { contentType: body.contentType.split(";")[0]!.trim(), ...written }
        }
        return large(`body of ${body.bytes} bytes, ${body.contentType}`, "its binary or large body is not carried over")
      case "json": {
        const payload = mapTree(body.value, (leaf, place) => render(leaf.parts, place, leaf.raw) as JsonTree)
        if (Buffer.byteLength(JSON.stringify(payload)) > BODY_MAX_BYTES)
          return large("JSON body above 64 KiB", "its body is above 64 KiB")
        return { contentType: body.contentType, payload }
      }
      case "form": {
        if (body.fields.length > requestFormBounds.parts)
          return large(`form of ${body.fields.length} fields`, `a form has at most ${requestFormBounds.parts} fields`)
        if (body.fields.length === 0) return undefined
        return {
          contentType: "application/x-www-form-urlencoded",
          payload: body.fields.map(({ name, value }) => ({ name, value: render(value, { in: "form", name }) })),
        }
      }
      case "multipart": {
        if (body.parts.length > requestFormBounds.parts)
          return large(`form of ${body.parts.length} parts`, `a form has at most ${requestFormBounds.parts} parts`)
        if (body.parts.length === 0) return undefined
        const files: Capability = this.table.multipart_files
        if (files.write === undefined && body.parts.some(({ file }) => file !== undefined))
          problems.push({
            reason: files.reason,
            dependents: this.report.row(files, request.origin, "form with a file"),
          })
        return {
          contentType: "multipart/form-data",
          payload: body.parts.map(({ name, value, file }) =>
            file === undefined ? { name, value: render(value ?? [], { in: "part", name }) } : { name, file },
          ),
        }
      }
      case "text": {
        if (body.value.length === 0) return undefined
        const payload = render(body.value, { in: "text", name: "" }) as string
        if (Buffer.byteLength(payload) > BODY_MAX_BYTES)
          return large("text body above 64 KiB", "its body is above 64 KiB")
        return { contentType: body.contentType, payload }
      }
    }
  }

  /** Сессия WebSocket (load-format 3.13). */
  private session(
    { subprotocol, messages }: Socket,
    request: Request,
    render: (value: Value, place: Place, raw?: boolean) => unknown,
  ): Json {
    if (messages.length > SOCKET_MESSAGES_MAX)
      this.report.add({
        code: "websocket_shortened",
        level: "changed",
        origin: request.origin,
        element: `${messages.length} messages`,
        reason: `a session has at most ${SOCKET_MESSAGES_MAX} messages`,
        action: "check that the first ones are enough",
      })
    if (messages.some((message) => message.kind === "send" && message.reply === undefined))
      this.report.rowOnce(this.table.websocket_reply, request.origin, "WebSocket messages", this.label(request))
    return {
      ...(subprotocol === undefined ? {} : { subprotocol }),
      messages: messages.slice(0, SOCKET_MESSAGES_MAX).map((message): Json => {
        if (message.kind === "hold") return { hold: durationText(message.ms) }
        if (message.kind === "expect") return { expect: message.match }
        return {
          send: mapTree(message.data, (leaf, place) => render(leaf.parts, place, leaf.raw) as JsonTree),
          ...(message.reply === undefined ? {} : { reply: message.reply }),
          ...(message.timeoutMs === undefined ? {} : { timeout: durationText(message.timeoutMs) }),
        }
      }),
    }
  }

  // ---- Проверки и выходы ----

  private criteria(request: Request, method: string) {
    const criteria: string[] = []
    const checks: Json[] = []
    const names = new Set<string>()
    const also = (request.alsoExpect ?? []).map(String)
    const excluded: string[] = []
    let ranges: readonly string[] | undefined = request.success === undefined ? undefined : [request.success]
    const add = (source: SourceCheck, own: readonly Json[]) => {
      for (const check of own) {
        // Имя проверки — постоянная строка, своя у каждой проверки шага.
        const text = [...(source.name ?? "").replace(/[${}]+/gu, " ").trim()].slice(0, CHECK_NAME_MAX - 3).join("")
        const name = [text, ...Array.from({ length: 50 }, (_, at) => `${text} ${at + 2}`)].find(
          (candidate) => !names.has(candidate),
        )
        const isNamed = text !== "" && name !== undefined
        if (isNamed) names.add(name)
        checks.push({ ...(isNamed ? { name } : {}), ...check, ...(source.soft ? { severity: "warn" } : {}) })
      }
    }
    for (const source of request.checks) {
      const { check, soft, origin, element } = source
      switch (check.kind) {
        case "json":
          if (method !== "HEAD")
            add(source, [{ kind: "json_pointer_equals", pointer: check.pointer, expected: check.expected }])
          break
        case "present":
          if (!soft) criteria.push(`$response.body#${check.pointer} != null`)
          else if (method !== "HEAD") add(source, [{ kind: "text_matches", ...present(check.pointer) }])
          break
        case "text":
          if (method !== "HEAD" && check.contains !== "" && check.contains.length <= TEXT_CHECK_MAX)
            add(source, [{ kind: "text_contains", expected: check.contains }])
          break
        case "header":
          if (!soft) criteria.push(`$response.header.${check.name} == '${check.expected.replaceAll("'", "''")}'`)
          else
            add(source, [
              {
                kind: "text_matches",
                on: `$response.header.${check.name}`,
                pattern: check.expected === "" ? "^$" : quoted(check.expected),
                flags: "i",
                mode: "full",
              },
            ])
          break
        case "other": {
          const row: Capability = this.table[check.capability as CapabilityId]
          const written = row.write?.(check.detail) as WrittenCheck | undefined
          if (written === undefined) {
            this.report.row(row, origin, element, [this.label(request)])
            break
          }
          excluded.push(...(written.excluded ?? []))
          if (written.statuses !== undefined) ranges = written.statuses
          if (written.criterion !== undefined) criteria.push(written.criterion)
          if (method !== "HEAD" || written.check?.["kind"] === "duration")
            add(source, [...(written.check === undefined ? [] : [written.check]), ...(written.checks ?? [])])
        }
      }
    }
    const own = { criteria: [...new Set(criteria)], checks }
    const wanted = request.expect ?? []
    if (wanted.length === 0 && ranges === undefined)
      this.report.rowOnce(this.table.status_assumed, request.origin, "expected status", this.label(request))
    if (excluded.length === 0 && (wanted.length > 0 || ranges === undefined)) {
      const statuses = [...new Set([...(wanted.length > 0 ? wanted : DEFAULT_STATUSES).map(String), ...also])]
      return {
        statuses: statuses.map((status) => `$statusCode == ${status}`).join(" || "),
        expected: undefined,
        ...own,
      }
    }
    const named = wanted.length > 0 ? wanted.map(String) : (ranges ?? ["2xx"])
    const expectedStatuses = [...new Set([...named, ...also]), ...new Set(excluded)].map((status) =>
      /^\d+$/u.test(status) ? Number(status) : status,
    )
    return { statuses: undefined, expected: { [LOAD]: { expectedStatuses } }, ...own }
  }

  private extracts(request: Request, stepId: string, draft: StepDraft, off: Problem | undefined): void {
    const names = new Names(64)
    for (const { name, from, match, fallback, transform, origin, element } of request.extracts) {
      if (off !== undefined) {
        // Причина та же: записи о потере уже есть, к ней добавятся и эти шаги.
        this.scope.set(name, {
          kind: "broken",
          reason: `reads ${name} of ${stepId}, which is switched off`,
          dependents: off.dependents,
        })
        continue
      }
      const { expression, row } = outputExpression({ from, match, fallback, transform }, this.table)
      if (expression === undefined || draft.outputs.size >= businessOperationBounds.outputsPerStep) {
        const dependents =
          expression === undefined
            ? this.report.row(row!, origin, element)
            : this.report.add({
                code: "too_many_outputs",
                level: "lost",
                origin,
                element,
                reason: `a step keeps at most ${businessOperationBounds.outputsPerStep} values`,
                action: "keep the ones later steps use",
              })
        this.scope.set(name, {
          kind: "broken",
          reason: `reads ${name}, which is not taken from the answer`,
          dependents,
        })
        continue
      }
      const output = names.claim(cleanName(name, "value", 60))
      const entry = { expression, used: false, optional: false }
      draft.outputs.set(output, entry)
      this.scope.set(name, {
        kind: "output",
        step: stepId,
        name: output,
        use: (optional) => {
          entry.used = true
          if (optional === true) entry.optional = true
        },
      })
    }
  }

  // ---- Значения ----

  /** Значение как его пишет LOAD/: литерал, ссылка целиком или строка со вставками `{…}`. */
  private value(value: Value, place: Place, request: Request, problems: Problem[], raw: boolean): unknown {
    const parts = this.resolved(value, request, problems, 0)
    const text = literalText(parts)
    if (text !== undefined) {
      if (raw) {
        const scalar = scalarOf(text)
        if (scalar !== undefined) return scalar
      }
      const strict = place.in === "path" || place.in === "cookie" || place.in === "form" || place.in === "part"
      const dollar = strict || text.length > operationValueMaxLength ? literalIssue(text) !== undefined : false
      if (dollar || REFERENCE_LIKE.test(text)) return this.dollar([text], escapedText(text), place, request, problems)
      return text
    }
    if (place.in === "header" || place.in === "cookie")
      if (
        SECRET_LOOKING_HEADER.test(place.name) &&
        !parts.some(
          (part) =>
            part._tag === "Secret" ||
            part._tag === "Variable" ||
            (part._tag === "Unknown" && part.source.startsWith("$user.")),
        )
      )
        problems.push({
          reason: `${place.name} takes a secret or an earlier answer, not generated data`,
          dependents: this.report.row(this.table.secret_table, request.origin, `${place.in} ${place.name}`),
        })
    const secret = parts.find((part) => part._tag === "Secret")
    if (secret !== undefined && !secretFits(parts, place))
      problems.push({
        reason: `the secret ${secret.name} stands in ${WHERE[place.in]}`,
        dependents: this.report.add({
          code: "secret_position",
          level: "lost",
          origin: request.origin,
          element: `${secret.name} in ${WHERE[place.in]}`,
          reason: "a secret is sent only as a whole header, cookie, form field or JSON string",
          action: "send it in a header if the API accepts that, then enable the step",
          ask: true,
        }),
      })
    const [only] = parts
    if (parts.length === 1) {
      const reference = this.reference(only!)
      // Число из ответа или таблицы JSON в строковом листе осталось бы числом: вставка в строку делает его текстом.
      const quoted = place.in === "json" && !raw && (only!._tag === "Variable" || this.isNumeric(only!))
      return quoted ? `{${reference}}` : reference
    }
    const texts = parts.flatMap((part) => (part._tag === "Literal" ? [part.text] : []))
    const written = (literal: (text: string, index: number) => string) =>
      parts
        .map((part, index) => (part._tag === "Literal" ? literal(part.text, index) : `{${this.reference(part)}}`))
        .join("")
    if (
      texts.some((text) => /\{\$|\$\{/u.test(text)) ||
      (parts[0]!._tag === "Literal" && REFERENCE_LIKE.test(texts[0]!))
    )
      return this.dollar(
        texts,
        written((text, index) => (index === 0 ? escapedText(text) : escapedInside(text))),
        place,
        request,
        problems,
      )
    return written((text) => text)
  }

  /** Пароль и ключ подписи: `auth` берёт секрет по имени, а не входом. */
  private signer(value: Value, request: Request, problems: Problem[]): unknown {
    const [only, ...rest] = this.resolved(value, request, problems, 0)
    if (only?._tag !== "Secret" || rest.length > 0)
      return this.value(value, { in: "header", name: "password" }, request, problems, false)
    this.all.useSecret(only.name)
    return { secret: only.name }
  }

  /** Текст со знаком `$`, который прочёлся бы как ссылка: `escaped` годится, если читается обратно тем же текстом. */
  private dollar(texts: readonly string[], text: string, place: Place, request: Request, problems: Problem[]): string {
    const row: Capability = this.table.literal_dollar
    const read = Result.getOrUndefined(parseStepValue(text))
    const literals =
      read?.kind === "literal"
        ? [read.value]
        : read?.kind === "interpolated"
          ? read.parts.flatMap((part) => (part.kind === "literal" ? [part.text] : []))
          : []
    const isSame = literals.length === texts.length && literals.every((literal, index) => literal === texts[index])
    const written = row.write?.({ ...(isSame ? { escaped: text } : {}), in: place.in })
    if (typeof written === "string") return written
    const element = `${place.in} ${place.pointer ?? place.name}`.trim()
    problems.push({
      reason: "a text with $ would be read as a reference",
      dependents: this.report.row(row, request.origin, element),
    })
    return "TODO"
  }

  private isNumeric(part: Part): boolean {
    return part._tag === "Column" && this.all.plan.tables[part.table]?.numeric?.has(part.column) === true
  }

  /** Части без имён исходника: `Variable` остаётся только у выходов шагов. */
  private resolved(value: Value, request: Asker, problems: Problem[], depth: number): Value {
    if (depth > importLimits.variableDepth)
      refuse("variable_cycle", `${request.origin.file}: a variable refers to itself through other variables`)
    const out: Part[] = []
    const broken = (problem: Problem) => {
      if (!problems.includes(problem)) problems.push(problem)
      out.push({ _tag: "Literal", text: "TODO" })
    }
    for (const part of value) {
      if (part._tag === "Unknown") {
        broken({
          reason: "it uses an expression that is not understood",
          dependents: this.report.row(this.table.unknown_expression, request.origin, part.source),
        })
        continue
      }
      if (part._tag === "Generated") {
        const expression = this.generated(part.generator, request, broken)
        if (expression !== undefined) out.push(expression)
        continue
      }
      if (part._tag !== "Variable") {
        out.push(part)
        continue
      }
      const { name, pointer } = this.placed(part)
      const known = this.scope.get(name) ?? (this.role === "setup" ? undefined : this.all.setupValue(name))
      if (known?.kind === "output") {
        out.push({ _tag: "Variable", name, ...(pointer === undefined ? {} : { pointer }) })
        continue
      }
      if (known?.kind === "expression") {
        known.use?.()
        out.push({ _tag: "Unknown", source: `${known.text}${pointer === undefined ? "" : `#${pointer}`}` })
        continue
      }
      if (known?.kind === "literal") {
        out.push(...known.value)
        continue
      }
      if (known?.kind === "broken") {
        broken(known)
        continue
      }
      const variable = this.all.plan.variables[name]
      if (variable?.value !== undefined) {
        const row: Capability = this.table.vars
        const plainText = literalText(variable.value)
        if (plainText !== undefined && row.write !== undefined) {
          out.push({ _tag: "Unknown", source: String(row.write({ name })) })
          continue
        }
        if (plainText !== undefined) this.report.rowOnce(row, variable.origin, `variable ${name}`)
        out.push(...this.resolved(variable.value, request, problems, depth + 1))
        continue
      }
      if (variable?.broken !== undefined) {
        const row: Capability = this.table[variable.broken as CapabilityId]
        broken(
          this.all.brokenVariable(name, () => ({
            reason: `needs ${name}: ${row.reason}`,
            dependents: this.report.row(row, variable.origin, name),
          })),
        )
        continue
      }
      const elsewhere = this.all.extractedElsewhere(name, this.source.name)
      if (!elsewhere && SECRET_FIELD.test(name)) {
        out.push({ _tag: "Secret", name: this.all.secrets.declare(name, variable?.origin ?? request.origin) })
        continue
      }
      const row: Capability = elsewhere ? this.table.variable_scope : this.table.var_unset
      if (!elsewhere && row.write !== undefined) {
        out.push({ _tag: "Unknown", source: String(row.write({ name })) })
        continue
      }
      broken(
        this.all.brokenVariable(name, () => ({
          reason: elsewhere ? `reads ${name}, which another scenario receives` : `the variable ${name} has no value`,
          dependents: this.report.row(row, variable?.origin ?? request.origin, `variable ${name}`),
        })),
      )
    }
    return out.reduce<Part[]>((parts, part) => {
      const last = parts.at(-1)
      if (part._tag === "Literal" && last?._tag === "Literal")
        parts[parts.length - 1] = { _tag: "Literal", text: last.text + part.text }
      else if (part._tag !== "Literal" || part.text !== "") parts.push(part)
      return parts
    }, [])
  }

  /** `item.id`, если известно само `item`: место внутри значения. */
  private placed(part: Extract<Part, { _tag: "Variable" }>): Extract<Part, { _tag: "Variable" }> {
    if (this.scope.has(part.name)) return part
    const keys = part.name.split(".")
    // Точка бывает и в самом имени: берётся самое длинное известное.
    for (let length = keys.length - 1; length > 0; length--) {
      const base = keys.slice(0, length).join(".")
      if (this.scope.has(base))
        return {
          _tag: "Variable",
          name: base,
          pointer: keys
            .slice(length)
            .map((key) => `/${key}`)
            .join(""),
        }
    }
    return part
  }

  /** Генератор как вход итерации; `Unknown` здесь — готовое выражение будущего синтаксиса. */
  private generated(generator: Generator, request: Asker, broken: (problem: Problem) => void): Part | undefined {
    // Одно значение исходника (`const id = uuidv4()`) в нескольких шагах — один вход, а не новый на каждое чтение.
    const known = this.made.get(generator)
    if (known !== undefined) return known
    const part = this.newGenerated(generator, request, broken)
    if (part !== undefined) this.made.set(generator, part)
    return part
  }

  private newGenerated(generator: Generator, request: Asker, broken: (problem: Problem) => void): Part | undefined {
    const input = (name: string, spec: Json): Part => {
      const key = this.inputNames.claim(name)
      this.inputs.set(key, spec)
      return { _tag: "Generated", generator: { kind: "fake", what: key } }
    }
    /** Строка таблицы даёт готовое выражение или вход. */
    const carried = (row: Capability, name: string, detail: Detail): Part | undefined => {
      const written = row.write?.(detail)
      if (typeof written === "string") return { _tag: "Unknown", source: written }
      return written === undefined ? undefined : input(name, written as Json)
    }
    const replaced = (row: Capability, detail: Detail, element: string, other: () => Part): Part => {
      const written = carried(row, element.replaceAll(" ", "_"), detail)
      if (written !== undefined) return written
      this.report.rowOnce(row, request.origin, element, this.label(request))
      return other()
    }
    switch (generator.kind) {
      case "uuid":
        return input("uuid", { kind: "uuid" })
      case "iteration":
        return input("iteration", { kind: "iteration" })
      case "random": {
        const { min, max, pad } = generator
        return input("random", { kind: "random", min, max, ...(pad === undefined ? {} : { pad }) })
      }
      case "date": {
        const { format, days = 0 } = generator
        return input("now", { kind: "date", from: days, to: days, format })
      }
      case "random-string":
        return replaced(this.table.random_string, { ...generator }, "random string", () =>
          input("uuid", { kind: "uuid" }),
        )
      case "counter":
        return replaced(this.table.counter, { ...generator, closed: this.isClosed }, "counter", () =>
          input("iteration", { kind: "iteration" }),
        )
      case "user":
        // Номер пользователя здесь с нуля, у исходников — с единицы.
        if (this.isClosed && (this.table.user_number as Capability).write !== undefined) {
          const { generator } = input("user", { kind: "user" }) as Extract<Part, { _tag: "Generated" }>
          return { _tag: "Unknown", source: `$fn.calc($inputs.${(generator as { what: string }).what} + 1)` }
        }
        this.report.rowOnce(this.table.user_number, request.origin, "user number", this.label(request))
        return input("iteration", { kind: "iteration" })
      case "fake": {
        const row: Capability = this.table.fake
        const written = carried(row, fakeType(generator.what) ?? "fake", { ...generator })
        if (written !== undefined) return written
        broken(
          this.all.brokenVariable(`fake ${generator.what}`, () => ({
            reason: `needs made-up data: ${generator.what}`,
            dependents: this.report.row(row, request.origin, generator.what),
          })),
        )
        return undefined
      }
    }
  }

  private get isClosed(): boolean {
    return this.all.plan.load?.model["kind"] === "closed" && this.role === "load"
  }

  /** Кому какая строка таблицы достаётся. */
  private dealing(table: string): Json {
    const { order } = this.all.plan.tables[table]!
    if (order !== "user") return { order }
    if (this.isClosed) return { order: "sequential", scope: "user" }
    this.report.rowOnce(this.table.rows_per_user, this.source.origin, table)
    return { order: "sequential" }
  }

  /** Выражение одной части; имена входов и таблиц заводятся здесь. */
  private reference(part: Part, optional?: true): string {
    switch (part._tag) {
      case "Variable": {
        const inside = part.pointer === undefined ? "" : `#${part.pointer}`
        const known = this.scope.get(part.name)
        if (known?.kind === "output") {
          known.use(optional)
          return `$steps.${known.step}.outputs.${known.name}${inside}`
        }
        const setup = this.all.setupValue(part.name) as Extract<Known, { kind: "output" }>
        setup.use()
        return `$inputs.${this.input(`setup ${part.name}`, part.name, { kind: "setup", from: `$steps.${setup.step}.outputs.${setup.name}` })}${inside}`
      }
      case "Column":
        return `$inputs.${this.input(`row ${part.table}`, part.table, {
          kind: "row",
          data: part.table,
          ...this.dealing(part.table),
        })}#/${part.column}`
      case "Secret":
        this.all.useSecret(part.name)
        return `$inputs.${this.input(`secret ${part.name}`, part.name, { kind: "secret", name: part.name })}`
      case "Generated":
        return `$inputs.${(part.generator as { what: string }).what}`
      case "Unknown":
        return part.source
      case "Literal":
        return part.text
    }
  }

  /** Вход, общий для всех мест workflow: строка таблицы, секрет, выход подготовки. */
  private input(key: string, wanted: string, spec: Json): string {
    const known = this.rows.get(key)
    if (known !== undefined) return known
    const name = this.inputNames.claim(cleanName(wanted, "input", 60))
    this.rows.set(key, name)
    this.inputs.set(name, spec)
    return name
  }

  // ---- Итог ----

  private userBlock(): Json | undefined {
    const once: Capability = this.table.once_only
    const cookies = this.source.keepsCookies === true
    if (this.userSteps.length > 0)
      return once.write!({ steps: this.userSteps, values: this.userValues, cookies }) as Json
    if (!cookies) return undefined
    const jar: Capability = this.table.cookie_jar
    const written = jar.write?.({ keep: true, closed: this.isClosed })
    if (written === undefined) this.report.rowOnce(jar, this.source.origin, "cookies kept between iterations")
    return written as Json | undefined
  }

  finish(title: string, setupOutputs: Map<string, Known> | undefined): Omit<LoweredWorkflow, "weight"> {
    // Пауза в конце держит частоту итераций, даже если последний шаг выключен.
    if (this.enabled === 0) this.pause = NO_WAIT
    else this.flushPause()
    if (setupOutputs !== undefined) for (const [name, known] of this.scope) setupOutputs.set(name, known)
    const disabled =
      this.source.disabled ??
      (this.enabled > 0 ? undefined : this.steps.length === 0 ? "it has no requests" : "all its steps are switched off")
    const goesOn = this.source.goesOn === true && this.enabled > 1
    const isStructured = goesOn || this.steps.some((step) => step["operationPath"] === undefined)
    const seconds = Math.min(ITERATION_SECONDS_MAX, ITERATION_SECONDS + Math.ceil(this.longestMs / 1000))
    const user = this.userBlock()
    const workflow: Json = {
      workflowId: this.id,
      summary: title,
      ...(disabled === undefined && !goesOn && user === undefined
        ? {}
        : {
            [LOAD]: {
              ...user,
              ...(goesOn ? { defaults: { onError: "continue" } } : {}),
              ...(disabled === undefined ? {} : { disabled: disabled.slice(0, 200) }),
            },
          }),
    }
    if (disabled !== undefined) this.all.hasDisabled = true
    if (this.inputs.size > 0)
      workflow["inputs"] = {
        type: "object",
        properties: Object.fromEntries(
          [...this.inputs].map(([name, spec]) => [name, { type: INPUT_TYPE[spec["kind"] as string] ?? "string" }]),
        ),
      }
    const common = this.commonHeaders()
    if (common.length > 0) workflow["parameters"] = common
    workflow["steps"] =
      this.steps.length === 0 ? [EMPTY_STEP(this.all.sources[0]?.name ?? "target", this.id)] : this.steps
    return {
      workflow,
      id: this.id,
      inputs: Object.fromEntries(this.inputs),
      checks: this.checks,
      ...(isStructured && seconds > ITERATION_SECONDS ? { maxSeconds: seconds } : {}),
      ...(disabled === undefined ? {} : { disabled }),
    }
  }

  /**
   * Выходы, которые кто-то читает; вызывается, когда записаны все workflow: лишний выход, которого в ответе нет,
   * провалил бы шаг.
   */
  writeOutputs(): void {
    for (const { step, outputs } of this.drafts) {
      const used = [...outputs].filter(([, entry]) => entry.used)
      if (used.length > 0)
        step["outputs"] = Object.fromEntries(
          used.map(([name, { expression, optional }]) => [
            name,
            !optional || (typeof expression === "object" && Object.hasOwn(expression as object, "default"))
              ? expression
              : {
                  ...(typeof expression === "string" ? { context: expression } : (expression as Json)),
                  required: false,
                },
          ]),
        )
    }
  }

  /** Заголовок, одинаковый у всех шагов длинного workflow, пишется один раз. */
  private commonHeaders(): Json[] {
    const lists = this.drafts.map(({ step }) => (step["parameters"] ?? []) as Json[])
    if (lists.length <= 2) return []
    const [first = []] = lists
    const common = first.filter(
      (parameter) =>
        parameter["in"] === "header" &&
        !String(parameter["value"]).includes("$steps.") &&
        lists.every((list) =>
          list.some(
            (other) =>
              other["in"] === "header" && other["name"] === parameter["name"] && other["value"] === parameter["value"],
          ),
        ),
    )
    if (common.length === 0) return []
    const names = new Set(common.map((parameter) => parameter["name"]))
    for (const { step } of this.drafts) {
      const left = (step["parameters"] as Json[]).filter(
        (parameter) => parameter["in"] !== "header" || !names.has(parameter["name"]),
      )
      if (left.length === 0) delete step["parameters"]
      else step["parameters"] = left
    }
    return common
  }
}

type WrittenCheck = Readonly<{
  criterion?: string
  check?: Json
  checks?: readonly Json[]
  statuses?: readonly string[]
  excluded?: readonly string[]
}>
/** Поле есть и не null: текст значения в JSON. */
const present = (pointer: string) => ({ on: `$fn.json($response.body#${pointer})`, pattern: "^(?:[^n]|n[^u])" })
const numbered = (index: string, from: number) => (from === 0 ? index : `$fn.calc(${index} + ${from})`)
/** Есть ли внутри значения, которые исходник придумывает заново при каждом чтении. */
const hasFresh = (nodes: readonly Node[]) =>
  /"_tag":"Generated","generator":\{"kind":"(?!iteration|user)/u.test(JSON.stringify(nodes))

type Wait = Readonly<{ minMs: number; maxMs: number; normal?: Readonly<{ meanMs: number; stddevMs: number }> }>
const NO_WAIT: Wait = { minMs: 0, maxMs: 0 }
/** Две паузы подряд: у нормальных складываются средние и дисперсии, равномерная — σ = ширина/√12. */
function added(one: Wait, two: Wait): Wait {
  const range = { minMs: one.minMs + two.minMs, maxMs: one.maxMs + two.maxMs }
  if (one.normal === undefined && two.normal === undefined) return range
  const shapes = [one, two].map(
    ({ minMs, maxMs, normal }) => normal ?? { meanMs: (minMs + maxMs) / 2, stddevMs: (maxMs - minMs) / Math.sqrt(12) },
  )
  return {
    ...range,
    normal: {
      meanMs: shapes.reduce((sum, { meanMs }) => sum + meanMs, 0),
      stddevMs: Math.hypot(...shapes.map(({ stddevMs }) => stddevMs)),
    },
  }
}

const INPUT_TYPE: Readonly<Record<string, string>> = {
  row: "object",
  iteration: "integer",
  random: "integer",
  counter: "integer",
}
const escapedInside = (text: string) => text.replaceAll("{$", "{$$$$")
/** Начало строки со знаком `$` и `{$` внутри, записанные так, чтобы ссылкой не стать (load-format 3.5). */
const escapedText = (text: string) => `${text.startsWith("$") ? "$" : ""}${escapedInside(text)}`
/** Причина, по которой шаг выключил секрет в пути или строке запроса. */
export const SECRET_IN_ADDRESS = /^the secret [A-Z0-9_]+ stands in /u
const WHERE: Readonly<Record<Place["in"], string>> = {
  path: "the path",
  query: "the query string",
  header: "the middle of a header",
  cookie: "the middle of a cookie",
  form: "the middle of a form field",
  part: "the middle of a form part",
  json: "the middle of a JSON string",
  text: "a text body",
}

/** Место шага у workflow без запросов: он выключен целиком, но пустым быть не может. */
const EMPTY_STEP = (source: string, id: string): Json => ({
  stepId: `${id}_empty`.slice(0, 120),
  operationPath: `{$sourceDescriptions.${source}.url}#/paths/~1/get`,
  successCriteria: [{ condition: "$statusCode == 200" }],
})

/** Секрет стоит целиком; в заголовке — ещё и после буквального начала. */
function secretFits(parts: Value, place: Place): boolean {
  if (place.in === "path" || place.in === "query" || place.in === "text") return false
  if (parts.length === 1) return true
  const [prefix, secret] = parts
  return (
    place.in === "header" &&
    parts.length === 2 &&
    prefix?._tag === "Literal" &&
    !/[{}$]/u.test(prefix.text) &&
    secret?._tag === "Secret"
  )
}

/** Путь по сегментам; части со вставками остаются в своём сегменте. */
function segmentsOf(path: Value): readonly Value[] {
  const segments: Part[][] = [[]]
  for (const part of path) {
    if (part._tag !== "Literal") {
      segments.at(-1)!.push(part)
      continue
    }
    part.text.split("/").forEach((text, index) => {
      if (index > 0) segments.push([])
      if (text !== "") segments.at(-1)!.push({ _tag: "Literal", text })
    })
  }
  return segments[0]!.length === 0 && segments.length > 1 ? segments : [[], ...segments]
}

function decodeSegment(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Литерал без кавычек в JSON: число, логическое, null. */
function scalarOf(text: string): number | boolean | null | undefined {
  if (text === "true" || text === "false") return text === "true"
  if (text === "null") return null
  return text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : undefined
}

export const durationText = (ms: number): string => (ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`)

/** Структура тела без значений: у одной операции она одна. */
function shapeOf(body: Json | undefined): unknown {
  const shape = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(shape)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, key === "name" || key === "file" ? item : shape(item)]),
          )
        : 0
  return body === undefined ? undefined : [body["contentType"], shape(body["payload"])]
}
