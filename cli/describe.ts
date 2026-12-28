/**
 * `describe` (6.29): a compiled plan told in words, for a person who does not know Arazzo. Pure: the description is
 * data (`--json`), and the text, Markdown and HTML forms print that data. Rates are always two numbers: iterations and
 * requests; requests of an iteration are a range when it has branches, loops or retries.
 */
import { Predicate, Result } from "effect"
import {
  parseStepValue,
  stepValueReferences,
  type Json,
  type ValueReference,
} from "../shared/program/business-expressions.js"
import type { DataGenerator } from "../shared/program/program.js"
import type { LoadPlan, PlanProgram, PlanWorkflow, ProgramNode } from "../shared/load-plan.js"
import { phaseIterations } from "../shared/engine-load.js"
import { setupEntries, teardownEntries } from "../shared/plan-roles.js"
import { nodeExecutions } from "../shared/workflow-nodes.js"
import type { DisabledPart } from "./arazzo/disabled.js"
import { secretKind } from "./import/secrets.js"

export type Range = Readonly<{ min: number; max: number }>
export type DescribedStep = Readonly<{
  id: string
  /** Nesting: 0 for a step of the workflow itself. */
  depth: number
  /** What the step does, in one phrase: `POST /login`, `pause 1-3 s`, `one of 2 branches, at random`. */
  does: string
  /** Where the values it sends come from. */
  sends: readonly string[]
  /** What makes it a success. */
  expects: readonly string[]
  /** Names it keeps from the answer. */
  takes: readonly string[]
  /** Conditions, loops, retries and jumps. */
  notes: readonly string[]
}>
export type DescribedWorkflow = Readonly<{
  id: string
  name: string
  role: "load" | "background" | "setup" | "teardown"
  /** Part of the mix, 0-1. */
  share?: number
  requests_per_iteration: Range
  pauses: number
  steps: readonly DescribedStep[]
}>
export type DescribedLoad = Readonly<{
  /** Iterations/s at the start and at the end of each phase. */
  rates: readonly number[]
  duration_s: number
  peak: Readonly<{ iterations_per_s: number; requests_per_s: Range }>
  /** Of the whole run; absent when only the run decides (a search, a closed model gives `at_most`). */
  iterations?: number
  requests?: Range
  at_most?: true
  users?: number
  search?: Readonly<{ from_per_s: number; to_per_s: number }>
}>
export type Description = Readonly<{
  title: string
  /** The profile, or how the load was given. */
  load_name: string
  workflows: readonly DescribedWorkflow[]
  load: DescribedLoad
  switched_off: readonly DisabledPart[]
  /** Items of the import report that still wait for a decision. */
  import_open?: number
  /** Credits; null when nobody asked the service. */
  price_credits: number | null
}>

const add = (a: Range, b: Range): Range => ({ min: a.min + b.min, max: a.max + b.max })
const times = (a: Range, k: number): Range => ({ min: a.min * k, max: a.max * k })
const NONE: Range = { min: 0, max: 0 }
const quantity = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

