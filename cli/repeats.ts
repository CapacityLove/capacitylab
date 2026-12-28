/**
 * Warnings about GET/HEAD steps whose URL repeats across iterations: a CDN or reverse proxy may
 * answer them, and the run then measures the cache instead of the backend. Pure functions over a
 * parsed LOAD/ folder; `check`, `compile` and `run` print the result. Warnings never fail a command.
 */
import { roleEntries } from "../shared/plan-roles.js"
import { userSides } from "../shared/program/user-care.js"
import { Result } from "effect"
import {
  parameterItems,
  parseReplacementValue,
  parseTemplatePart,
  stepValueReferences,
  type BusinessOperationStep,
  type DataGenerator,
  type ValueReference,
  type WorkflowNode,
  pointerKey,
} from "./contracts/index.js"
import { allNodes } from "../shared/workflow-nodes.js"
import type { ParsedLoadFolder } from "./folder.js"
import type { LoadPlan } from "../shared/load-plan.js"
import { plannedTicks } from "../shared/segments.js"

/** The most iterations the sequential-row combination count walks. */
const MAX_COMBINATION_SCAN = 1_000_000

/** Fewer distinct URLs than this, drawn only from LOAD/data rows, is a small pool. */
export const SMALL_POOL_URLS = 100

export type RepeatWarning = Readonly<{
  workflow: string
  step: string
  method: string
  path: string
  kind: "same_request" | "same_url" | "small_pool"
  /** small_pool: the most distinct URLs the step can send, and the data files they come from. */
  urls?: number
  data?: readonly string[]
}>

export type Inputs = Readonly<Record<string, DataGenerator>>
type Rows = ParsedLoadFolder["parsedData"]
type RowSource = Readonly<{
  kind: "row"
  input: string
  data: string
  order: "random" | "sequential" | "once" | "shuffle"
  pointer: string
}>
/** Where one value comes from: unchanged, a column of a LOAD/data row input, or anything else that changes. */
type Source = Readonly<{ kind: "constant" }> | RowSource | Readonly<{ kind: "varies" }>

/** The engine keeps a whole table in each iteration that reads it. */
const ROW_ALL_MAX = 1000
const CACHEABLE = new Set(["GET", "HEAD"])
const URL_PARTS = new Set(["path", "query", "querystring"])
/** Shared caches do not answer requests that carry these (RFC 9111 §3.5; per-user cookies). */
const PER_USER = (parameter: BusinessOperationStep["parameters"][number]) =>
  parameter.in === "cookie" || (parameter.in === "header" && parameter.name.toLowerCase() === "authorization")

/**
 * The sources of one reference. An input without a generator here (a call or goto argument, a
 * foreach item) counts as changing: its value comes from the caller, not from this workflow.
 */
function referenceSources(reference: ValueReference, inputs: Inputs, seen: ReadonlySet<string>): Source[] {
  if (reference.kind !== "input") return [{ kind: "varies" }]
  const generator = inputs[reference.name]
  if (generator === undefined || seen.has(reference.name)) return [{ kind: "varies" }]
  switch (generator.kind) {
    case "secret":
      return [{ kind: "constant" }]
    case "row":
      // The rows of a secret table come with the run.
      if (generator.secretTable !== undefined) return [{ kind: "varies" }]
      return [
        {
          kind: "row",
          input: reference.name,
          data: generator.data,
          order: generator.order,
          pointer: reference.pointer,
        },
      ]
    case "template": {
      const inner = new Set([...seen, reference.name])
      return generator.parts.flatMap((part): Source[] => {
        const parsed = parseTemplatePart(part)
        if (Result.isFailure(parsed)) return [{ kind: "varies" }]
        return parsed.success.kind === "literal"
          ? [{ kind: "constant" }]
          : referenceSources(parsed.success, inputs, inner)
      })
    }
    case "uuid":
    case "iteration":
    case "user":
    case "userIteration":
    case "naughty":
    case "pick":
    case "take":
    case "peek":
    case "size":
    case "get":
    case "counter":
    case "bytes":
    case "pkce":
    case "totp":
    case "fake":
      return [{ kind: "varies" }]
    case "string":
      return [{ kind: generator.length === 0 ? "constant" : "varies" }]
    case "choice":
      return [{ kind: typeof generator.values === "string" || generator.values.length > 1 ? "varies" : "constant" }]
    case "setup":
      return [generator.pick === true ? { kind: "varies" } : { kind: "constant" }]
    case "random":
      return [generator.min === generator.max ? { kind: "constant" } : { kind: "varies" }]
    case "date": {
      // A calendar date with one day offset is the same in every iteration of a day.
      const from = generator.from ?? 0
      const sameDay = (generator.format ?? "date") === "date" && (generator.to ?? from) === from
      return [sameDay ? { kind: "constant" } : { kind: "varies" }]
    }
  }
}

