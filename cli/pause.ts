// Пауза человека в LOAD/: длительность, диапазон, распределение или значение сценария — и множитель пауз прогона.
import { roleEntries, withRoles } from "../shared/plan-roles.js"
import { Predicate, Result, Schema } from "effect"
import { MAX_PAUSE_MS, type PauseShape, type PlanClientPause } from "../shared/program/client.js"
import { type LoadPlan, type PlanWorkflow, type ProgramNode, seedSchema } from "../shared/load-plan.js"
import { allNodes } from "../shared/workflow-nodes.js"
import { durationMs, durationRangeMs } from "./duration.js"
import type { ParsedLoadFolder } from "./folder.js"

export type Pause = Readonly<{ minMs: number; maxMs: number; shape?: PauseShape }>
type Fields = Readonly<Record<string, unknown>>

const KINDS = ["uniform", "exponential", "normal", "lognormal", "value"] as const
const EXAMPLE = "a duration such as 2s, a range 1s-5s or a distribution such as {exponential: {mean: 5s}, max: 60s}"

const extra = (value: Fields, allowed: readonly string[]) => Object.keys(value).find((key) => !allowed.includes(key))

/** Разбирает паузу; отказ — фраза после имени поля. `value` разрешён там, где есть шаги, но не в `think`. */
export function parsePause(raw: unknown, value = true): Result.Result<Pause, string> {
  if (!Predicate.isObject(raw)) {
    const found = durationRangeMs(raw)
    if (found === undefined) return Result.fail(`must be ${EXAMPLE}`)
    return bounded({ minMs: found[0], maxMs: found[1] })
  }
  const pause = raw as Fields
  const kinds = KINDS.filter((key) => pause[key] !== undefined)
  const [kind] = kinds
  if (kind === undefined || kinds.length > 1 || (kind === "value" && !value))
    return Result.fail(`names one of ${KINDS.filter((key) => value || key !== "value").join(", ")}`)
  const unknown = extra(pause, [
    kind,
    "force",
    ...(kind === "uniform" ? [] : ["min", "max"]),
    ...(kind === "value" ? ["unit", "default"] : []),
  ])
  if (unknown !== undefined) return Result.fail(`has no field \`${unknown}\` with \`${kind}\``)
  if (pause["force"] !== undefined && typeof pause["force"] !== "boolean") return Result.fail("force is true or false")
  const force = pause["force"] === true ? { force: true as const } : {}
  if (kind === "uniform") {
    const found = durationRangeMs(pause["uniform"])
    if (found === undefined) return Result.fail("uniform is a duration such as 2s or a range 1s-5s")
    return bounded({
      minMs: found[0],
      maxMs: found[1],
      ...(pause["force"] === true ? { shape: { kind, force: true } } : {}),
    })
  }
  const maxMs = durationMs(pause["max"])
  if (maxMs === undefined)
    return Result.fail(`needs \`max\`, such as 60s: a ${kind} pause has no longest one of its own`)
  const minMs = pause["min"] === undefined ? 0 : durationMs(pause["min"])
  if (minMs === undefined) return Result.fail("min is a duration such as 1s")
  if (kind === "value") {
    const from = pause["value"]
    if (typeof from !== "string" || !/^\$(?:steps|inputs)\./u.test(from))
      return Result.fail("value is one expression, such as $steps.enter.outputs.retry or $inputs.wait")
    const unit = pause["unit"]
    if (unit !== "ms" && unit !== "s") return Result.fail("value needs `unit`: ms or s")
    const defaultMs = pause["default"] === undefined ? undefined : durationMs(pause["default"])
    if (pause["default"] !== undefined && defaultMs === undefined)
      return Result.fail("default is a duration such as 5s")
    return bounded({
      minMs,
      maxMs,
      shape: { kind, from, unit, ...(defaultMs === undefined ? {} : { defaultMs }), ...force },
    })
  }
  const shape = distribution(kind, pause[kind])
  return Result.isFailure(shape)
    ? Result.fail(shape.failure)
    : shape.success.a > maxMs
      ? Result.fail(`${kind === "lognormal" ? "median" : "mean"} is above \`max\``)
      : bounded({ minMs, maxMs, shape: { ...shape.success, ...force } })
}

function distribution(kind: "exponential" | "normal" | "lognormal", raw: unknown) {
  const [first, second] =
    kind === "exponential"
      ? (["mean"] as const)
      : kind === "normal"
        ? (["mean", "stddev"] as const)
        : (["median", "p95"] as const)
  const fields: Fields = Predicate.isObject(raw) ? (raw as Fields) : {}
  const unknown = extra(fields, second === undefined ? [first] : [first, second])
  if (unknown !== undefined) return Result.fail(`${kind} has no field \`${unknown}\``)
  const a = durationMs(fields[first])
  if (a === undefined || a < 1) return Result.fail(`${kind} needs \`${first}\`, a duration such as 5s`)
  if (second === undefined) return Result.succeed({ kind, a })
  const percent = second === "stddev" ? /^(\d+(?:\.\d+)?)%$/u.exec(String(fields[second])) : null
  const b = percent === null ? durationMs(fields[second]) : (a * Number(percent[1])) / 100
  if (b === undefined)
    return Result.fail(
      `${kind} needs \`${second}\`, a duration such as 5s${second === "stddev" ? " or a percent" : ""}`,
    )
  return second === "p95" && b <= a ? Result.fail("p95 must be above the median") : Result.succeed({ kind, a, b })
}