const HIDDEN = "(hidden: looks like a secret)"
const VALUE_CHARS = 40
/** A value written in the scenario; what the secret detector of import knows is not shown. */
function literalText(name: string, value: Json, at: "query" | "header" | "cookie" | "path" | "json"): string {
  const text = Predicate.isString(value) ? value : JSON.stringify(value)
  if (secretKind(name, text, at) !== undefined) return HIDDEN
  return text.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS)}…` : text
}

/** The path with the values of its query and its segments hidden when they look like secrets. */
function shownPath(path: string): string {
  const [route = "", query] = path.split("?", 2)
  const segments = route
    .split("/")
    .map((segment) => (secretKind("", segment, "path") === undefined ? segment : HIDDEN))
    .join("/")
  if (query === undefined) return segments
  const pairs = [...new URLSearchParams(query)].map(([name, value]) => `${name}=${literalText(name, value, "query")}`)
  return `${segments}?${pairs.join("&")}`
}

type Inputs = Readonly<Record<string, DataGenerator>>

/** An input of the workflow in words. */
function inputText(name: string, pointer: string, inputs: Inputs): string {
  const input = Object.hasOwn(inputs, name) ? inputs[name] : undefined
  const field = pointer.replace(/^\//u, "")
  switch (input?.kind) {
    case "row":
      return `${field === "" ? "a row" : field} of data ${input.data}`
    case "secret":
      return `secret ${input.name}`
    case "uuid":
      return "a new UUID"
    case "iteration":
      return "the iteration number"
    case "user":
      return "the user's number"
    case "userIteration":
      return "the user's iteration number"
    case "random":
      return `a random number ${input.min}-${input.max}`
    case "date":
      return "a date"
    case "counter":
      return "a counter"
    case "string":
      return "a random text"
    case "bytes":
      return `${quantity(input.size, "random byte")}`
    case "choice":
      return typeof input.values === "string"
        ? `a value of ${input.values.replace(/^\$steps\./u, "").replace(".outputs.", ".")}`
        : `one of ${quantity(input.values.length, "value")}`
    case "pick":
      return `a random item of ${input.from.replace(/^\$steps\./u, "").replace(".outputs.", ".")}`
    case "pkce":
      return `${field === "" ? "values" : `the ${field}`} of a sign-in with a code`
    case "totp":
      return "a one-time code"
    case "fake":
      return `a made-up ${input.type.replaceAll("_", " ")}`
    case "naughty":
      return "an awkward string"
    case "take":
    case "peek":
      return `the next value of queue ${input.store}`
    case "get":
      return `a value of map ${input.store}`
    case "size":
      return `the number of values in ${input.store}`
    case "setup":
      return `${input.from.replace(/^\$steps\./u, "").replace(".outputs.", ".")} of the setup`
    case "template":
      return `a text built from ${quantity(input.parts.length, "part")}`
    case undefined:
      return `input ${name}`
  }
}

function referenceText(reference: ValueReference, inputs: Inputs): string {
  switch (reference.kind) {
    case "input":
      return inputText(reference.name, reference.pointer, inputs)
    case "step_output":
      return `${reference.output} of step ${reference.stepId}`
    case "workflow_output":
      return `${reference.output} of workflow ${reference.workflowId}`
    case "outcome":
      return reference.stepId === "" ? "whether the iteration failed" : `the outcome of step ${reference.stepId}`
    case "room":
      return reference.what === "step"
        ? `${reference.output} of step ${reference.stepId} of the room`
        : `the room's ${reference.what}`
    case "user":
      return `the user's ${reference.name}`
    case "run":
      return `$${reference.what}`
  }
}

/** Where a value comes from; undefined for a value written in the scenario. */
function sourceText(value: Json, inputs: Inputs): string | undefined {
  const parsed = parseStepValue(value)
  if (Result.isFailure(parsed)) return undefined
  const references = [...new Set(stepValueReferences(parsed.success).map((one) => referenceText(one, inputs)))]
  if (references.length > 0) return references.join(" and ")
  return parsed.success.kind === "call" ? "a computed value" : undefined
}

const seconds = (ms: number) => `${+(ms / 1000).toFixed(3)} s`
const spanText = (min: number, max: number) =>
  min === max ? seconds(min) : `${+(min / 1000).toFixed(3)}-${seconds(max)}`

type Operation = LoadPlan["operations"][number]
type Request = Extract<ProgramNode, { kind: "request" }>["request"]
type Criterion = Extract<ProgramNode, { kind: "request" }>["successCriteria"][number]
type Token = Extract<Criterion, { kind: "expression" }>["tokens"][number]

const operandText = (value: unknown) =>
  Predicate.isString(value)
    ? value.startsWith("$")
      ? value
      : `'${literalText("", value, "json")}'`
    : JSON.stringify(value)

/** A condition kept in postfix order, back in the order it was written. */
function conditionText(tokens: readonly Token[]): string {
  const stack: string[] = []
  for (const token of tokens) {
    if (token.kind === "reference") stack.push(token.expression)
    else if (token.kind === "literal")
      stack.push(Predicate.isString(token.value) ? `'${literalText("", token.value, "json")}'` : String(token.value))
    else if (token.op === "!") stack.push(`!(${stack.pop()})`)
    else {
      const right = stack.pop()
      const left = stack.pop()
      stack.push(
        token.op === "&&" || token.op === "||" ? `(${left} ${token.op} ${right})` : `${left} ${token.op} ${right}`,
      )
    }
  }
  return (stack[0] ?? "").replace(/^\((.*)\)$/su, "$1")
}

function criterionText(criterion: Criterion | Request["successCriteria"][number]): string {
  if ("kind" in criterion)
    return criterion.kind !== "expression"
      ? `${criterion.condition} in ${criterion.context}`
      : conditionText(criterion.tokens)
  if (criterion.op === "exists") return `${criterion.left} is there`
  if (criterion.op === "not_exists") return `${criterion.left} is not there`
  return `${criterion.left} ${criterion.op} ${operandText((criterion as { right: unknown }).right)}`
}
const criteriaText = (criteria: readonly Criterion[]) => criteria.map(criterionText).join(" and ")