function valueSources(value: Parameters<typeof parseReplacementValue>[0], inputs: Inputs): Source[] {
  const parsed = parseReplacementValue(value)
  if (Result.isFailure(parsed) || parsed.success.kind === "template") return [{ kind: "varies" }]
  const references = stepValueReferences(parsed.success)
  return references.length === 0
    ? [{ kind: "constant" }]
    : references.flatMap((reference) => referenceSources(reference, inputs, new Set()))
}

/** The value a JSON Pointer such as `/product_id` reads from one row; the whole row for `""`. */
function cell(row: Rows[string][number], pointer: string, index: number): string {
  if (pointer === "") return `#${index}`
  const column = pointerKey(pointer.slice(1))
  return JSON.stringify(row[column] ?? null)
}

/** The columns each row input contributes, as one key per row. */
function rowKeys(
  sources: readonly RowSource[],
  rows: Rows,
): Map<string, Readonly<{ source: RowSource; keys: string[] }>> {
  const pointers = new Map<string, { source: RowSource; pointers: Set<string> }>()
  for (const source of sources) {
    const entry = pointers.get(source.input) ?? { source, pointers: new Set<string>() }
    entry.pointers.add(source.pointer)
    pointers.set(source.input, entry)
  }
  return new Map(
    [...pointers].map(([input, { source, pointers: used }]) => [
      input,
      {
        source,
        keys: (rows[source.data] ?? []).map((row, index) => [...used].map((p) => cell(row, p, index)).join("\u0000")),
      },
    ]),
  )
}

/**
 * How many distinct URLs row inputs can produce, stopping once it reaches SMALL_POOL_URLS.
 * Random inputs are independent; sequential inputs share the iteration index and move together.
 */
function distinctUrls(sources: readonly RowSource[], rows: Rows): number {
  let total = 1
  const sequential: string[][] = []
  for (const { source, keys } of rowKeys(sources, rows).values()) {
    if (keys.length === 0) return Number.POSITIVE_INFINITY
    if (source.order === "random") total *= new Set(keys).size
    else sequential.push(keys)
  }
  if (sequential.length > 0) {
    const seen = new Set<string>()
    // Every combination appears within lcm(row counts) iterations; enough distinct ones end the count.
    const period = sequential.reduce((lcm, keys) => (lcm * keys.length) / gcd(lcm, keys.length), 1)
    for (let i = 0; i < Math.min(period, MAX_COMBINATION_SCAN) && seen.size * total < SMALL_POOL_URLS; i++)
      seen.add(sequential.map((keys) => keys[i % keys.length]).join("\u0001"))
    total *= seen.size
  }
  return total
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))

