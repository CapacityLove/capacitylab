/**
 * Импорт JMeter: дерево плана раскладывается на шаги, у каждого — собранные по области действия заголовки, значения
 * по умолчанию, таймеры, проверки и извлечения. Классы — таблицей `ROLES`; скрипты и чужие протоколы называются.
 */
import type { CapabilityId } from "./capabilities.js"
import { pointerOfJsonPath, xpathOfCss } from "./expressions.js"
import { testOf } from "./conditions.js"
import type { Format, FormatInput } from "./format.js"
import { literalOf, parseScript } from "./js.js"
import { argumentsOf, jmxValue, pieces, propertiesOf, type JmxNames } from "./jmx-functions.js"
import { passOf, scheduleOf, THREAD_GROUPS, throttled, THROUGHPUT_TIMERS, type GroupLoad } from "./jmx-load.js"
import { flag, group, isProps, items, readJmx, str, texts, type Element, type Prop, type Props } from "./jmx-tree.js"
import { DocumentBlock } from "./document.js"
import { importLimits, numberOf, refuse } from "./limits.js"
import { composeLoad, type ScenarioLoad } from "./load-schedule.js"
import {
  emptyPlan,
  generated,
  joined,
  literal,
  literalText,
  requestsOf,
  type Body,
  type Check,
  type Extract,
  type FormPart,
  type Load,
  type NamedValue,
  type Node,
  type Operand,
  type Origin,
  type Plan,
  type Request,
  type Scenario,
  type SourceCheck,
  type SourceExtract,
  type Table,
  type Test,
  type Value,
  type Variable,
} from "./model.js"
import { cleanName } from "./names.js"
import { columnValue, csvRows, numericColumns, tableName, tableOf } from "./tables.js"
import {
  addressOf,
  basicAuthorization,
  bodyOf,
  decodedValue,
  headerOf,
  PlanFiles,
  requestNames,
  typeOfFile,
  utf8Of,
} from "./url.js"

const OFF = "it is disabled in JMeter"
const OLDEST_MAJOR = 3
/** Номера сравнений `SizeAssertion` по порядку. */
const SIZE_OPERATORS = ["=", "!", ">", "<", ">=", "<="]

type Role =
  | "sampler"
  | "controller"
  | "group"
  | "timer"
  | "throughput"
  | "assertion"
  | "extractor"
  | "config"
  /** Ничего не шлёт и ни на что не влияет: слушатели, отладка. */
  | "quiet"
  | "script"
  | Readonly<{ row: CapabilityId }>
/** Класс → что с ним делать. Новый элемент — новая строка; незнакомый называется потерей. */
const ROLES: Readonly<Record<string, Role>> = {
  TestPlan: "config",
  HTTPSamplerProxy: "sampler",
  HTTPSampler: "sampler",
  HTTPSampler2: "sampler",
  TestAction: "sampler",
  ...Object.fromEntries(
    [...THREAD_GROUPS, "SetupThreadGroup", "PostThreadGroup"].map((kind) => [kind, "group" as const]),
  ),
  GenericController: "controller",
  RecordingController: "controller",
  TransactionController: "controller",
  LoopController: "controller",
  WhileController: "controller",
  ForeachController: "controller",
  IfController: "controller",
  RandomController: "controller",
  ThroughputController: "controller",
  SwitchController: "controller",
  InterleaveControl: "controller",
  RandomOrderController: "controller",
  OnceOnlyController: "controller",
  CriticalSectionController: "controller",
  RunTime: "controller",
  RuntimeController: "controller",
  IncludeController: "controller",
  ModuleController: "controller",
  TestFragmentController: "quiet",
  ConstantTimer: "timer",
  UniformRandomTimer: "timer",
  GaussianRandomTimer: "timer",
  PoissonRandomTimer: "timer",
  ...Object.fromEntries([...THROUGHPUT_TIMERS].map((kind) => [kind, "throughput" as const])),
  ResponseAssertion: "assertion",
  JSONPathAssertion: "assertion",
  JMESPathAssertion: "assertion",
  DurationAssertion: "assertion",
  SizeAssertion: "assertion",
  XPathAssertion: "assertion",
  XPath2Assertion: "assertion",
  XMLAssertion: "assertion",
  XMLSchemaAssertion: "assertion",
  HTMLAssertion: "assertion",
  MD5HexAssertion: "assertion",
  JSONPostProcessor: "extractor",
  JMESPathExtractor: "extractor",
  RegexExtractor: "extractor",
  BoundaryExtractor: "extractor",
  HtmlExtractor: "extractor",
  XPathExtractor: "extractor",
  XPath2Extractor: "extractor",
  HeaderManager: "config",
  CookieManager: "config",
  AuthManager: "config",
  ConfigTestElement: "config",
  CSVDataSet: "config",
  Arguments: "config",
  CounterConfig: "config",
  RandomVariableConfig: "config",
  UserParameters: "config",
  CacheManager: { row: "browser_cache" },
  DNSCacheManager: "config",
  KeystoreConfig: { row: "mtls" },
  BackendListener: { row: "observability" },
  JSR223Sampler: "script",
  JSR223PreProcessor: "script",
  JSR223PostProcessor: "script",
  JSR223Assertion: "script",
  JSR223Timer: "script",
  BeanShellSampler: "script",
  BeanShellPreProcessor: "script",
  BeanShellPostProcessor: "script",
  BeanShellAssertion: "script",
  BeanShellTimer: "script",
  BSFSampler: "script",
  BSFPreProcessor: "script",
  BSFPostProcessor: "script",
  ResultCollector: "quiet",
  Summariser: "quiet",
  DebugSampler: "quiet",
  DebugPostProcessor: "quiet",
  ResultSaver: "quiet",
  ResultAction: "quiet",
  WorkBench: "quiet",
}
const roleOf = ({ kind }: Element): Role | undefined =>
  Object.hasOwn(ROLES, kind) ? ROLES[kind] : /ResultCollector$|Listener$|Visualizer$/u.test(kind) ? "quiet" : undefined

type Timer = Omit<Extract2<Node, { _tag: "Pause" }>, "_tag" | "from" | "origin">
/** Что действует на запросы ниже. */
type Scope = Readonly<{
  headers: readonly NamedValue[]
  cookies: readonly NamedValue[]
  defaults: readonly Props[]
  timers: readonly Timer[]
  assertions: readonly Element[]
  extractors: readonly Element[]
  auth: readonly Props[]
  /** Своё имя группы потоков: переменные с одним именем в двух группах — разные. */
  owner: string
  off?: string
}>
const EMPTY: Scope = {
  headers: [],
  cookies: [],
  defaults: [],
  timers: [],
  assertions: [],
  extractors: [],
  auth: [],
  owner: "",
}

export type JmxCount = Readonly<{ elements: number; moved: number; lost: number; quiet: number }>
export const jmeterFormat: Format = (input) => new Jmeter(input).plan()
/** План и счёт: каждый элемент дерева учтён ровно один раз. */
export function readJmeter(input: FormatInput): Readonly<{ plan: Plan; count: JmxCount }> {
  const jmeter = new Jmeter(input)
  return { plan: jmeter.plan(), count: jmeter.count }
}

type Extracted = Readonly<{
  name: string
  from: Extract
  match?: NonNullable<SourceExtract["match"]>
  fallback: string
}>

class Jmeter {
  private readonly roots: readonly Element[]
  private readonly variables: Record<string, Variable> = {}
  private readonly written = new Set<string>()
  private readonly tables: Record<string, Table> = {}
  private readonly files = new PlanFiles()
  private readonly properties: Readonly<Record<string, string>>
  /** Имена, в которых лежат все совпадения. */
  private readonly lists = new Set<string>()
  private readonly fate = new Map<Element, "moved" | "lost" | "quiet">()
  /** Имена, которые заводят CSV разных групп. */
  private readonly local = new Set<string>()
  private readonly including: string[] = []
  private readonly throughput = new Map<Element, readonly Element[]>()