function sendsOf(request: Request, operation: Operation | undefined, plan: LoadPlan, inputs: Inputs): string[] {
  const said = (name: string, value: Json, at: "query" | "header" | "cookie" | "path" | "json") =>
    `${name}: ${sourceText(value, inputs) ?? literalText(name, value, at)}`
  const body = operation?.body
  /** A pointer into the body as a person reads it: a field of a form by its name. */
  const fieldName = (pointer: string) => {
    const [index = "", ...rest] = pointer.replace(/^\//u, "").split("/")
    const form = body?.kind === "urlencoded" || body?.kind === "multipart" ? body.value[Number(index)] : undefined
    return form !== undefined ? form.name : [index, ...rest].join(".") || "the body"
  }
  return [
    ...request.parameters.map(({ in: place, name, value }) =>
      said(name, value as Json, place === "querystring" ? "query" : place),
    ),
    ...request.replacements.map(({ target, value }) => said(fieldName(target), value as Json, "json")),
    ...plan.secrets
      .filter(({ operationId }) => operationId === operation?.id)
      .map(
        ({ name, placement }) =>
          `${placement.kind === "header" ? placement.name : fieldName(placement.pointer)}: secret ${name}`,
      ),
  ]
}

function expectsOf(request: Request, operation: Operation | undefined, more: readonly Criterion[]): string[] {
  const checks = operation?.responseChecks.length ?? 0
  const own = request.checks?.length ?? 0
  const status = (criterion: object) => "left" in criterion && criterion.left === "$statusCode"
  const others = [...new Set([...request.successCriteria, ...more].filter((one) => !status(one)).map(criterionText))]
  return [
    ...(operation === undefined ? [] : [operation.expectedStatuses.join(" or ")]),
    ...others,
    ...(checks + own === 0 ? [] : [quantity(checks + own, "check of the answer", "checks of the answer")]),
  ]
}

/** What a request is besides plain HTTP. */
const kindOf = (request: Request) =>
  request.websocket !== undefined
    ? "WebSocket "
    : request.voice !== undefined
      ? "voice call "
      : request.stream !== undefined
        ? "stream "
        : ""

function requestPauses(request: Request): string[] {
  const pause = request.client?.pause
  return [
    ...(pause?.beforeMinMs === undefined ? [] : [`pause ${spanText(pause.beforeMinMs, pause.beforeMaxMs!)} before`]),
    ...(pause?.afterMinMs === undefined ? [] : [`pause ${spanText(pause.afterMinMs, pause.afterMaxMs!)} after`]),
  ]
}

const itemsOf = (text: string) => text.replace(/^\$inputs\./u, "").replace(/^\$steps\.([^.]+)\.outputs\./u, "$1.")

function controlNotes({ controls }: ProgramNode): string[] {
  const { repetition, when, blockRetry, onError, group, limit, every } = controls
  const loop = (() => {
    switch (repetition.kind) {
      case "once":
        return []
      case "foreach":
        return [`for each item of ${itemsOf(repetition.from)}, at most ${repetition.maxItems}`]
      case "times":
        return [
          repetition.times === undefined
            ? `repeats ${itemsOf(repetition.timesFrom ?? "")} times, at most ${repetition.maxItems}`
            : `repeats ${repetition.times} times`,
        ]
      case "while":
        return [
          `${repetition.test === "before" ? "repeats while" : "repeats until"} ${criteriaText(repetition.condition)}, at most ${repetition.maxItems}`,
        ]
      case "during":
        return [`repeats for ${repetition.seconds} s, at most ${repetition.maxItems}`]
    }
  })()
  const action = (when: string, one: (typeof controls.onSuccess)[number]) => {
    const condition = one.criteria.length === 0 ? "" : ` and ${criteriaText(one.criteria)}`
    const target = "target" in one ? one.target : undefined
    const to =
      target?.kind === "step"
        ? `step ${target.stepId}`
        : target?.kind === "workflow"
          ? `workflow ${target.workflowId}`
          : ""
    const does =
      one.kind === "retry"
        ? `retries${to === "" ? "" : ` through ${to}`}, at most ${quantity(one.retryLimit, "time")}`
        : one.kind === "goto"
          ? `goes to ${to}`
          : one.kind === "end"
            ? "ends the iteration"
            : one.kind === "stop"
              ? one.stop.mode === "user"
                ? "ends this user"
                : one.stop.mode === "mark"
                  ? "spoils the verdict of the run"
                  : "stops the run"
              : one.kind === "break"
                ? `leaves the loop ${to.slice(5)}`
                : `goes to the next pass of ${to.slice(5)}`
    return `${when}${condition}: ${does}`
  }
  return [
    ...(when === undefined ? [] : [`only if ${criteriaText(when)}`]),
    ...(limit === undefined
      ? []
      : [
          `at most ${quantity(limit.total, "pass", "passes")} ${limit.scope === "user" ? "for each user" : "in the whole run"}${limit.onLimit === "end" ? ", then the iteration ends" : ""}`,
        ]),
    ...(every === undefined
      ? []
      : [`at most once in ${every.ms / 1000} s${every.scope === "user" ? " for each user" : ""}`]),
    ...loop,
    ...(controls.shuffle === true ? ["its steps run in a random order"] : []),
    ...(group === undefined ? [] : [`measured as ${group}`]),
    ...(blockRetry === undefined
      ? []
      : [`on failure: the block runs again, at most ${quantity(blockRetry.times, "time")}`]),
    ...controls.onSuccess.map((one) => action("on success", one)),
    ...controls.onFailure.map((one) => action("on failure", one)),
    ...(onError === "continue" ? ["on failure: goes on"] : onError === "leave" ? ["on failure: leaves the block"] : []),
    ...(controls.beforeSeconds > 0 ? [`pause ${controls.beforeSeconds} s before`] : []),
    ...(controls.afterSeconds > 0 ? [`pause ${controls.afterSeconds} s after`] : []),
  ]
}

type Definitions = NonNullable<PlanProgram["program"]>["workflows"]

/** Requests of one iteration, when every step passes (`min`) and with all branches, loops and retries (`max`). */
function requestsOf(nodes: readonly ProgramNode[], all: Definitions, depth: number, seconds: number): Range {
  const most = nodeExecutions(nodes, seconds)
  // After a jump forward or a conditional end the rest may not run.
  let maybe = false
  return nodes.reduce<Range>((sum, node, index) => {
    const { controls } = node
    const inner: Range = (() => {
      if (node.kind === "request") return { min: 1, max: node.request.client?.retry?.maxAttempts ?? 1 }
      if (node.kind === "wait" || node.kind === "set" || node.kind === "gather" || node.kind === "stop-background")
        return NONE
      // The first pass may come due after the iteration has ended.
      if (node.kind === "background") return { min: 0, max: requestsOf(node.steps, all, depth, seconds).max }
      if (node.kind === "block") return requestsOf(node.steps, all, depth, seconds)
      if (node.kind === "call") return called(node.workflowId, all, depth, seconds)
      const branches = node.branches
        .filter(({ weight }) => weight > 0)
        .map(({ steps }) => requestsOf(steps, all, depth, seconds))
      return { min: Math.min(...branches.map(({ min }) => min)), max: Math.max(...branches.map(({ max }) => max)) }
    })()
    const { repetition } = controls
    const passes =
      repetition.kind === "once"
        ? 1
        : repetition.kind === "times" && repetition.times !== undefined
          ? repetition.times
          : 0
    const zero =
      maybe ||
      controls.when !== undefined ||
      controls.limit !== undefined ||
      controls.every !== undefined ||
      (node.kind === "request" && node.request.seats !== undefined)
    const actions = [...controls.onSuccess, ...controls.onFailure]
    const jumps = actions.reduce<Range>(
      (extra, one) =>
        "target" in one && one.target.kind === "workflow"
          ? add(extra, {
              min: 0,
              max: called(one.target.workflowId, all, depth, seconds).max * ("retryLimit" in one ? one.retryLimit : 1),
            })
          : extra,
      NONE,
    )
    if (controls.onSuccess.some((one) => one.kind === "goto" || one.kind === "end" || one.kind === "break"))
      maybe = true
    const fixed = repetition.kind === "times" && repetition.times === 0 ? 0 : most[index]!
    return add(add(sum, { min: zero ? 0 : inner.min * passes, max: inner.max * fixed }), jumps)
  }, NONE)
}

const MAX_CALL_DEPTH = 32
const called = (id: string, all: Definitions, depth: number, seconds: number): Range =>
  depth >= MAX_CALL_DEPTH || !Object.hasOwn(all, id) ? NONE : requestsOf(all[id]!.steps, all, depth + 1, seconds)

/** A program as a list of nodes: an ordinary request list is one too. */
const plainNodes = (program: PlanProgram): readonly ProgramNode[] =>
  program.steps.map((request) => ({
    kind: "request",
    request,
    successCriteria: [],
    controls: {
      maxVisits: 1,
      schedule: { kind: "sequence" },
      repetition: { kind: "once" },
      beforeSeconds: 0,
      afterSeconds: 0,
      onSuccess: [],
      onFailure: [],
    },
  }))

function describeWorkflow(
  { id, program }: Readonly<{ id: string; program: PlanProgram }>,
  role: DescribedWorkflow["role"],
  plan: LoadPlan,
  share?: number,
): DescribedWorkflow {
  const operations = new Map(plan.operations.map((operation) => [operation.id, operation]))
  const structured = program.program
  const all: Definitions = structured?.workflows ?? {}
  const seen = new Set<string>()

  const stepsOf = (nodes: readonly ProgramNode[], inputs: Inputs, depth: number): DescribedStep[] =>
    nodes.flatMap((node): DescribedStep[] => {
      const notes = controlNotes(node)
      const plain = { depth, sends: [], expects: [], takes: [], notes }
      switch (node.kind) {
        case "request": {
          const { request } = node
          const operation = operations.get(request.operationId)
          const retry = request.client?.retry
          return [
            {
              id: request.stepId,
              depth,
              does: `${kindOf(request)}${operation === undefined ? request.operationId : `${operation.method} ${shownPath(operation.path)}`}`,
              sends: sendsOf(request, operation, plan, inputs),
              expects: expectsOf(request, operation, node.successCriteria),
              takes: Object.keys(request.outputs),
              notes: [
                ...notes,
                ...(retry === undefined
                  ? []
                  : [`sends again on ${retry.on.join(", ")}, at most ${retry.maxAttempts} times in all`]),
                ...requestPauses(request),
                ...(request.seats === undefined ? [] : [`only seats ${request.seats.join(", ")} of the room`]),
              ],
            },
          ]
        }
        case "wait":
          return [
            {
              ...plain,
              id: node.stepId,
              does:
                node.simulate === undefined
                  ? `pause ${node.pause === undefined ? `${node.seconds ?? 0} s` : spanText(node.pause.minMs, node.pause.maxMs)}`
                  : `in place of a request${node.simulate.fail === 0 ? "" : `, fails ${percent(node.simulate.fail)} of the time`}`,
              takes: Object.keys(node.outputs ?? {}),
            },
          ]
        case "call": {
          const target = Object.hasOwn(all, node.workflowId) ? all[node.workflowId] : undefined
          const again = seen.has(node.workflowId)
          seen.add(node.workflowId)
          return [
            {
              ...plain,
              id: node.stepId,
              does: `workflow ${node.workflowId}${again ? " (its steps are above)" : ""}`,
              takes: Object.keys(node.outputs),
              expects: node.successCriteria.map(criterionText),
            },
            ...(target === undefined || again ? [] : stepsOf(target.steps, target.inputs, depth + 1)),
          ]
        }
        case "block":
          return [
            {
              ...plain,
              id: node.stepId,
              does: `${quantity(node.steps.length, "step")} together`,
              expects: node.successCriteria.map(criterionText),
            },
            ...stepsOf(node.steps, inputs, depth + 1),
          ]
        case "background":
          return [
            {
              ...plain,
              id: node.stepId,
              does: `in the background every ${node.everyMs / 1000} s${node.maxTimes === undefined ? "" : `, at most ${node.maxTimes} times`}`,
            },
            ...stepsOf(node.steps, inputs, depth + 1),
          ]
        case "set":
          return [{ ...plain, id: node.stepId, does: "computes values", takes: Object.keys(node.set) }]
        case "gather":
          return [
            {
              ...plain,
              id: node.stepId,
              does: `waits until ${node.users === "all" ? "all users" : node.users} come, at most ${node.timeoutMs / 1000} s, and all go on together`,
            },
          ]
        case "stop-background":
          return [{ ...plain, id: node.stepId, does: `stops the background ${node.target}` }]
        case "choose": {
          const total = node.branches.reduce((sum, { weight }) => sum + weight, 0)
          return [
            {
              ...plain,
              id: node.stepId,
              does: `one of ${node.branches.length} branches, ${node.pick === "rotate" || node.pick === "cycle" ? "in turn" : "at random"}`,
            },
            ...node.branches.flatMap(({ name, weight, steps }) => [
              { ...plain, id: name, notes: [], depth: depth + 1, does: `branch, ${percent(weight / total)}` },
              ...stepsOf(steps, inputs, depth + 2),
            ]),
          ]
        }
      }
    })

  const entry = structured === undefined ? undefined : all[structured.entry]
  const nodes = entry?.steps ?? plainNodes(program)
  const steps = stepsOf(nodes, entry?.inputs ?? program.inputs, 0)
  const range = requestsOf(nodes, all, 0, structured?.limits.maxDurationSeconds ?? 0)
  const cap = structured?.limits.maxRequests ?? Number.POSITIVE_INFINITY
  return {
    id,
    name: program.name,
    role,
    ...(share === undefined ? {} : { share }),
    requests_per_iteration: { min: Math.min(range.min, cap), max: Math.min(range.max, cap) },
    pauses: steps.reduce(
      (sum, step) =>
        sum + (step.does.startsWith("pause ") ? 1 : 0) + step.notes.filter((note) => note.startsWith("pause ")).length,
      0,
    ),
    steps,
  }
}

/** Iterations/s of a workflow at second `at`: just before it (`-1`) or just after it (`1`). */
function rateAt({ arrivals, phases }: PlanWorkflow, at: number, side: -1 | 1): number {
  if (arrivals.kind === "once") return 0
  if (arrivals.kind === "closed") return arrivals.maxRateMilli / 1000
  const phase = phases.find(({ startsAfterSeconds: from, durationSeconds: length }) =>
    side === 1 ? at >= from && at < from + length : at > from && at <= from + length,
  )
  if (phase === undefined) return 0
  const part = (at - phase.startsAfterSeconds) / phase.durationSeconds
  return (phase.startRateMilli + (phase.rateMilli - phase.startRateMilli) * part) / 1000
}

function describeLoad(plan: LoadPlan, described: readonly DescribedWorkflow[], durationS: number): DescribedLoad {
  const perIteration = new Map(described.map((one) => [`${one.role} ${one.id}`, one.requests_per_iteration]))
  const requests = ({ role, id }: PlanWorkflow) => perIteration.get(`${role} ${id}`) ?? NONE
  const load = plan.workflows.filter(({ role }) => role === "load")
  const moments = [
    ...new Set(
      plan.workflows.flatMap(({ phases }) =>
        phases.flatMap(({ startsAfterSeconds, durationSeconds }) => [
          startsAfterSeconds,
          startsAfterSeconds + durationSeconds,
        ]),
      ),
    ),
  ]
    .sort((a, b) => a - b)
    .flatMap((at) => [[at, -1] as const, [at, 1] as const])
  const total = (list: readonly PlanWorkflow[], at: number, side: -1 | 1) =>
    list.reduce((sum, one) => sum + rateAt(one, at, side), 0)
  const requestRates = moments.map(([at, side]) =>
    plan.workflows.reduce<Range>((sum, one) => add(sum, times(requests(one), rateAt(one, at, side))), NONE),
  )
  const rates = moments.slice(1, -1).map(([at, side]) => +total(load, at, side).toFixed(3))
  const search = plan.search
  const closed = load.flatMap(({ arrivals, maxInFlight }) =>
    arrivals.kind === "closed" ? [{ ...arrivals, maxInFlight }] : [],
  )
  const iterations = (one: PlanWorkflow) =>
    one.arrivals.kind === "once"
      ? 1
      : one.arrivals.kind === "closed"
        ? Math.ceil((one.arrivals.maxRateMilli / 1000) * (one.arrivals.rampUpSeconds + one.arrivals.holdSeconds))
        : Math.ceil(one.phases.reduce((sum, phase) => sum + phaseIterations(phase), 0) - 1e-9)
  const once = described
    .filter(({ role }) => role === "setup" || role === "teardown")
    .reduce((sum, one) => add(sum, one.requests_per_iteration), NONE)
  return {
    // The two sides of one moment are one number when the rate does not jump there.
    rates: rates.filter((rate, index) => index % 2 === 0 || rate !== rates[index - 1]),
    duration_s: durationS,
    peak: {
      iterations_per_s:
        search === undefined
          ? +Math.max(0, ...moments.map(([at, side]) => total(load, at, side))).toFixed(3)
          : search.toMilli / 1000,
      requests_per_s: (() => {
        const top = {
          min: +Math.max(0, ...requestRates.map(({ min }) => min)).toFixed(1),
          max: +Math.max(0, ...requestRates.map(({ max }) => max)).toFixed(1),
        }
        const now = Math.max(0, ...moments.map(([at, side]) => total(load, at, side)))
        return search === undefined || now === 0 ? top : times(top, search.toMilli / 1000 / now)
      })(),
    },
    ...(search !== undefined
      ? { search: { from_per_s: search.fromMilli / 1000, to_per_s: search.toMilli / 1000 } }
      : {
          iterations: load.reduce((sum, one) => sum + iterations(one), 0),
          requests: plan.workflows.reduce((sum, one) => add(sum, times(requests(one), iterations(one))), once),
          ...(closed.length === 0
            ? {}
            : { at_most: true as const, users: closed.reduce((sum, one) => sum + one.maxInFlight, 0) }),
        }),
  }
}

export function describePlan(
  plan: LoadPlan,
  more: Readonly<{
    title: string
    loadName: string
    durationS: number
    switchedOff: readonly DisabledPart[]
    importOpen?: number
    price?: number
  }>,
): Description {
  const load = plan.workflows.filter(({ role }) => role === "load")
  const weight = (one: PlanWorkflow) =>
    one.arrivals.kind === "once"
      ? 1
      : one.arrivals.kind === "closed"
        ? one.arrivals.maxRateMilli
        : one.phases.reduce((sum, phase) => sum + phaseIterations(phase), 0)
  const whole = load.reduce((sum, one) => sum + weight(one), 0)
  const workflows = [
    ...setupEntries(plan).map((one) => describeWorkflow(one, "setup", plan)),
    ...plan.workflows.map((one) =>
      describeWorkflow(one, one.role, plan, one.role === "load" && whole > 0 ? weight(one) / whole : undefined),
    ),
    ...teardownEntries(plan).map((one) => describeWorkflow(one, "teardown", plan)),
  ]
  return {
    title: more.title,
    load_name: more.loadName,
    workflows,
    load: describeLoad(plan, workflows, more.durationS),
    switched_off: more.switchedOff,
    ...(more.importOpen === undefined ? {} : { import_open: more.importOpen }),
    price_credits: more.price ?? null,
  }
}

const percent = (share: number) => `${+(share * 100).toFixed(1)}%`
const number = (n: number) => String(+n.toFixed(1)).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/gu, " ")
const rangeText = ({ min, max }: Range) => (min === max ? number(min) : `${number(min)}-${number(max)}`)
const durationText = (total: number) => {
  const [h, m, s] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), Math.round(total % 60)]
  return [h > 0 ? `${h} h` : "", m > 0 ? `${m} min` : "", s > 0 || total < 1 ? `${s} s` : ""].filter(Boolean).join(" ")
}
const RATES_SHOWN = 10