function stepWarning(
  workflow: string,
  step: BusinessOperationStep,
  inputs: Inputs,
  operation: Readonly<{ method: string; path: string }>,
  rows: Rows,
): RepeatWarning | undefined {
  const method = operation.method.toUpperCase()
  if (!CACHEABLE.has(method)) return undefined
  const base = { workflow, step: step.stepId, method, path: operation.path }
  const changes = (parameter: BusinessOperationStep["parameters"][number]) =>
    parameterItems(parameter.value)
      .flatMap((item) => valueSources(item, inputs))
      .filter((source) => source.kind !== "constant")
  const urlChanges = step.parameters.filter((p) => URL_PARTS.has(p.in)).flatMap(changes)
  if (urlChanges.length === 0) {
    const others = step.parameters.filter((p) => !URL_PARTS.has(p.in) && changes(p).length > 0)
    if (others.some(PER_USER)) return undefined
    return { ...base, kind: others.length > 0 ? "same_url" : "same_request" }
  }
  const rowSources = urlChanges.filter((source): source is RowSource => source.kind === "row")
  if (rowSources.length !== urlChanges.length) return undefined
  const urls = distinctUrls(rowSources, rows)
  return urls < SMALL_POOL_URLS
    ? { ...base, kind: "small_pool", urls, data: [...new Set(rowSources.map((source) => source.data))] }
    : undefined
}

type Program = NonNullable<ParsedLoadFolder["workload"]["businessOperations"][number]["program"]>

/**
 * The workflows a structured program can run, from its entry through calls and actions that go to
 * a workflow, with the input names each receives as arguments. The program carries every workflow
 * of the document as a library; the others never run.
 */
function reachableWorkflows(program: Program): Map<string, Set<string>> {
  const reached = new Map<string, Set<string>>([[program.entry, new Set()]])
  const queue = [program.entry]
  const reach = (workflowId: string, argumentNames: readonly string[]) => {
    const names = reached.get(workflowId)
    if (names === undefined) {
      reached.set(workflowId, new Set(argumentNames))
      queue.push(workflowId)
    } else for (const name of argumentNames) names.add(name)
  }
  for (let workflowId = queue.shift(); workflowId !== undefined; workflowId = queue.shift()) {
    for (const node of allNodes<WorkflowNode>(program.workflows[workflowId]?.steps ?? [])) {
      for (const action of [...node.controls.onSuccess, ...node.controls.onFailure])
        if ("target" in action && action.target.kind === "workflow")
          reach(action.target.workflowId, Object.keys(action.target.arguments))
      if (node.kind === "call") reach(node.workflowId, Object.keys(node.arguments))
    }
  }
  return reached
}

/** One workflow of the load with the inputs it generates itself. */
export type LoadedWorkflow = Readonly<{
  /** The mix workflow that runs it: its own id, or its caller's. */
  root: string
  id: string
  inputs: Inputs
  steps: readonly BusinessOperationStep[]
  nodes: readonly WorkflowNode[]
}>

/** The workflows the load runs: those of the mix and the ones they call or go to, each once. */
export function loadedWorkflows(workload: ParsedLoadFolder["workload"]): readonly LoadedWorkflow[] {
  // A workflow is listed once: a library called from several roots gives one set of warnings.
  const listed = new Map<string, LoadedWorkflow>()
  for (const business of workload.businessOperations) {
    // Only mix workflows are scheduled; the others run only when one of them calls them.
    if ((workload.mix[business.id] ?? 0) <= 0) continue
    const root = business.id as string
    const { program } = business
    if (program === undefined) {
      if (!listed.has(root))
        listed.set(root, { root, id: root, inputs: business.inputs, steps: business.steps, nodes: [] })
      continue
    }
    for (const [id, argumentNames] of reachableWorkflows(program)) {
      const definition = program.workflows[id]
      if (definition === undefined || listed.has(id)) continue
      const nodes = allNodes<WorkflowNode>(definition.steps)
      listed.set(id, {
        root,
        id,
        // A workflow sees its own generators; an argument from a caller replaces a generator of that name.
        inputs: Object.fromEntries(Object.entries(definition.inputs).filter(([name]) => !argumentNames.has(name))),
        steps: nodes.flatMap((node) => (node.kind === "request" ? [node.request] : [])),
        nodes,
      })
    }
  }
  return [...listed.values()]
}

