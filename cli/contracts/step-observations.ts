// Метки, свои метрики и метаданные шагов: что читают их значения и сходятся ли они с объявленным в документе.
import { allNodes } from "../../shared/workflow-nodes.js"
import type { LoadPlan, ProgramNode } from "../../shared/load-plan.js"
import { LABEL_ROWS_MAX, LABEL_SETS_MAX } from "../../shared/analysis/summary.js"
import { type authoredRecordSchema, LABELS_PER_STEP_MAX } from "../../shared/program/observations.js"
import { didYouMean } from "../../shared/analysis/suggest.js"
import { parseComparison } from "./arazzo.js"
import type { Issue, Path, StepContext } from "./business-step-issues.js"
import type { BusinessOperationStep } from "./index.js"
import { afterStep, textIssues } from "./step-effects.js"

/** Строк меток на весь прогон: `SLICE_RUN_ROWS` движка. */
const RUN_ROWS = 2000

/** Запись как в плане: `$response.body#/total == 0` — сравнение, остальное — само значение. */
export function planRecord({ value, ...record }: typeof authoredRecordSchema.Type) {
  const test = typeof value === "string" && value.startsWith("$") ? parseComparison(value) : undefined
  return test === undefined
    ? { ...record, value }
    : { ...record, value: test.left, op: test.op, ...("right" in test ? { right: test.right } : {}) }
}

export function observationIssues(step: BusinessOperationStep, context: StepContext, path: Path): Issue[] {
  const own = afterStep(step, context)
  const each = (values: Readonly<Record<string, unknown>> | undefined, at: Path, where: StepContext, answer?: string) =>
    Object.entries(values ?? {}).flatMap(([name, value]) =>
      typeof value === "string" ? textIssues(value, where, [...at, name], answer) : [],
    )
  return [
    ...each(
      step.labels,
      [...path, "labels"],
      context,
      "a label is computed before the request is sent and cannot read its answer: record the value as your own metric (`record`)",
    ),
    ...each(step.metadata, [...path, "metadata"], own),
    ...(step.record ?? []).flatMap(({ value, labels }, index) => [
      ...each({ value }, [...path, "record", index], own),
      ...each(labels, [...path, "record", index, "labels"], own),
    ]),
  ]
}

type Program = LoadPlan["workflows"][number]["program"]
/** Шаги-запросы сценария вместе со вложенными. */
const stepsOf = (program: Program) => [
  ...program.steps,
  ...Object.values(program.program?.workflows ?? {}).flatMap(({ steps }) =>
    allNodes<ProgramNode>(steps).flatMap((node) => (node.kind === "request" ? [node.request] : [])),
  ),
]
const measured = (plan: LoadPlan) => plan.workflows.filter(({ role }) => role !== "background")

/** План, где названы все метки: объявленные `labelValues` впереди, остальные по алфавиту. */
export function declareLabels(plan: LoadPlan): LoadPlan {
  const used = new Set(
    measured(plan)
      .flatMap(({ program }) => stepsOf(program))
      .flatMap(({ labels, record }) => [labels, ...(record ?? []).map((row) => row.labels)])
      .flatMap((labels) => Object.keys(labels ?? {})),
  )
  const known = (plan.labels ?? []).filter(({ name }) => used.has(name))
  const rest = [...used].filter((name) => !known.some((label) => label.name === name)).sort()
  const { labels: _labels, ...bare } = plan
  return used.size === 0 ? bare : { ...bare, labels: [...known, ...rest.map((name) => ({ name }))] }
}

/** Почему метки и метрики плана не сойдутся; `undefined` — всё сходится. */
export function observationRefusal(plan: LoadPlan): string | undefined {
  for (const entry of [...plan.workflows, plan.setup, plan.teardown]) {
    if (entry === undefined || ("role" in entry && entry.role !== "background")) continue
    const wrong = stepsOf(entry.program).find(({ labels, record }) => labels !== undefined || record !== undefined)
    if (wrong !== undefined)
      return `Step "${wrong.stepId}" of "${entry.id}" has ${wrong.labels === undefined ? "record" : "labels"}: background, setup and teardown workflows are outside the results of the load and take neither labels nor metrics`
  }
  const metrics = (plan.metrics ?? []).map(({ name }) => name)
  const names = new Map<string, Set<string>>()
  const use = (key: string, labels: Readonly<Record<string, unknown>> | undefined) => {
    const set = names.get(key) ?? new Set()
    for (const name of Object.keys(labels ?? {})) set.add(name)
    if (set.size > 0) names.set(key, set)
  }
  for (const { id, program } of measured(plan))
    for (const step of stepsOf(program)) {
      if (step.measure === "off") {
        if (step.record !== undefined)
          return `Step "${step.stepId}" of "${id}" has measure: off and records metrics: drop one of them`
        continue
      }
      use(`step "${step.operationId}"`, step.labels)
      for (const { metric, labels } of step.record ?? []) {
        if (!metrics.includes(metric))
          return `Step "${step.stepId}" of "${id}" records metric \`${metric}\`, which x-capacitylab-load.metrics does not declare${didYouMean(metric, metrics)}`
        use(`metric "${metric}"`, labels)
      }
    }
  if (names.size > LABEL_SETS_MAX) return `${names.size} steps and metrics have labels: at most ${LABEL_SETS_MAX} fit`
  const limit = Math.min(LABEL_ROWS_MAX, Math.max(4, Math.floor(RUN_ROWS / Math.max(1, names.size))))
  for (const [key, set] of names) {
    if (set.size > LABELS_PER_STEP_MAX)
      return `The labels of ${key} are ${[...set].join(", ")}: at most ${LABELS_PER_STEP_MAX} on one step or metric`
    const values = (plan.labels ?? []).filter(({ name }) => set.has(name)).map((label) => label.values?.length ?? 0)
    const combinations = values.reduce((product, n) => product * n, 1)
    if (combinations > limit)
      return `labelValues give ${key} ${combinations} combinations, and ${limit} rows fit: list fewer values`
  }
  return undefined
}

const ENDLESS: ReadonlySet<string> = new Set(["uuid", "iteration", "userIteration", "user", "counter", "random"])

/** Метка, у которой значений столько же, сколько запросов: строки свернутся в `other`. */
export function labelWarnings(plans: readonly LoadPlan[]): readonly string[] {
  return [
    ...new Set(
      plans.flatMap((plan) => {
        const listed = new Set((plan.labels ?? []).flatMap(({ name, values }) => (values === undefined ? [] : [name])))
        return measured(plan).flatMap(({ id, program }) =>
          [program, ...Object.values(program.program?.workflows ?? {})].flatMap(({ inputs }) =>
            stepsOf(program).flatMap((step) =>
              [step.labels, ...(step.record ?? []).map((row) => row.labels)]
                .flatMap((labels) => Object.entries(labels ?? {}))
                .flatMap(([name, value]) => {
                  const input = /^\$inputs\.([A-Za-z0-9_]+)$/u.exec(String(value))?.[1]
                  const kind = input === undefined ? undefined : inputs?.[input]?.kind
                  return listed.has(name) || kind === undefined || !ENDLESS.has(kind)
                    ? []
                    : [
                        `label \`${name}\` of ${id}.${step.stepId} reads a value that differs in every iteration (${kind}): the summary keeps ${LABEL_ROWS_MAX} rows and folds the rest. To find one request by it use \`metadata\``,
                      ]
                }),
            ),
          ),
        )
      }),
    ),
  ]
}