/** `buy (30%): 4 steps, 2 pauses, 3-12 requests an iteration`. */
export function workflowTitle({
  id,
  name,
  role,
  share,
  steps,
  pauses,
  requests_per_iteration,
}: DescribedWorkflow): string {
  const part = role === "load" ? percent(share ?? 1) : role === "background" ? "in the background" : `${role}, once`
  return `${id}${name === id ? "" : ` "${name}"`} (${part}): ${quantity(steps.filter(({ does }) => !/^(?:pause|branch) ?,?/u.test(does)).length, "step")}${pauses === 0 ? "" : `, ${quantity(pauses, "pause")}`}, ${rangeText(requests_per_iteration)} ${requests_per_iteration.min === 1 && requests_per_iteration.max === 1 ? "request" : "requests"} an iteration`
}

export const stepParts = (step: DescribedStep): readonly string[] => [
  ...(step.sends.length === 0 ? [] : [`sends ${step.sends.join(", ")}`]),
  ...(step.expects.length === 0 ? [] : [`expects ${step.expects.join(" and ")}`]),
  ...(step.takes.length === 0 ? [] : [`keeps ${step.takes.join(", ")}`]),
  ...step.notes,
]

export function loadLines({ load_name, load, price_credits, import_open }: Description): readonly string[] {
  const shown =
    load.rates.length > RATES_SHOWN ? [...load.rates.slice(0, RATES_SHOWN - 1), "…", load.rates.at(-1)!] : load.rates
  const course =
    load.search !== undefined
      ? `searches from ${number(load.search.from_per_s)} to ${number(load.search.to_per_s)} iterations/s`
      : load.users !== undefined
        ? `${quantity(load.users, "user")}, at most ${number(load.peak.iterations_per_s)} iterations/s`
        : load.peak.iterations_per_s === 0
          ? "one iteration of every workflow"
          : `${shown.join(" -> ")} iterations/s`
  return [
    `${load_name}: ${course}, ${load.search === undefined ? "" : "at most "}${durationText(load.duration_s)}`,
    ...(load.peak.iterations_per_s === 0
      ? []
      : [
          `peak: ${number(load.peak.iterations_per_s)} iterations/s = ${rangeText(load.peak.requests_per_s)} requests/s`,
        ]),
    load.requests === undefined || load.iterations === undefined
      ? "in all: only the search itself decides how many"
      : `in all: ${load.at_most ? "at most " : ""}${number(load.iterations)} iterations, ${load.at_most ? "at most " : ""}${rangeText(load.requests)} requests`,
    price_credits === null
      ? "price: unknown (add --price to ask the service; it needs a key)"
      : `price: ${price_credits} credits`,
    ...(import_open === undefined || import_open === 0
      ? []
      : [`import: ${quantity(import_open, "item")} still to decide (capacitylab-load import-status)`]),
  ]
}