export function repeatWarnings(folder: Pick<ParsedLoadFolder, "workload" | "parsedData">): RepeatWarning[] {
  const operations = new Map(folder.workload.operations.map((operation) => [operation.id as string, operation]))
  return loadedWorkflows(folder.workload).flatMap(({ id, steps, inputs }) =>
    steps.flatMap((step) => {
      const operation = operations.get(step.operationId)
      // A WebSocket handshake and a GET event feed open the same URL by design: no cache answers them.
      if (
        operation === undefined ||
        step.websocket !== undefined ||
        step.grpc !== undefined ||
        (step.stream !== undefined && operation.method.toUpperCase() === "GET")
      )
        return []
      const warning = stepWarning(id, step, inputs, operation, folder.parsedData)
      return warning === undefined ? [] : [warning]
    }),
  )
}

const ADVICE =
  "take a path or query value from an input that changes: a LOAD/data row, uuid, iteration, random, date or pick"

export const repeatPlace = ({ workflow, step, method, path }: RepeatWarning): string =>
  `${workflow}.${step} ${method} ${path}`

export function describeRepeat(warning: RepeatWarning): string {
  switch (warning.kind) {
    case "same_request":
      return `the same request every iteration; ${ADVICE}`
    case "same_url":
      return `the same URL every iteration, only headers change, and a shared cache keyed by the URL ignores them; ${ADVICE}`
    case "small_pool":
      return `at most ${warning.urls} distinct URLs (from ${(warning.data ?? []).join(", ")}); use a column with more distinct values, add rows or ${ADVICE}`
  }
}

/** The printed block, or undefined without warnings. */
export function formatRepeatWarnings(warnings: readonly RepeatWarning[]): string | undefined {
  if (warnings.length === 0) return undefined
  return [
    "warnings: these GET/HEAD steps repeat their URL, so a CDN or proxy cache may answer them and the run measure the cache, not the backend:",
    ...warnings.map((warning) => `  - ${repeatPlace(warning)}: ${describeRepeat(warning)}`),
  ].join("\n")
}

/**
 * `sequential` tables shorter than the plan: the engine starts them over, so a row meant for one iteration comes back.
 * One line per input, from the plan that starts the most iterations.
 */
export function shortTableWarnings(plans: ReadonlyArray<LoadPlan>): string[] {
  const worst = new Map<string, { iterations: number; line: string }>()
  for (const plan of plans)
    for (const workflow of plan.workflows) {
      if (workflow.arrivals.kind === "once") continue
      const iterations = plannedTicks(workflow) * (workflow.room?.size ?? 1)
      const { program } = workflow
      for (const { inputs } of program.program === undefined ? [program] : Object.values(program.program.workflows))
        for (const [name, generator] of Object.entries(inputs)) {
          if (generator.kind !== "row" || plan.secretData?.[generator.data] !== undefined) continue
          const ends = rowsEndAfter(plan, workflow, generator)
          if (ends !== undefined) {
            const { line, need } = ends
            const key = `${workflow.id}.${name}`
            if ((worst.get(key)?.iterations ?? 0) < need)
              worst.set(key, { iterations: need, line: `${key} (${generator.data}): ${line}` })
            continue
          }
          if (generator.order !== "sequential" || extendedRow(generator)) continue
          const rows = tableRows(plan, generator.data, undefined)
          const key = `${workflow.id}.${name}`
          if (rows >= iterations || (worst.get(key)?.iterations ?? 0) >= iterations) continue
          const line = `${key} reads ${rows} rows of ${generator.data} in order, and the plan starts ${iterations} iterations: rows repeat from the ${rows + 1}th on. Add rows if each must be used once`
          worst.set(key, { iterations, line })
        }
    }
  return [...worst.values()].map(({ line }) => line)
}