function bounded(pause: Pause): Result.Result<Pause, string> {
  if (pause.minMs > pause.maxMs) return Result.fail("goes from the shorter pause to the longer")
  return pause.maxMs > MAX_PAUSE_MS ? Result.fail("must be at most 10m") : Result.succeed(pause)
}

/** Стороны паузы шага в полях плана. */
export const sideOf = (side: "before" | "after", { minMs, maxMs, shape }: Pause): PlanClientPause =>
  side === "before"
    ? { beforeMinMs: minMs, beforeMaxMs: maxMs, ...(shape === undefined ? {} : { beforeShape: shape }) }
    : { afterMinMs: minMs, afterMaxMs: maxMs, ...(shape === undefined ? {} : { afterShape: shape }) }

const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`
/** Настоящее среднее экспоненциальной паузы, если обрезание заметно его меняет. */
function cutMeanNote(where: string, { minMs, maxMs, shape }: Pause): readonly string[] {
  if (shape?.kind !== "exponential") return []
  const mean = minMs + shape.a * (Math.exp(-minMs / shape.a) - Math.exp(-maxMs / shape.a))
  return Math.abs(mean - shape.a) < shape.a / 100
    ? []
    : [`${where}: exponential pauses of mean ${seconds(shape.a)}, cut at ${seconds(maxMs)}, average ${seconds(mean)}`]
}

/** Пометки `check` о паузах документа: шаги, шаги-паузы и `think`. */
export function pauseNotes(workload: ParsedLoadFolder["workload"]): readonly string[] {
  const steps = workload.businessOperations.flatMap(({ id, steps, program }) => {
    const nodes = Object.values(program?.workflows ?? {}).flatMap((workflow) => allNodes<ProgramNode>(workflow.steps))
    return [
      ...steps.flatMap((step) => {
        const pause = step.client?.pause
        return [
          ...sideNote(`${id}.${step.stepId} before`, pause?.beforeMinMs, pause?.beforeMaxMs, pause?.beforeShape),
          ...sideNote(`${id}.${step.stepId} after`, pause?.afterMinMs, pause?.afterMaxMs, pause?.afterShape),
        ]
      }),
      ...nodes.flatMap((node) =>
        node.kind === "wait" && node.pause ? cutMeanNote(`${id}.${node.stepId}`, node.pause) : [],
      ),
    ]
  })
  const { model } = workload
  const think = model.kind === "closed" ? model.think : undefined
  const parsed = Predicate.isObject(think) ? parsePause(think, false) : undefined
  return [
    ...steps,
    ...(parsed !== undefined && Result.isSuccess(parsed) ? cutMeanNote("model.think", parsed.success) : []),
    ...(model.kind === "closed" ? paceNote(model) : []),
  ]
}
/** Темп задают люди, а потолок ниже: он и станет частотой прогона. */
function paceNote({ users, maxRate, pace }: Readonly<{ users: number; maxRate: number; pace?: string }>) {
  const range = pace === undefined ? undefined : durationRangeMs(pace)
  if (range === undefined) return []
  const rate = (users * 2000) / (range[0] + range[1])
  return rate <= maxRate
    ? []
    : [
        `model.pace: ${users} users every ${pace} make ${+rate.toFixed(2)} iterations/s, above maxRate ${maxRate}: the ceiling sets the pace. Raise maxRate or lower users`,
      ]
}
const sideNote = (where: string, minMs?: number, maxMs?: number, shape?: PauseShape): readonly string[] =>
  minMs === undefined || maxMs === undefined || shape === undefined ? [] : cutMeanNote(where, { minMs, maxMs, shape })

/** `off`, `as-written`, `x0.5`, `x2`: от 0 до 10. */
export function parsePauseFactor(raw: string): Result.Result<number, string> {
  if (raw === "off") return Result.succeed(0)
  if (raw === "as-written") return Result.succeed(1)
  const factor = /^x(\d+(?:\.\d+)?)$/u.exec(raw)?.[1]
  return factor === undefined || Number(factor) > 10
    ? Result.fail("pauses are off, as-written, or a factor from x0 to x10, such as x0.5")
    : Result.succeed(Number(factor))
}

/** Зерно случайности: строка или целое (`--seed 42`). */
export const parseSeed = (raw: string): Result.Result<string, string> =>
  Schema.is(seedSchema)(raw) ? Result.succeed(raw) : Result.fail("a seed is 1 to 64 letters, digits and . _ : -")

/** Пауза, умноженная на `factor`: `force` остаётся как написана. План `force` не несёт. */
export function scaledPause({ minMs, maxMs, shape }: Pause, factor: number): Pause {
  const { force, ...rest } = shape ?? { force: undefined, kind: "uniform" as const }
  const by = force === true ? 1 : factor
  const ms = (value: number) => Math.min(MAX_PAUSE_MS, Math.round(value * by))
  const bounds = { minMs: ms(minMs), maxMs: ms(maxMs) }
  if (rest.kind === "uniform" || bounds.maxMs === 0) return bounds
  if (rest.kind === "value")
    return {
      ...bounds,
      shape: {
        ...rest,
        ...(rest.defaultMs === undefined ? {} : { defaultMs: ms(rest.defaultMs) }),
        ...(by === 1 ? {} : { factor: by }),
      },
    }
  return { ...bounds, shape: { ...rest, a: rest.a * by, ...(rest.b === undefined ? {} : { b: rest.b * by }) } }
}

type Program = PlanWorkflow["program"]
type Step = Program["steps"][number]

function scaledStep(step: Step, factor: number): Step {
  const pause = step.client?.pause
  if (pause === undefined) return step
  const side = (name: "before" | "after", minMs?: number, maxMs?: number, shape?: PauseShape): PlanClientPause =>
    minMs === undefined || maxMs === undefined
      ? {}
      : sideOf(name, scaledPause({ minMs, maxMs, ...(shape === undefined ? {} : { shape }) }, factor))
  return {
    ...step,
    client: {
      ...step.client,
      pause: {
        ...side("before", pause.beforeMinMs, pause.beforeMaxMs, pause.beforeShape),
        ...side("after", pause.afterMinMs, pause.afterMaxMs, pause.afterShape),
      },
    },
  }
}

const MAX_CONTROL_SECONDS = 3600
function scaledNode(node: ProgramNode, factor: number): ProgramNode {
  const by = (value: number) => Math.min(MAX_CONTROL_SECONDS, value * factor)
  const controls = {
    ...node.controls,
    beforeSeconds: by(node.controls.beforeSeconds),
    afterSeconds: by(node.controls.afterSeconds),
  }
  switch (node.kind) {
    case "request":
      return { ...node, controls, request: scaledStep(node.request as Step, factor) as typeof node.request }
    case "wait":
      return node.pause === undefined || node.simulate !== undefined
        ? { ...node, controls }
        : { ...node, controls, pause: scaledPause(node.pause, factor) }
    case "background":
    case "block": {
      const [first, ...rest] = node.steps
      return {
        ...node,
        controls,
        steps: [scaledNode(first, factor), ...rest.map((inner) => scaledNode(inner, factor))],
      }
    }
    case "choose":
      return {
        ...node,
        controls,
        branches: node.branches.map((branch) => ({
          ...branch,
          steps: branch.steps.map((inner) => scaledNode(inner, factor)),
        })),
      }
    case "stop-background":
    case "gather":
    case "set":
    case "call":
      return { ...node, controls }
  }
}

function scaledProgram(program: Program, factor: number): Program {
  const structured = program.program
  return {
    ...program,
    steps: program.steps.map((step) => scaledStep(step, factor)) as unknown as Program["steps"],
    ...(structured === undefined
      ? {}
      : {
          program: {
            ...structured,
            workflows: Object.fromEntries(
              Object.entries(structured.workflows).map(([id, workflow]) => [
                id,
                {
                  ...workflow,
                  steps: workflow.steps.map((node) => scaledNode(node, factor)) as unknown as typeof workflow.steps,
                },
              ]),
            ),
          },
        }),
  }
}

/** Паузы плана, умноженные на `factor`; `pace`, повторы и сокеты — нет. План без новых пауз при 1 — тот же. */
export function withPauses(plan: LoadPlan, factor: number): LoadPlan {
  if (factor === 1 && !/"force":true/u.test(JSON.stringify([plan.workflows, ...roleEntries(plan)]))) return plan
  return {
    ...withRoles(plan, (entry) => ({ ...entry, program: scaledProgram(entry.program, factor) })),
    ...(factor === 1 ? {} : { pauseFactor: factor }),
    workflows: plan.workflows.map((workflow) => {
      const { arrivals } = workflow
      const program = scaledProgram(workflow.program, factor)
      const sides = {
        ...(workflow.userSetup === undefined ? {} : { userSetup: scaledProgram(workflow.userSetup, factor) }),
        ...(workflow.userTeardown === undefined ? {} : { userTeardown: scaledProgram(workflow.userTeardown, factor) }),
      }
      if (arrivals.kind !== "closed") return { ...workflow, program, ...sides }
      const { thinkMinMs, thinkMaxMs, thinkShape, ...rest } = arrivals
      const think = scaledPause(
        { minMs: thinkMinMs, maxMs: thinkMaxMs, ...(thinkShape === undefined ? {} : { shape: thinkShape }) },
        factor,
      )
      return {
        ...workflow,
        program,
        ...sides,
        arrivals: {
          ...rest,
          thinkMinMs: think.minMs,
          thinkMaxMs: think.maxMs,
          ...(think.shape === undefined ? {} : { thinkShape: think.shape }),
        },
      }
    }),
  }
}