const offText = ({ workflow, step, reason }: DisabledPart) =>
  `${step === undefined ? workflow : `${workflow}/${step}`}: switched off, ${reason}`

/** Control characters of a foreign name would move the cursor of the terminal. */
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")

/** Numbers of the steps, one count per nesting: `1`, `2`, `2.1`. */
function numbered(steps: readonly DescribedStep[]): readonly (readonly [string, DescribedStep])[] {
  const counts: number[] = []
  return steps.map((step) => {
    counts.length = step.depth + 1
    counts[step.depth] = (counts[step.depth] ?? 0) + 1
    return [Array.from(counts, (count) => count ?? 1).join("."), step]
  })
}

/** `grey` paints what is switched off. */
export function describeText(description: Description, grey: (text: string) => string = (text) => text): string {
  return `${[
    description.title,
    "",
    ...description.workflows.flatMap((workflow) => [
      workflowTitle(workflow),
      ...numbered(workflow.steps).flatMap(([at, step]) => {
        const indent = "  ".repeat(step.depth + 1)
        const parts = stepParts(step)
        return [`${indent}${at}. ${step.id}: ${step.does}`, ...parts.map((part) => `${indent}   ${part}`)]
      }),
      "",
    ]),
    ...description.switched_off.map((part) => grey(offText(part))),
    ...(description.switched_off.length === 0 ? [] : [""]),
    ...loadLines(description),
  ]
    .map((line) => (line.includes("\u001b[") ? line : oneLine(line)))
    .join("\n")}\n`
}