type RowGenerator = Extract<Inputs[string], { kind: "row" }>
const extendedRow = (row: RowGenerator): boolean =>
  [row.onExhausted, row.scope, row.block, row.count, row.all, row.groupBy, row.weight].some(
    (field) => field !== undefined,
  )

/** A table that ends before the plan does: how many rows the plan needs and, in the open model, when the rows end. */
function rowsEndAfter(plan: LoadPlan, workflow: LoadPlan["workflows"][number], row: RowGenerator) {
  const atEnd = row.onExhausted ?? (row.order === "once" ? "stop" : "repeat")
  if (atEnd === "repeat" || row.order === "random" || row.scope === "user" || row.all === true) return undefined
  const rows = tableRows(plan, row.data, row.groupBy)
  const each = (row.count ?? 1) * (workflow.room?.size ?? 1)
  const need = plannedTicks(workflow) * each
  if (need <= rows) return undefined
  const outcome = atEnd === "stop" ? "The run ends" : "Later iterations are skipped"
  const line = `${rows.toLocaleString("en-US")} rows, the plan needs ${need.toLocaleString("en-US")}`
  if (workflow.arrivals.kind !== "open") return { need, line: `${line} at most. ${outcome} when they run out` }
  let left = Math.floor(rows / each)
  for (const phase of workflow.phases) {
    const [from, to, seconds] = [phase.startRateMilli / 1000, phase.rateMilli / 1000, phase.durationSeconds]
    const ticks = ((from + to) / 2) * seconds
    if (ticks < left) {
      left -= ticks
      continue
    }
    // rate(t) = from + (to − from)·t/seconds: solve its integral for `left`.
    const slope = (to - from) / seconds
    const after = slope === 0 ? left / from : (Math.sqrt(from * from + 2 * slope * left) - from) / slope
    return { need, line: `${line}. ${outcome} after about ${Math.round(phase.startsAfterSeconds + after)}s` }
  }
  return { need, line: `${line}. ${outcome} when they run out` }
}

/** Rows a table deals: its rows, or its groups. */
export const rowUnits = (
  table: ReadonlyArray<Readonly<Record<string, unknown>>>,
  groupBy: string | undefined,
): number =>
  groupBy === undefined ? table.length : new Set(table.map((row) => JSON.stringify(row[groupBy] ?? null))).size

/** The same for a table of the plan. The groups of a table outside it are not counted: at most one a row. */
const tableRows = (plan: LoadPlan, name: string, groupBy: string | undefined): number =>
  plan.dataFiles?.[name]?.rows ?? rowUnits(plan.data?.[name] ?? [], groupBy)