  constructor(private readonly input: FormatInput) {
    const { version, roots } = readJmx(input.file.text, input.file.name)
    this.roots = roots
    const major = numberOf(version?.split(".")[0])
    if (major === undefined || major < OLDEST_MAJOR)
      input.report.add({
        code: "jmx_old_version",
        level: "changed",
        origin: { file: input.file.name, pointer: "" },
        element: version === undefined ? "no version" : `JMeter ${version}`,
        reason: "plans of JMeter 3.0 and newer are known, this one may name its settings otherwise",
        action: "open it in a recent JMeter and save it again if something is missing",
      })
    this.properties = {
      ...Object.assign({}, ...input.options.environments.map(({ text }) => propertiesOf(text))),
      ...input.options.properties,
    } as Readonly<Record<string, string>>
  }

  get count(): JmxCount {
    const fates = [...this.fate.values()]
    const of = (wanted: string) => fates.filter((fate) => fate === wanted).length
    return { elements: fates.length, moved: of("moved"), lost: of("lost"), quiet: of("quiet") }
  }

  plan(): Plan {
    const { input, roots } = this
    const root = roots.find(({ kind }) => kind === "TestPlan") ?? roots[0]
    if (root === undefined) return refuse("not_jmx", `${input.file.name}: the plan is empty`)
    const all = this.inside(root)
    this.sharedNames(root)
    for (const element of all) this.noteWritten(element)
    for (const element of all)
      if (roleOf(element) === "extractor")
        for (const { name, match } of this.extractors(element)) if (match === "all") this.lists.add(name)
    // Переменные плана известны до первого запроса, где бы они ни стояли.
    this.arguments(group(root.props, "TestPlan.user_defined_variables"), root)
    for (const element of all)
      if (element.kind === "Arguments" && element.enabled) this.arguments(element.props, element)
    this.mark(root, "moved")
    const plan = this.scopeOf(root, EMPTY)
    const scenarios: Scenario[] = []
    const roles: Record<"setup" | "teardown", Node[]> = { setup: [], teardown: [] }
    const parts: { index: number; element: Element; load: GroupLoad | undefined; nodes: readonly Node[] }[] = []
    if (flag(root.props, "TestPlan.serialize_threadgroups"))
      input.report.row(input.table.sequential_scenarios, this.at(root), "run thread groups one after another")
    for (const element of root.children) {
      const role = roleOf(element)
      if (role !== "group") {
        // Фрагменты берут ссылкой `ModuleController`; сам по себе фрагмент ничего не шлёт.
        if (!this.fate.has(element)) this.lose(element)
        continue
      }
      const scope = { ...plan, owner: element.name }
      const own = this.nodes(element, element.enabled ? scope : { ...scope, off: OFF })
      // Скрипты уровня плана действуют в каждой группе.
      const nodes = element.enabled ? [...(this.scripts.get(root) ?? []), ...own] : own
      this.mark(element, "moved")
      if (element.kind === "SetupThreadGroup" || element.kind === "PostThreadGroup") {
        if ((numberOf(this.known(str(element.props, "ThreadGroup.num_threads"))) ?? 1) > 1)
          input.report.rowOnce(input.table.setup_once, this.at(element), element.name)
        if (element.enabled) roles[element.kind === "SetupThreadGroup" ? "setup" : "teardown"].push(...nodes)
        continue
      }
      const pass = passOf(nodes)
      const load = !element.enabled
        ? undefined
        : scheduleOf({
            element,
            origin: this.at(element),
            known: (text) => this.known(text),
            pauseSeconds: pass.pauseMs / 1000,
            requests: pass.most,
            table: input.table,
            report: input.report,
          })
      parts.push({ index: scenarios.length, element, load, nodes })
      scenarios.push({
        name: element.name || `group ${scenarios.length + 1}`,
        weight: 1,
        nodes,
        origin: this.at(element),
        ...(/^(?:startnextloop|stop)/u.test(str(element.props, "ThreadGroup.on_sample_error")) ? {} : { goesOn: true }),
        ...(element.enabled ? {} : { disabled: OFF }),
        ...(this.keepers.has(element.name) || this.keepers.has("") ? { keepsCookies: true } : {}),
      })
    }
    const { load, weights } = this.load(root, parts)
    const isLeftOut = (index: number) => load !== undefined && !weights.has(index)
    for (const element of [...this.elements(root.children)]) if (!this.fate.has(element)) this.lose(element)
    const role = (name: "setup" | "teardown"): Scenario => ({
      name,
      weight: 1,
      nodes: roles[name],
      origin: this.at(root),
    })
    return {
      ...emptyPlan(root.name || input.file.name.replace(/\.jmx$/iu, "")),
      scenarios: scenarios.map((scenario, index) => ({
        ...scenario,
        weight: weights.get(index) ?? 1,
        ...(isLeftOut(index)
          ? { disabled: scenario.disabled ?? "its load has no counterpart here: read the import report" }
          : {}),
      })),
      ...(roles.setup.length === 0 ? {} : { setup: role("setup") }),
      ...(roles.teardown.length === 0 ? {} : { teardown: role("teardown") }),
      variables: this.variables,
      tables: this.tables,
      document: this.block.fields,
      files: this.files.files,
      ...(load === undefined ? {} : { load }),
    }
  }

  // ---- Учёт ----

  private at({ file, line }: Element): Origin {
    return { file, pointer: "", line }
  }
  private mark(element: Element, fate: "moved" | "lost" | "quiet"): void {
    if (!this.fate.has(element)) this.fate.set(element, fate)
  }
  private *elements(list: readonly Element[]): Generator<Element> {
    for (const element of list) {
      yield element
      yield* this.elements(element.children)
    }
  }
  private inside(root: Element): readonly Element[] {
    return [...this.elements(root.children)]
  }
  /** Элемент, до которого обход не дошёл или которого не знает. */
  private lose(element: Element): void {
    const role = roleOf(element)
    if (role === "quiet" || !element.enabled || element.kind === "TestFragmentController")
      return this.mark(element, "quiet")
    this.mark(element, "lost")
    const row: CapabilityId = typeof role === "object" ? role.row : role === "script" ? "script" : "unsupported_element"
    this.input.report.row(this.input.table[row], this.at(element), this.label(element))
  }
  private label(element: Element): string {
    const script =
      str(element.props, "script") || str(element.props, "BeanShellSampler.query") || str(element.props, "query")
    return `${element.kind} "${element.name}"${script === "" ? "" : `: ${script.trim().slice(0, 200)}`}`
  }

  // ---- Значения ----

  private names(owner: string, origin: Origin): JmxNames {
    return {
      property: (name) => (Object.hasOwn(this.properties, name) ? this.properties[name] : undefined),
      environment: (name) => this.input.options.env[name],
      variable: (name) => this.variable(name, owner),
      script: (source) => {
        this.variables[source] ??= { broken: "script", origin }
        return source
      },
    }
  }
  private variable(name: string, owner: string): string {
    // `ids_2` — второе из всех совпадений `ids`.
    const [, list = "", number] = /^(.+)_([1-9]\d*)$/u.exec(name) ?? []
    if (this.lists.has(list)) return `${this.variable(list, owner)}.${Number(number) - 1}`
    return this.local.has(name) ? `${owner}.${name}` : name
  }
  private value(text: string, scope: Scope, element: Element): Value {
    return jmxValue(text, this.names(scope.owner, this.at(element)))
  }
  /** Текст, который известен до прогона: переменные плана и свойства подставлены. */
  private known(text: string, depth = 0): string | undefined {
    if (depth > importLimits.variableDepth) return undefined
    return this.settled(jmxValue(text, this.names("", { file: this.input.file.name, pointer: "" })), depth)
  }
  private settled(value: Value, depth = 0): string | undefined {
    if (depth > importLimits.variableDepth) return undefined
    const parts = value.map((part) => {
      if (part._tag === "Literal") return part.text
      const inner = part._tag === "Variable" ? this.variables[part.name]?.value : undefined
      return inner === undefined ? undefined : this.settled(inner, depth + 1)
    })
    return parts.includes(undefined) ? undefined : parts.join("")
  }

  private arguments(props: Props | undefined, element: Element): void {
    this.mark(element, "moved")
    for (const item of items(props, "Arguments.arguments"))
      if (isProps(item)) {
        const name = str(item, "Argument.name")
        if (name !== "")
          this.variables[name] = {
            value: this.value(str(item, "Argument.value"), EMPTY, element),
            origin: this.at(element),
          }
      }
  }