const markdownText = (text: string) => oneLine(text).replace(/[\\`*_[\]<>|~&]/gu, (char) => `&#${char.charCodeAt(0)};`)

export function describeMarkdown(description: Description): string {
  return `${[
    `# ${markdownText(description.title)}`,
    ...loadLines(description).map((line) => `- ${markdownText(line)}`),
    ...description.workflows.flatMap((workflow) => [
      "",
      `## ${markdownText(workflowTitle(workflow))}`,
      "",
      ...numbered(workflow.steps).map(
        ([, step]) =>
          `${"    ".repeat(step.depth)}1. **${markdownText(step.id)}** ${markdownText([step.does, ...stepParts(step)].join("; "))}`,
      ),
    ]),
    ...(description.switched_off.length === 0
      ? []
      : ["", "## Switched off", "", ...description.switched_off.map((part) => `- ${markdownText(offText(part))}`)]),
  ].join("\n")}\n`
}

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`)
/** The page is one file; a longer scenario is cut at a whole workflow, and the page says so. */
const HTML_MAX_BYTES = 1_000_000

/** One page without links, scripts or images from anywhere. */
export function describeHtml(description: Description): string {
  const e = (text: string) => escapeHtml(oneLine(text))
  const sections = description.workflows.map(
    (workflow) =>
      `<section><h2>${e(workflowTitle(workflow))}</h2>${numbered(workflow.steps)
        .map(
          ([at, step]) =>
            `<div class="step" style="margin-left:${Math.min(step.depth, 8) * 1.5}rem"><p><b>${e(at)}. ${e(step.id)}</b> ${e(step.does)}</p><ul>${stepParts(
              step,
            )
              .map((part) => `<li>${e(part)}</li>`)
              .join("")}</ul></div>`,
        )
        .join("")}</section>`,
  )
  let size = 0
  const fitting = sections.filter((section) => (size += Buffer.byteLength(section)) <= HTML_MAX_BYTES - 50_000)
  const off = description.switched_off.slice(0, 100)
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${e(description.title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:56rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b;background:#fff}h1{font-size:1.6rem}h2{font-size:1.15rem;margin-top:2rem}p,ul{margin:.25rem 0}.step{padding:.5rem 0;border-top:1px solid #e5e5e5}.step ul{color:#555;font-size:.93rem}.off{color:#767676}</style><h1>${e(description.title)}</h1><ul>${loadLines(
    description,
  )
    .map((line) => `<li>${e(line)}</li>`)
    .join("")}</ul>${fitting.join("")}${
    fitting.length === sections.length
      ? ""
      : `<p>${sections.length - fitting.length} more workflows do not fit on this page.</p>`
  }${off.length === 0 ? "" : `<h2>Switched off</h2><ul class="off">${off.map((part) => `<li>${e(offText(part))}</li>`).join("")}</ul>`}</html>\n`
}