/** Why a `row` input cannot work in this plan: too few rows for its lists or its users, no users at all. */
export function rowRefusal(plan: LoadPlan): string | undefined {
  // Подготовка берёт строки тех же людей, что и её workflow.
  const sides = plan.workflows.flatMap((load) => userSides({ workflows: [load] }).map((side) => ({ ...load, ...side })))
  for (const entry of [...plan.workflows, ...sides, ...roleEntries(plan)]) {
    const load = "arrivals" in entry ? (entry as LoadPlan["workflows"][number]) : undefined
    const { program } = entry
    for (const { inputs } of program.program === undefined ? [program] : Object.values(program.program.workflows))
      for (const [name, row] of Object.entries(inputs)) {
        const refuse = (why: string) => `Input \`${name}\` of workflow "${entry.id}": ${why}`
        if (
          row.kind === "counter" &&
          row.scope === "user" &&
          load?.arrivals.kind !== "closed" &&
          load?.arrivals.kind !== "once"
        )
          return refuse("`scope: user` counts each user's iterations, and only the closed model has users")
        if (row.kind !== "row" || !extendedRow(row)) continue
        if (row.scope === "user" && load?.arrivals.kind !== "closed" && load?.arrivals.kind !== "once")
          return refuse(
            "`scope: user` gives a row to each user, and only the closed model has users: use `model: {kind: closed}`",
          )
        if (row.scope === "user" && (load?.user?.returning ?? 1) < 1)
          return refuse("`scope: user` needs users who always return: drop `returning` below 1")
        // The rows of a secret table come with the run: the engine counts them against its users.
        if (plan.secretData?.[row.data] !== undefined) continue
        const table = plan.data?.[row.data] ?? []
        const outside = plan.dataFiles?.[row.data]
        const absent = [row.groupBy, row.weight].find(
          (column) => column !== undefined && outside?.columns.some(({ name }) => name === column) === false,
        )
        if (absent !== undefined) return refuse(`data \`${row.data}\` has no column \`${absent}\``)
        if (
          outside === undefined &&
          row.groupBy !== undefined &&
          !table.some((line) => Object.hasOwn(line, row.groupBy!))
        )
          return refuse(`data \`${row.data}\` has no column \`${row.groupBy}\` to group by`)
        const rows = tableRows(plan, row.data, row.groupBy)
        const { weight } = row
        // The weights of a table outside the plan are checked by the engine when it reads the file.
        if (weight !== undefined && outside === undefined) {
          const weights = table.map((line) => {
            const value = line[weight]
            return value === "" || (typeof value !== "string" && typeof value !== "number") ? Number.NaN : Number(value)
          })
          const wrong = weights.findIndex((value) => !(value >= 0 && value <= 1e15))
          if (wrong >= 0)
            return refuse(`row ${wrong + 1} of \`${row.data}\`: \`${weight}\` must be a number, 0 or more`)
          const alive = weights.filter((value) => value > 0).length
          if (alive === 0) return refuse(`every \`${weight}\` of \`${row.data}\` is 0: no row can come up`)
          if ((row.count ?? 1) > alive)
            return refuse(`count ${row.count} is more than the ${alive} rows of \`${row.data}\` with a weight`)
        }
        if (row.all === true && rows > ROW_ALL_MAX)
          return refuse(`\`all\` takes a table of at most ${ROW_ALL_MAX} rows, and \`${row.data}\` has ${rows}`)
        if ((row.count ?? 1) > rows)
          return refuse(`count ${row.count} is more than the ${rows} rows of \`${row.data}\``)
        if (row.scope !== "user") continue
        if (load === undefined || load.arrivals.kind === "once") continue
        const need = load.maxInFlight * (row.block ?? 1) * (row.count ?? 1)
        if (need > rows)
          return refuse(
            `${load.maxInFlight} users need ${need} rows of \`${row.data}\`, and it has ${rows}: two users would share one`,
          )
      }
  }
  return undefined
}

/** How long a table lasts for each input that reads it, for `check --data`. */
export function rowsLast(plan: LoadPlan, data: string): string[] {
  return plan.workflows.flatMap((workflow) => {
    const { program } = workflow
    return (program.program === undefined ? [program] : Object.values(program.program.workflows)).flatMap(
      ({ inputs }) =>
        Object.entries(inputs).flatMap(([name, row]) => {
          if (row.kind !== "row" || row.data !== data) return []
          const at = `${workflow.id}.${name} (order: ${row.order})`
          const ends = rowsEndAfter(plan, workflow, row)
          if (ends !== undefined) return [`${at}: ${ends.line}`]
          if (row.all === true) return [`${at}: the whole table`]
          if (row.skew !== undefined) return [`${at}: the first rows of the file come up most often`]
          if (row.weight !== undefined) return [`${at}: as often as \`${row.weight}\` says`]
          if (row.scope === "user") return [`${at}: ${row.block ?? 1} for each user`]
          const each = (row.count ?? 1) * (workflow.room?.size ?? 1)
          const rounds = (plannedTicks(workflow) * each) / tableRows(plan, data, row.groupBy)
          return [
            rounds <= 1 && row.order !== "random"
              ? `${at}: enough for the plan`
              : `${at}: each row about ${rounds < 10 ? rounds.toFixed(1) : Math.round(rounds)} times`,
          ]
        }),
    )
  })
}