  /** Имя, которое CSV двух групп читают из разных файлов, у каждой группы своё. */
  /** Имена, которые план пишет на ходу: начальное значение о них ничего не говорит. */
  private noteWritten(element: Element): void {
    if (!element.enabled) return
    const { kind, props } = element
    if (roleOf(element) === "extractor") for (const { name } of this.extractors(element)) this.written.add(name)
    if (kind === "CounterConfig") this.written.add(str(props, "CounterConfig.name"))
    if (kind === "RandomVariableConfig") this.written.add(str(props, "variableName"))
    if (kind === "ForeachController") this.written.add(str(props, "ForeachController.returnVal"))
    for (const [, value] of props)
      if (typeof value === "string")
        for (const [, name] of value.matchAll(/vars\.put(?:Object)?\(\s*["']([\w.-]+)["']/gu)) this.written.add(name!)
  }

  private sharedNames(root: Element): void {
    const owners = new Map<string, Set<string>>()
    for (const thread of root.children)
      for (const { kind, props, enabled } of this.elements([thread]))
        if (kind === "CSVDataSet" && enabled)
          for (const name of str(props, "variableNames").split(",")) {
            const known = owners.get(name.trim()) ?? new Set<string>()
            owners.set(name.trim(), known.add(roleOf(thread) === "group" ? thread.name : ""))
          }
    for (const [name, groups] of owners) if (name !== "" && groups.size > 1 && !groups.has("")) this.local.add(name)
  }

  // ---- Область действия ----

  /** Область узла: своя поверх внешней. Настройки действуют независимо от места среди братьев. */
  private scopeOf(holder: Element, outer: Scope): Scope {
    let scope = outer
    const before: Node[] = []
    for (const element of holder.children) {
      const role = roleOf(element)
      const isHere =
        role === "config" || role === "timer" || role === "assertion" || role === "extractor" || role === "throughput"
      if (!isHere && !(typeof role === "object") && !(role === "script" && !/Sampler$/u.test(element.kind))) continue
      const isNamed = role === "script" || typeof role === "object"
      if (!element.enabled || (outer.off !== undefined && isNamed)) {
        this.mark(element, "quiet")
        continue
      }
      if (role === "script") {
        before.push(this.script(element, scope))
        continue
      }
      if (typeof role === "object") {
        this.mark(element, "lost")
        this.input.report.rowOnce(this.input.table[role.row], this.at(element), this.label(element))
        continue
      }
      this.mark(element, "moved")
      if (role === "timer") scope = { ...scope, timers: [...scope.timers, this.timer(element)] }
      else if (role === "assertion") scope = { ...scope, assertions: [...scope.assertions, element] }
      else if (role === "extractor") scope = { ...scope, extractors: [...scope.extractors, element] }
      else if (role === "throughput") {
        const known = this.throughput.get(holder) ?? []
        if (!known.includes(element)) this.throughput.set(holder, [...known, element])
      } else scope = this.config(element, scope)
    }
    if (before.length > 0) this.scripts.set(holder, before)
    return scope
  }
  /** Скрипты области: встают перед её первым шагом. */
  private readonly scripts = new Map<Element, readonly Node[]>()

  private config(element: Element, scope: Scope): Scope {
    const { props, kind } = element
    const { report, table } = this.input
    switch (kind) {
      case "HeaderManager": {
        const own = items(props, "HeaderManager.headers").flatMap((item): readonly NamedValue[] =>
          isProps(item) && str(item, "Header.name") !== ""
            ? [{ name: str(item, "Header.name"), value: this.value(str(item, "Header.value"), scope, element) }]
            : [],
        )
        const has = (name: string) => own.some((header) => header.name.toLowerCase() === name.toLowerCase())
        return { ...scope, headers: [...scope.headers.filter(({ name }) => !has(name)), ...own] }
      }
      case "CookieManager": {
        if (
          props.has("CookieManager.clearEachIteration") &&
          !flag(props, "CookieManager.clearEachIteration") &&
          !flag(props, "CookieManager.controlledByThreadGroup")
        )
          this.keepers.add(scope.owner)
        const own = items(props, "CookieManager.cookies").flatMap((item): readonly NamedValue[] =>
          isProps(item) && str(item, "Cookie.name") !== ""
            ? [{ name: str(item, "Cookie.name"), value: this.value(str(item, "Cookie.value"), scope, element) }]
            : [],
        )
        return { ...scope, cookies: [...scope.cookies, ...own] }
      }
      case "AuthManager":
        return { ...scope, auth: [...items(props, "AuthManager.auth_list").filter(isProps), ...scope.auth] }
      case "ConfigTestElement":
        if ([...props.keys()].some((name) => /^HTTPSampler\./iu.test(name)))
          return { ...scope, defaults: [props, ...scope.defaults] }
        this.fate.set(element, "lost")
        report.row(table.unsupported_element, this.at(element), this.label(element))
        return scope
      case "CSVDataSet":
        this.csv(element, scope)
        return scope
      case "CounterConfig":
      case "RandomVariableConfig":
        this.generator(element, scope)
        return scope
      case "UserParameters":
        this.userParameters(element)
        return scope
      case "DNSCacheManager":
        this.hosts(element)
        return scope
      default:
        return scope
    }
  }

  /** Столбец таблицы — пользователь: первому первый, а когда они кончаются, снова с первого. */
  private userParameters(element: Element): void {
    const { props } = element
    const origin = this.at(element)
    const names = texts(props, "UserParameters.names")
    const users = items(props, "UserParameters.thread_values").filter(
      (values): values is readonly string[] =>
        Array.isArray(values) && values.every((value) => typeof value === "string"),
    )
    const rows = users.map((values) => names.map((_, index) => this.known(values[index] ?? "")))
    if (names.length === 0) return
    if (rows.length === 0 || rows.flat().includes(undefined)) {
      // Выражение в ячейке считается заново у каждого: таблице такое не записать.
      this.fate.set(element, "lost")
      for (const name of names) this.variables[name] = { broken: "rows_per_user", origin }
      this.input.report.row(this.input.table.unsupported_element, origin, this.label(element))
      return
    }
    const cells = rows as readonly (readonly string[])[]
    let name = cleanName(element.name, "users", 40)
    for (let index = 2; this.tables[name] !== undefined; index++)
      name = `${cleanName(element.name, "users", 40)}_${index}`
    const { table, columns } = tableOf(names, cells, { order: "user", numeric: numericColumns(names, cells) })
    this.tables[name] = table
    for (const [field, column] of columns) this.variables[field] = { value: columnValue(name, column), origin }
  }

  private readonly block = new DocumentBlock()
  /** Группы, чьи пользователи несут cookie из итерации в итерацию; пустое имя — весь план. */
  private readonly keepers = new Set<string>()

  /** Имена с адресами из «DNS Cache Manager»; свои серверы имён и сброс кеша пары не имеют. */
  private hosts(element: Element): void {
    const { props } = element
    const { report, table } = this.input
    const own = flag(props, "DNSCacheManager.isCustomResolver")
    const places = items(props, "DNSCacheManager.hosts").flatMap((item) =>
      own && isProps(item)
        ? [[str(item, "StaticHost.Name").toLowerCase(), str(item, "StaticHost.Address").split(",")] as const]
        : [],
    )
    let isLost = own && items(props, "DNSCacheManager.servers").length > 0
    if (flag(props, "DNSCacheManager.clearEachIteration")) this.block.carry(table.ip_family, { dns: { ttl: 0 } })
    for (const [name, all] of places) {
      const to = all.map((text) => text.trim()).filter((text) => text !== "")
      if (!this.block.carry(table.host_aliases, { hosts: { [name]: to.length === 1 ? to[0] : to } })) isLost = true
    }
    if (!isLost) return
    if (places.length === 0) this.fate.set(element, "lost")
    report.rowOnce(table.host_aliases, this.at(element), this.label(element))
  }

  private generator(element: Element, { owner }: Scope): void {
    const { props, kind } = element
    const number = (key: string) => numberOf(this.known(str(props, key)))
    const isCounter = kind === "CounterConfig"
    const name = str(props, isCounter ? "CounterConfig.name" : "variableName")
    if (name === "") return
    const format = str(props, isCounter ? "CounterConfig.format" : "outputFormat")
    // `user_000` — текст перед числом и ширина числа.
    const pad = /^(.*?)(0*)$/u.exec(format)!
    const [min, max] = [number("minimumValue"), number("maximumValue")]
    const width = pad[2]!.length > 0 ? { pad: pad[2]!.length } : {}
    const end = number("CounterConfig.end")
    const value: Value =
      isCounter && /[#.,%;']/u.test(format)
        ? [{ _tag: "Unknown", source: this.label(element) }]
        : isCounter
          ? [
              {
                _tag: "Generated",
                generator: {
                  kind: "counter",
                  start: number("CounterConfig.start") ?? 0,
                  step: number("CounterConfig.incr") ?? 1,
                  ...(end === undefined ? {} : { end }),
                  ...width,
                  ...(flag(props, "CounterConfig.reset_on_tg_iteration")
                    ? { scope: "other" }
                    : flag(props, "CounterConfig.per_user")
                      ? { scope: "user" }
                      : {}),
                },
              },
            ]
          : min === undefined || max === undefined || min < 0 || max < min
            ? [{ _tag: "Unknown", source: this.label(element) }]
            : [{ _tag: "Generated", generator: { kind: "random", min, max, ...width } }]
    this.variables[this.variable(name, owner)] = {
      value: joined([...literal(value[0]?._tag === "Unknown" ? "" : pad[1]!), ...value]),
      origin: this.at(element),
    }
  }

  private csv(element: Element, { owner }: Scope): void {
    const { props } = element
    const { report, table, neighbours } = this.input
    const path = this.known(str(props, "filename")) ?? str(props, "filename")
    const origin = this.at(element)
    const delimiter = str(props, "delimiter").replace("\\t", "\t") || ","
    const bytes = neighbours.read(path)
    const rows = bytes === undefined ? undefined : csvRows(new TextDecoder().decode(bytes), delimiter)
    const listed = str(props, "variableNames")
    const names = listed === "" ? (rows?.[0] ?? []) : listed.split(",").map((name) => name.trim())
    const own = listed === "" || flag(props, "ignoreFirstLine") ? rows?.slice(1) : rows
    if (own === undefined || own.length === 0 || names.length === 0) {
      this.fate.set(element, "lost")
      const broken = names.filter((name) => name !== "")
      for (const name of broken) this.variables[this.variable(name, owner)] = { broken: "file_missing", origin }
      if (broken.length === 0) report.row(table.file_missing, origin, path)
      return
    }
    const base = tableName(path)
    let name = base
    for (let index = 2; this.tables[name] !== undefined; index++) name = `${base}_${index}`
    const { table: data, columns } = tableOf(names, own, {
      order: str(props, "recycle") === "false" ? "once" : "sequential",
      numeric: numericColumns(names, own),
    })
    this.tables[name] = data
    for (const [field, column] of columns)
      this.variables[this.variable(field, owner)] = { value: columnValue(name, column), origin }
    if (/thread$/u.test(str(props, "shareMode"))) report.rowOnce(table.rows_per_user, origin, path)
  }

  private timer(element: Element): Timer {
    const number = (key: string) => numberOf(this.known(str(element.props, key))) ?? 0
    const [delay, range] = [number("ConstantTimer.delay"), number("RandomTimer.range")]
    if (element.kind === "ConstantTimer") return { minMs: delay, maxMs: delay }
    if (element.kind === "UniformRandomTimer") return { minMs: delay, maxMs: delay + range }
    // Гаусс — вокруг сдвига, Пуассон — сдвиг и λ; у Пуассона с такими λ форма та же, σ = √λ.
    const [meanMs, stddevMs] =
      element.kind === "GaussianRandomTimer" ? [delay, range] : [delay + range, Math.sqrt(range)]
    const reach = 4 * stddevMs
    return {
      minMs: Math.max(element.kind === "GaussianRandomTimer" ? 0 : delay, meanMs - reach),
      maxMs: meanMs + reach,
      ...(stddevMs === 0 ? {} : { normal: { meanMs, stddevMs } }),
    }
  }

  // ---- Дерево ----

  /** Шаги детей узла по порядку. */
  private nodes(holder: Element, outer: Scope): readonly Node[] {
    const scope = this.scopeOf(holder, outer)
    const own = holder.children.flatMap((element) => this.node(element, scope))
    return [...(this.scripts.get(holder) ?? []), ...own]
  }

  private node(element: Element, outer: Scope): readonly Node[] {
    const role = roleOf(element)
    const scope = element.enabled ? outer : { ...outer, off: outer.off ?? OFF }
    const isSampler = role === "sampler" || (role === "script" && /Sampler$/u.test(element.kind))
    if (role === "sampler" && element.kind !== "TestAction") return this.request(element, scope)
    if (element.kind === "TestAction") {
      this.nodes(element, scope)
      this.mark(element, "moved")
      if (scope.off !== undefined) return []
      const action = str(element.props, "ActionProcessor.action")
      if (action !== "1") {
        this.fate.set(element, "lost")
        return [
          {
            _tag: "Unsupported",
            capability: "unsupported_element",
            element: this.label(element),
            provides: [],
            origin: this.at(element),
          },
        ]
      }
      const ms = numberOf(this.known(str(element.props, "ActionProcessor.duration"))) ?? 0
      return [...this.waits(scope, element), { _tag: "Pause", minMs: ms, maxMs: ms, origin: this.at(element) }]
    }
    if (role === "controller") {
      this.mark(element, "moved")
      return this.controller(element, scope)
    }
    if (isSampler || role === undefined) {
      if (this.fate.has(element)) return []
      if (!element.enabled || scope.off !== undefined) {
        for (const inner of this.elements([element])) this.mark(inner, "quiet")
        return []
      }
      return [this.script(element, scope)]
    }
    return []
  }

  /** Чужой протокол или скрипт: имена, которые он дал бы следующим шагам, становятся недоступны. */
  private script(element: Element, { owner }: Scope): Node {
    this.mark(element, "lost")
    const provides = new Set<string>()
    const add = (names: string) => {
      for (const name of names.split(/[,;]/u).map((item) => item.trim()))
        if (name !== "")
          for (const suffix of ["", "_1", "_#", "_matchNr", "_g1"])
            provides.add(this.variable(`${name}${suffix}`, owner))
    }
    for (const [key, value] of element.props) {
      if (typeof value !== "string") continue
      if (/^(?:variableNames|resultVariable|TCPSampler\.variable)$/u.test(key)) add(value)
      for (const [, name] of value.matchAll(/vars\.put(?:Object)?\(\s*["']([\w.-]+)["']/gu))
        provides.add(this.variable(name!, owner))
    }
    for (const inner of this.elements(element.children)) {
      if (roleOf(inner) === "extractor") for (const { name } of this.extractors(inner)) add(name)
      this.mark(inner, roleOf(inner) === "quiet" || !inner.enabled ? "quiet" : "lost")
    }
    const role = roleOf(element)
    return {
      _tag: "Unsupported",
      capability: role === "script" ? "script" : "unsupported_element",
      element: this.label(element),
      provides: [...provides],
      origin: this.at(element),
    }
  }

  private controller(element: Element, scope: Scope): readonly Node[] {
    const { kind, props, name } = element
    const { report, table } = this.input
    const origin = this.at(element)
    const text = (key: string) => this.known(str(props, key))
    const row = (id: CapabilityId, what = `${kind} "${name}"`) => report.row(table[id], origin, what)
    const children = () => this.nodes(element, scope)
    const grouped = (nodes: readonly Node[]): readonly Node[] =>
      nodes.length === 0 ? [] : [{ _tag: "Group", name: name || kind, children: nodes, origin }]
    /** Дети как отдельные ветви. */
    const branches = () => {
      const inner = this.scopeOf(element, scope)
      return element.children.flatMap((child) => {
        const nodes = this.node(child, inner)
        return nodes.length === 0 ? [] : [{ name: child.name || child.kind, children: nodes }]
      })
    }
    const before = () => this.scripts.get(element) ?? []
    switch (kind) {
      case "TransactionController":
        if (flag(props, "TransactionController.includeTimers"))
          report.add({
            code: "group_time",
            level: "changed",
            origin,
            element: name,
            reason: "pauses are not a part of the time of a group here",
            action: "compare transaction times without their timers",
          })
        return grouped(children())
      case "LoopController": {
        const count = numberOf(text("LoopController.loops"))
        const isEndless = count === undefined || count < 0
        return [
          {
            _tag: "Loop",
            ...(isEndless ? { while: `${str(props, "LoopController.loops")} loops` } : { count }),
            children: children(),
            origin,
          },
        ]
      }
      case "WhileController": {
        const source = str(props, "WhileController.condition").trim()
        // Пусто и LAST — пока последний запрос удался.
        const isLast = source === "" || source === "LAST"
        const test: Test | undefined = isLast
          ? { op: "==", left: { lastOk: true }, right: { literal: false } }
          : this.test(source, scope, element)
        return [
          {
            _tag: "Loop",
            while: source || "the last sample is good",
            ...(test === undefined ? {} : { test }),
            ...(isLast ? { until: true } : {}),
            children: children(),
            origin,
          },
        ]
      }
      case "ForeachController": {
        const list = str(props, "ForeachController.inputVal")
        const variable = this.variable(str(props, "ForeachController.returnVal"), scope.owner)
        const isWhole = ["startIndex", "endIndex"].every((key) => str(props, `ForeachController.${key}`) === "")
        return [
          {
            _tag: "Loop",
            while: `each of ${list}`,
            ...(isWhole && variable !== ""
              ? {
                  each: {
                    variable,
                    list: [{ _tag: "Variable", name: this.variable(list, scope.owner) }],
                  },
                }
              : {}),
            children: children(),
            origin,
          },
        ]
      }
      case "IfController": {
        const condition = str(props, "IfController.condition")
        const known = this.condition(condition)
        const test = known === undefined ? this.test(condition, scope, element) : undefined
        return [
          {
            _tag: "If",
            condition,
            ...(known === undefined ? {} : { known }),
            ...(test === undefined ? {} : { test }),
            then: children(),
            otherwise: [],
            origin,
          },
        ]
      }
      case "RandomController":
        return [
          ...before(),
          { _tag: "Choose", branches: branches().map((branch) => ({ ...branch, weight: 1 })), origin },
        ]
      case "ThroughputController": {
        const isShare = text("ThroughputController.style") === "1"
        const share = numberOf(text("ThroughputController.percentThroughput"))
        const limit = numberOf(text("ThroughputController.maxThroughput"))
        // Общий счётчик: первые N итераций прогона.
        if (!isShare && limit !== undefined && !flag(props, "ThroughputController.perThread"))
          return [
            {
              _tag: "If",
              condition: `the first ${limit} iterations`,
              test: { op: "<", left: { value: generated({ kind: "iteration" }) }, right: { literal: limit } },
              then: grouped(children()),
              otherwise: [],
              origin,
            },
          ]
        if (!isShare || share === undefined) {
          row("limited_times")
          return grouped(children())
        }
        const nodes = children()
        if (share >= 100) return grouped(nodes)
        return [
          {
            _tag: "Choose",
            branches: [
              { weight: share, name: name || "then", children: nodes },
              { weight: 100 - share, name: "skip", children: [] },
            ].filter(({ weight }) => weight > 0),
            origin,
          },
        ]
      }
      case "SwitchController": {
        const wanted = text("SwitchController.value")
        const list = branches()
        const index =
          wanted === undefined ? undefined : (numberOf(wanted) ?? list.findIndex((branch) => branch.name === wanted))
        if (index !== undefined) return [...before(), ...(list[index]?.children ?? [])]
        const value = this.value(str(props, "SwitchController.value"), scope, element)
        return [
          ...before(),
          ...list.map(
            (branch, at): Node => ({
              _tag: "If",
              condition: `${str(props, "SwitchController.value")} is ${at} or ${branch.name}`,
              test: {
                any: [String(at), branch.name].map((text) => ({
                  op: "==",
                  left: { value },
                  right: { literal: text },
                })),
              },
              then: branch.children,
              otherwise: [],
              origin,
            }),
          ),
        ]
      }
      case "InterleaveControl":
        return [
          ...before(),
          { _tag: "Choose", rotate: true, branches: branches().map((branch) => ({ ...branch, weight: 1 })), origin },
        ]
      case "RandomOrderController":
        row("shuffle")
        return grouped(children())
      case "OnceOnlyController":
        return grouped(children()).map((node) => (node._tag === "Group" ? { ...node, once: true } : node))
      case "CriticalSectionController":
        row("critical_section")
        return grouped(children())
      case "RunTime":
      case "RuntimeController": {
        const seconds = numberOf(text("RunTime.seconds")) ?? 0
        return [{ _tag: "Loop", duringMs: seconds * 1000, children: children(), origin }]
      }
      case "IncludeController":
        return grouped([...children(), ...this.included(element, scope)])
      case "ModuleController":
        return grouped([...children(), ...this.module(element, scope)])
      default:
        return grouped(children())
    }
  }

  /** Условие, которое решают переменные плана; сравнения читаются деревом, скрипт не исполняется. */
  private condition(source: string): boolean | undefined {
    const inner = /^\$\{__(?:jexl3|jexl2|groovy|javaScript)\(([\s\S]*?),?\s*\)\}$/u.exec(source.trim())?.[1] ?? source
    for (const [, name] of inner.matchAll(/\$\{([^{}]+)\}|vars\.get\(\s*["'][^"']+["']/gu))
      if (name === undefined || this.written.has(name)) return undefined
    const text = this.known(inner)
    const parsed = text === undefined ? undefined : parseScript(`(${text})`)
    const [statement] = parsed?.body ?? []
    const value = statement?.type === "ExpressionStatement" ? literalOf(statement.expression) : undefined
    return typeof value === "boolean" ? value : value === "true" ? true : value === "false" ? false : undefined
  }

  /** Условие с переменными: каждая `${…}` становится именем, остальное читается деревом. */
  private test(source: string, scope: Scope, element: Element): Test | undefined {
    const call = /^\$\{__(?:jexl3|jexl2|groovy|javaScript)\(([\s\S]*)\)\}$/u.exec(source.trim())
    const inserted: string[] = []
    const script = pieces(call === null ? source : (argumentsOf(call[1]!)[0] ?? ""))
      .map((piece) => (piece.code ? `$${inserted.push(piece.text) - 1}_` : piece.text))
      .join("")
    const [statement] = parseScript(`(${script})`)?.body ?? []
    if (statement?.type !== "ExpressionStatement") return undefined
    const variable = (text: string): Operand => ({ value: this.value(`\${${text}}`, scope, element) })
    const marked = (text: string): Operand | undefined => {
      const index = /^\$(\d+)_$/u.exec(text)?.[1]
      const name = index === undefined ? undefined : inserted[Number(index)]
      return name === undefined ? undefined : name === "JMeterThread.last_sample_ok" ? { lastOk: true } : variable(name)
    }
    return testOf(statement.expression, (node) => {
      if (node.type === "Identifier") return marked(node.name)
      if (
        node.type === "CallExpression" &&
        node.callee.type === "MemberExpression" &&
        node.callee.object.type === "Identifier" &&
        node.callee.object.name === "vars" &&
        node.callee.property.type === "Identifier" &&
        node.callee.property.name === "get" &&
        node.arguments[0]?.type === "Literal"
      )
        return variable(String(node.arguments[0].value))
      const literal = literalOf(node)
      if (typeof literal !== "string") return literal === undefined ? undefined : { literal }
      const known = marked(literal)
      if (known !== undefined) return known
      // `"${x}" != "\${x}"` — так JMeter спрашивает, задана ли переменная.
      if (/^\$\{[^}]+\}$/u.test(literal)) return { literal: null }
      return /\$\d+_/u.test(literal) ? undefined : { literal }
    })
  }

  private included(element: Element, scope: Scope): readonly Node[] {
    const path = this.known(str(element.props, "IncludeController.includepath")) ?? ""
    if (scope.off !== undefined) return []
    if (this.including.includes(path)) refuse("include_cycle", `${this.input.file.name}: ${path} includes itself`)
    const bytes = this.input.neighbours.read(path)
    if (bytes === undefined) {
      this.fate.set(element, "lost")
      this.input.report.row(this.input.table.file_missing, this.at(element), path)
      return []
    }
    this.including.push(path)
    const { roots } = readJmx(new TextDecoder().decode(bytes), path)
    // Включается содержимое плана: фрагменты и простые узлы, без групп потоков.
    const nodes = roots.flatMap((root) => {
      this.mark(root, "moved")
      return root.children.flatMap((child) => {
        this.mark(child, "moved")
        return child.kind === "TestFragmentController" ? this.nodes(child, scope) : this.node(child, scope)
      })
    })
    this.including.pop()
    return nodes
  }

  private module(element: Element, scope: Scope): readonly Node[] {
    const path = texts(element.props, "ModuleController.node_path")
    const label = path.join("/")
    if (scope.off !== undefined) return []
    if (this.including.includes(label))
      refuse("include_cycle", `${this.input.file.name}: the module ${label} calls itself`)
    let [found]: readonly (Element | undefined)[] = this.roots.filter(({ name }) => path.includes(name))
    for (const name of path.slice(path.indexOf(found?.name ?? "") + 1))
      found = found?.children.find((child) => child.name === name)
    if (found === undefined || path.length === 0) {
      this.fate.set(element, "lost")
      this.input.report.row(this.input.table.unsupported_element, this.at(element), `ModuleController ${label}`)
      return []
    }
    this.including.push(label)
    this.mark(found, "moved")
    // Выключенный модуль — обычный способ держать общий кусок: по ссылке он работает.
    const nodes = roleOf(found) === "controller" ? this.controller(found, scope) : this.nodes(found, scope)
    this.including.pop()
    return nodes
  }

  private waits(scope: Scope, element: Element): readonly Node[] {
    return scope.timers.flatMap((timer): readonly Node[] =>
      timer.maxMs === 0 ? [] : [{ _tag: "Pause", ...timer, origin: this.at(element) }],
    )
  }

  // ---- Запрос ----

  private request(element: Element, outer: Scope): readonly Node[] {
    const { report, table } = this.input
    const scope = this.scopeOf(element, outer)
    const origin = this.at(element)
    const defaults = scope.defaults
    /** Пустое поле шага заполняет ближайший HTTP Defaults. */
    const text = (key: string) =>
      [element.props, ...defaults].map((props) => str(props, key).trim()).find((value) => value !== "") ?? ""
    const own = (key: string) => this.value(text(key), scope, element)
    const lookup = (name: string) => this.variables[name]?.value
    const method = (this.known(text("HTTPSampler.method")) || "GET").toUpperCase()
    const port = this.known(text("HTTPSampler.port")) ?? ""
    const domain = own("HTTPSampler.domain")
    const scheme = (this.known(text("HTTPSampler.protocol")) || (port === "443" ? "https" : "http")).toLowerCase()
    const path = own("HTTPSampler.path")
    const isAbsolute = /^https?:/iu.test(text("HTTPSampler.path"))
    const hasSlash = path[0]?._tag === "Literal" ? path[0].text.startsWith("/") : false
    const tail = path.length === 0 ? literal("/") : [...literal(hasSlash ? "" : "/"), ...path]
    const isDefaultPort = port === "" || (scheme === "https" ? port === "443" : port === "80")
    const address = addressOf(
      isAbsolute
        ? path
        : domain.length === 0
          ? joined(tail)
          : joined([...literal(`${scheme}://`), ...domain, ...literal(isDefaultPort ? "" : `:${port}`), ...tail]),
      lookup,
    )
    this.mark(element, address === undefined ? "lost" : "moved")
    const rest = this.after(element, scope)
    if (address === undefined)
      return [
        {
          _tag: "Unsupported",
          capability: "unsupported_element",
          element: this.label(element),
          provides: this.extracts(scope).map(({ name }) => name),
          origin,
        },
      ]
    if (address.unresolved !== undefined) report.rowOnce(table.target_unknown, origin, address.unresolved)

    const isRaw = flag(element.props, "HTTPSampler.postBodyRaw")
    const argument = (item: Prop): readonly (NamedValue & { type: string })[] => {
      if (!isProps(item)) return []
      const raw = this.value(str(item, "Argument.value"), scope, element)
      const isEncoded = str(item, "HTTPArgument.always_encode") === "false"
      const name = str(item, "Argument.name")
      return [
        {
          name: isEncoded ? (literalText(decodedValue(literal(name))) ?? name) : name,
          value: isEncoded && !isRaw ? decodedValue(raw) : raw,
          type: str(item, "HTTPArgument.content_type"),
        },
      ]
    }
    const listed = (props: Props) =>
      items(group(props, "HTTPsampler.Arguments"), "Arguments.arguments").flatMap(argument)
    const shared = isRaw ? [] : [...defaults].reverse().flatMap(listed)
    const args = [...shared, ...listed(element.props)]
    const headers = [...scope.headers]
    const auth = this.authorize(headers, `${address.server}${literalText(address.path) ?? "/"}`, scope, element)
    const files = items(group(element.props, "HTTPsampler.Files"), "HTTPFileArgs.files").filter(isProps)
    const isQuery = !isRaw && files.length === 0 && !["POST", "PUT", "PATCH"].includes(method)
    const body = isQuery ? {} : this.body(element, scope, args, files, headers, isRaw)
    const names = requestNames(method, address.path)
    const timeout = numberOf(this.known(text("HTTPSampler.response_timeout"))) ?? 0
    const needs = [
      ...(flag(element.props, "HTTPSampler.image_parser") || text("HTTPSampler.image_parser") === "true"
        ? [{ capability: "embedded_resources", detail: {}, element: "retrieve embedded resources" }]
        : []),
      ...((numberOf(this.known(text("HTTPSampler.connect_timeout"))) ?? 0) > 0
        ? [
            {
              capability: "connect_timeout",
              detail: { ms: numberOf(this.known(text("HTTPSampler.connect_timeout"))) },
              element: "connect timeout",
            },
          ]
        : []),
    ]
    const { statuses, checks } = this.checks(scope, element)
    const title = element.name.trim()
    const isNamed = title !== "" && !/^HTTP Request/iu.test(title)
    const request: Request = {
      _tag: "Request",
      name: isNamed ? title : names.name,
      stepId: isNamed ? cleanName(title, names.stepId) : names.stepId,
      method,
      server: address.server,
      path: address.path,
      query: [...address.query, ...(isQuery ? args.map(({ name, value }) => ({ name, value })) : [])],
      headers,
      cookies: scope.cookies,
      ...body,
      // Без проверки кода ошибка у JMeter — всё, кроме 200–399.
      success: "200..399",
      ...(statuses.length === 0 ? {} : { expect: statuses }),
      checks,
      extracts: this.extracts(scope),
      ...(timeout > 0 ? { timeoutMs: timeout } : {}),
      ...(flag(element.props, "HTTPSampler.follow_redirects") || flag(element.props, "HTTPSampler.auto_redirects")
        ? { followsRedirects: true }
        : {}),
      ...(needs.length === 0 ? {} : { needs }),
      ...(auth === undefined ? {} : { auth }),
      ...(scope.off === undefined ? {} : { disabled: scope.off }),
      origin,
    }
    const scripts = this.scripts.get(element) ?? []
    // Пост-скрипт идёт за запросом, пре-скрипт — перед ним; `provides` обоих портит только следующие шаги.
    const isPost = ({ element: label }: Extract_) => /^\w*(?:PostProcessor|Assertion)/u.test(label)
    const lost = scripts.filter((node): node is Extract_ => node._tag === "Unsupported")
    return [
      ...lost.filter((node) => !isPost(node)),
      ...(scope.off === undefined ? this.waits(scope, element) : []),
      request,
      ...lost.filter(isPost),
      ...rest,
    ]
  }

  /** Дети запроса, которые шагами не бывают: их учёт. */
  private after(element: Element, scope: Scope): readonly Node[] {
    for (const child of element.children) if (roleOf(child) === undefined) this.node(child, scope)
    return []
  }

  private authorize(headers: NamedValue[], url: string, scope: Scope, element: Element): Request["auth"] {
    if (headerOf(headers, "authorization") !== undefined) return undefined
    const found = scope.auth.find((item) => {
      const base = this.known(str(item, "Authorization.url")) ?? ""
      return base === "" || url.startsWith(base)
    })
    if (found === undefined) return undefined
    const { report, table } = this.input
    const mechanism = str(found, "Authorization.mechanism")
    if (/KERBEROS/u.test(mechanism)) {
      report.rowOnce(table.auth_other, this.at(element), `${mechanism} authorization`)
      return undefined
    }
    const value = (key: string): Value => {
      const text = this.known(str(found, key))
      return text === undefined ? this.value(str(found, key), scope, element) : literal(text)
    }
    if (/DIGEST/u.test(mechanism) && !/BASIC/u.test(mechanism))
      return { type: "digest", username: value("Authorization.username"), secret: value("Authorization.password") }
    report.rowOnce(table.auth_basic, this.at(element), "basic authorization")
    headers.push({
      name: "Authorization",
      value: basicAuthorization(value("Authorization.username"), value("Authorization.password")),
    })
    return undefined
  }

  private body(
    element: Element,
    scope: Scope,
    args: readonly (NamedValue & { type: string })[],
    files: readonly Props[],
    headers: readonly NamedValue[],
    isRaw: boolean,
  ): Readonly<{ body?: Body; disabled?: string }> {
    const { report, table, neighbours } = this.input
    const origin = this.at(element)
    const type = literalText(headerOf(headers, "content-type") ?? []) || args.find((item) => item.type !== "")?.type
    const sent = files.flatMap((item) => {
      const path = this.known(str(item, "File.path")) ?? str(item, "File.path")
      return path === "" ? [] : [{ path, name: str(item, "File.paramname"), mime: str(item, "File.mimetype") }]
    })
    const missing = (path: string) => {
      report.row(table.file_missing, origin, path)
      return "the file it sends is missing"
    }
    if (sent.length === 1 && sent[0]!.name === "" && args.length === 0) {
      // Файл без имени поля — тело целиком.
      const [{ path, mime }] = sent as [(typeof sent)[number]]
      const bytes = neighbours.read(path)
      if (bytes === undefined) return { disabled: missing(path) }
      const content = utf8Of(bytes)
      const contentType = type || mime || typeOfFile(path)
      const read = content === undefined ? undefined : bodyOf(literal(content), contentType)
      return {
        body: read ?? {
          kind: "opaque",
          contentType,
          bytes: bytes.length,
          file: this.files.add(path, contentType, bytes),
        },
      }
    }
    if (sent.length > 0 || flag(element.props, "HTTPSampler.DO_MULTIPART_POST")) {
      let disabled: string | undefined
      const parts: FormPart[] = args.map(({ name, value }) => ({ name, value }))
      for (const { path, name, mime } of sent) {
        const bytes = neighbours.read(path)
        if (bytes === undefined) disabled = missing(path)
        parts.push(
          bytes === undefined
            ? { name, value: [] }
            : { name, file: this.files.add(path, mime || typeOfFile(path), bytes) },
        )
      }
      return { body: { kind: "multipart", parts }, ...(disabled === undefined ? {} : { disabled }) }
    }
    // Аргументы без имён JMeter склеивает в тело.
    if (isRaw || (args.length > 0 && args.every(({ name }) => name === ""))) {
      const value = joined(args.flatMap((item) => item.value))
      const read = bodyOf(value, type || "text/plain")
      return read === undefined ? {} : { body: read }
    }
    return args.length === 0 ? {} : { body: { kind: "form", fields: args.map(({ name, value }) => ({ name, value })) } }
  }

  // ---- Ответ ----

  private extracts(scope: Scope): readonly SourceExtract[] {
    return scope.extractors.flatMap((element) =>
      this.extractors(element).map(({ name, from, match, fallback }) => ({
        name: this.variable(name, scope.owner),
        from,
        ...(match === undefined ? {} : { match }),
        ...(fallback === "" ? {} : { fallback }),
        origin: this.at(element),
        element: `${element.kind} ${name}`,
      })),
    )
  }

  private extractors({ kind, props }: Element): readonly Extracted[] {
    const other = (capability: CapabilityId, detail: Readonly<Record<string, unknown>>): Extract => ({
      kind: "other",
      capability,
      detail,
    })
    /** Номер совпадения: пусто и 1 — первое, 0 — случайное, -1 — все. */
    const matched = (number: string, from: Extract): Pick<Extracted, "from" | "match"> => {
      const wanted = number.trim() === "" ? 1 : numberOf(number)
      if (wanted === undefined || wanted === 1) return { from }
      return { from, match: wanted === 0 ? "random" : wanted < 0 ? "all" : wanted - 1 }
    }
    const isElsewhere =
      !/^(?:|all|parent)$/u.test(str(props, "Sample.scope")) ||
      /^(?:code|message|request_headers)$/u.test(str(props, "RegexExtractor.useHeaders"))
    const where = str(props, "RegexExtractor.useHeaders") || str(props, "BoundaryExtractor.useHeaders")
    const context =
      where === "true" ? { context: "$response.headers" } : where === "URL" ? { context: "$response.url" } : {}
    const read = (): readonly Extracted[] => {
      switch (kind) {
        case "JSONPostProcessor": {
          const list = (key: string) =>
            str(props, `JSONPostProcessor.${key}`)
              .split(";")
              .map((item) => item.trim())
          const [paths, numbers, fallbacks] = [list("jsonPathExprs"), list("match_numbers"), list("defaultValues")]
          return list("referenceNames").map((name, index) => {
            const path = paths[index] ?? ""
            const number = numbers[index] ?? ""
            const isFirst = number === "" || number === "1"
            // Первое совпадение `$.items[*].id` — нулевой элемент.
            const pointer = pointerOfJsonPath(isFirst ? path.replaceAll("[*]", "[0]") : path)
            return {
              name,
              fallback: fallbacks[index] ?? "",
              ...matched(
                number,
                pointer === undefined || !isFirst ? other("extract_jsonpath", { path }) : { kind: "json", pointer },
              ),
            }
          })
        }
        case "JMESPathExtractor": {
          const path = str(props, "JMESExtractor.jmesPathExpr")
          const pointer = /^[\w.[\]]+$/u.test(path) ? pointerOfJsonPath(path) : undefined
          return [
            {
              name: str(props, "JMESExtractor.referenceName"),
              fallback: str(props, "JMESExtractor.defaultValue"),
              ...matched(
                str(props, "JMESExtractor.matchNumber"),
                pointer === undefined ? other("extract_jmespath", { path }) : { kind: "json", pointer },
              ),
            },
          ]
        }
        case "RegexExtractor": {
          const group = /^\$(\d+)\$$/u.exec(str(props, "RegexExtractor.template"))?.[1]
          const detail = {
            pattern: str(props, "RegexExtractor.regex"),
            group: Number(group ?? 1),
            template: str(props, "RegexExtractor.template"),
            ...context,
          }
          return [
            {
              name: str(props, "RegexExtractor.refname"),
              fallback: str(props, "RegexExtractor.default"),
              ...matched(str(props, "RegexExtractor.match_number"), other("extract_regex", detail)),
            },
          ]
        }
        case "BoundaryExtractor":
          return [
            {
              name: str(props, "BoundaryExtractor.refname"),
              fallback: str(props, "BoundaryExtractor.default"),
              ...matched(
                str(props, "BoundaryExtractor.match_number"),
                other("extract_boundary", {
                  left: str(props, "BoundaryExtractor.lboundary"),
                  right: str(props, "BoundaryExtractor.rboundary"),
                  ...context,
                }),
              ),
            },
          ]
        case "HtmlExtractor": {
          const [css, attribute] = [str(props, "HtmlExtractor.expr"), str(props, "HtmlExtractor.attribute")]
          const selector = xpathOfCss(css, attribute)
          return [
            {
              name: str(props, "HtmlExtractor.refname"),
              fallback: str(props, "HtmlExtractor.default"),
              ...matched(
                str(props, "HtmlExtractor.match_number"),
                selector === undefined
                  ? other("extract_css", { selector: css, attribute })
                  : { kind: "xpath", selector },
              ),
            },
          ]
        }
        default: {
          const prefix = kind === "XPath2Extractor" ? "XPathExtractor2" : "XPathExtractor"
          return [
            {
              name: str(props, `${prefix}.refname`),
              fallback: str(props, `${prefix}.default`),
              ...matched(str(props, `${prefix}.matchNumber`).replace("-1", "1"), {
                kind: "xpath",
                selector: str(props, `${prefix}.xpathQuery`),
              }),
            },
          ]
        }
      }
    }
    return read()
      .filter(({ name }) => name !== "")
      .map((item) =>
        isElsewhere ? { ...item, from: other("check_scope", { scope: str(props, "Sample.scope") }) } : item,
      )
  }

  private checks(
    scope: Scope,
    sampler: Element,
  ): Readonly<{ statuses: readonly number[]; checks: readonly SourceCheck[] }> {
    let statuses: readonly number[] = []
    const checks: SourceCheck[] = []
    for (const element of scope.assertions) {
      const { props, kind } = element
      const add = (check: Check, text: string) =>
        checks.push({ check, soft: false, origin: this.at(element), element: `${kind} "${element.name}": ${text}` })
      const other = (capability: CapabilityId, detail: Readonly<Record<string, unknown>>, text: string) =>
        add({ kind: "other", capability, detail }, text)
      const known = (text: string) => this.settled(this.value(text, scope, sampler)) ?? text
      if (/^(?:children|variable)$/u.test(str(props, "Assertion.scope"))) {
        other("check_scope", { scope: str(props, "Assertion.scope") }, str(props, "Assertion.scope"))
        continue
      }
      switch (kind) {
        case "ResponseAssertion": {
          // `Asserion` — опечатка самого JMeter.
          const list = [...texts(props, "Asserion.test_strings"), ...texts(props, "Assertion.test_strings")].map(known)
          const type = numberOf(str(props, "Assertion.test_type")) ?? 0
          const field = str(props, "Assertion.test_field")
          const isPlain = (type & 24) !== 0 || list.every((item) => !/[\\^$.|?*+()[\]{}]/u.test(item))
          const codes = list.map(numberOf)
          const label = list.join(", ")
          if (list.length === 0) break
          if (/response_code$/u.test(field)) {
            if ((type & 4) !== 0) other("check_negate", { statuses: list }, label)
            else if (codes.every((code): code is number => code !== undefined && code >= 100 && code <= 599))
              statuses = codes
            else other("status_range", { pattern: list }, label)
          } else if (!/response_data$|response_data_as_document$/u.test(field))
            other(
              "check_condition",
              {
                field,
                strings: (type & 4) === 0 && (type & 32) === 0 ? list : undefined,
                match: isPlain && (type & 9) === 0 ? "text" : (type & 1) === 0 ? "search" : "full",
              },
              `${field} ${label}`,
            )
          else if ((type & 4) !== 0 || ((type & 32) !== 0 && list.length > 1))
            other(
              "check_negate",
              {
                strings: list,
                match:
                  (type & 8) !== 0
                    ? "equals"
                    : isPlain && (type & 1) === 0
                      ? "text"
                      : (type & 1) === 0
                        ? "search"
                        : "full",
                any: (type & 32) !== 0,
                not: (type & 4) !== 0,
              },
              label,
            )
          else if (isPlain && (type & 9) === 0) for (const contains of list) add({ kind: "text", contains }, contains)
          else if ((type & 8) !== 0) other("check_condition", { equals: list }, label)
          else
            for (const pattern of list)
              other("check_regex", { pattern, mode: (type & 1) === 0 ? "search" : "full" }, pattern)
          break
        }
        case "JSONPathAssertion": {
          const path = str(props, "JSON_PATH")
          const pointer = pointerOfJsonPath(path)
          const wanted = known(str(props, "EXPECTED_VALUE"))
          const isValue = flag(props, "JSONVALIDATION")
          if (
            pointer === undefined ||
            pointer === "" ||
            flag(props, "INVERT") ||
            (isValue && flag(props, "ISREGEX") && /[\\^$|?*+()[\]{}]/u.test(wanted))
          )
            other(
              flag(props, "INVERT") ? "check_negate" : "check_condition",
              { path, value: wanted },
              `${path} ${wanted}`,
            )
          else if (!isValue) add({ kind: "present", pointer }, path)
          else
            add(
              { kind: "json", pointer, expected: flag(props, "EXPECT_NULL") ? null : scalar(wanted) },
              `${path} = ${wanted}`,
            )
          break
        }
        case "DurationAssertion":
          other(
            "check_response_time",
            { maxMs: numberOf(known(str(props, "DurationAssertion.duration"))) },
            `${str(props, "DurationAssertion.duration")} ms`,
          )
          break
        case "SizeAssertion":
          other(
            "check_size",
            {
              size: numberOf(known(str(props, "SizeAssertion.size"))),
              operator: SIZE_OPERATORS[(numberOf(str(props, "SizeAssertion.operator")) ?? 1) - 1],
              field: str(props, "Assertion.test_field"),
            },
            str(props, "SizeAssertion.size"),
          )
          break
        case "MD5HexAssertion":
          other("check_hash", { md5: str(props, "MD5HexAssertion.size") }, "MD5")
          break
        case "JMESPathAssertion":
          other(
            "check_condition",
            { jmespath: str(props, "JMES_PATH"), value: str(props, "EXPECTED_VALUE") },
            str(props, "JMES_PATH"),
          )
          break
        default:
          other("check_xml", { xpath: str(props, "XPath.xpath") }, str(props, "XPath.xpath") || kind)
      }
    }
    return { statuses, checks }
  }

  // ---- Нагрузка ----

  private load(
    root: Element,
    parts: readonly Readonly<{
      index: number
      element: Element
      load: GroupLoad | undefined
      nodes: readonly Node[]
    }>[],
  ): Readonly<{ load?: Load; weights: ReadonlyMap<number, number> }> {
    const { table, report } = this.input
    const usersOf = (load: GroupLoad | undefined) => (load?.schedule.kind === "closed" ? load.schedule.users : 1)
    const all = parts.reduce((sum, { load }) => sum + usersOf(load), 0)
    const paced = parts.flatMap(({ index, element, load, nodes }) => {
      const { requests } = passOf(nodes)
      if (!element.enabled || requestsOf(nodes).length === 0) return []
      const shared = (this.throughput.get(root) ?? []).map(
        (timer) => [timer, usersOf(load) / Math.max(1, all)] as const,
      )
      const own = [element, ...this.elements(element.children)].flatMap((holder) =>
        (this.throughput.get(holder) ?? []).map((timer) => [timer, 1] as const),
      )
      const final = [...shared, ...own].reduce<GroupLoad | undefined>(
        (current, [timer, share]) =>
          throttled(timer, current, requests, share, {
            origin: this.at(timer),
            known: (text) => this.known(text),
            table,
            report,
          }),
        load,
      )
      return final === undefined ? [] : [{ index, element, load: final }]
    })
    const composed = composeLoad(
      paced.map(
        ({ element, load }): ScenarioLoad => ({
          name: element.name || "group",
          schedule: load.schedule,
          startSeconds: load.startSeconds,
          origin: this.at(element),
        }),
      ),
      "jmeter",
      table,
      report,
    )
    // Без общей нагрузки доли групп — их потоки.
    if (composed === undefined)
      return {
        weights: new Map(
          parts.map(({ index, element }) => [
            index,
            Math.max(1, numberOf(this.known(str(element.props, "ThreadGroup.num_threads"))) ?? 1),
          ]),
        ),
      }
    const weights = new Map(
      paced.flatMap(({ index }, at) =>
        (composed.weights[at] ?? 0) > 0 ? [[index, composed.weights[at]!] as const] : [],
      ),
    )
    const { load } = composed
    const isPoisson = paced.some((part) => part.load.poisson)
    return {
      weights,
      load: isPoisson && load.model.kind === "open" ? { ...load, model: { ...load.model, arrivals: "poisson" } } : load,
    }
  }
}

type Extract_ = Extract2<Node, { _tag: "Unsupported" }>
type Extract2<A, B> = A extends B ? A : never

/** `EXPECTED_VALUE` — текст; число и логическое в нём записаны как в JSON. */
function scalar(text: string): string | number | boolean | null {
  if (text === "true" || text === "false") return text === "true"
  if (text === "null") return null
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(text) ? Number(text) : text
}
