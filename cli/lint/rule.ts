import { Result } from "effect"
import {
  parseStepValue,
  parseTemplatePart,
  stepValueReferences,
  type BusinessOperationStep,
  type ValueReference,
} from "../contracts/index.js"
import type { ParsedLoadFolder } from "../folder.js"
import { loadedWorkflows, type LoadedWorkflow } from "../repeats.js"

export type Found = Readonly<{ place: string; message: string }>
export type Rule = (folder: ParsedLoadFolder) => readonly Found[]

export type Operation = ParsedLoadFolder["workload"]["operations"][number]
export type LintStep = Readonly<{
  place: string
  workflow: LoadedWorkflow
  step: BusinessOperationStep
  operation: Operation
}>

/** Шаги под нагрузкой. WebSocket, голос и потоки живут по своим правилам: советы о теле и проверках — не о них. */
export function requestSteps({ workload }: ParsedLoadFolder): readonly LintStep[] {
  const operations = new Map(workload.operations.map((operation) => [operation.id as string, operation]))
  return loadedWorkflows(workload).flatMap((workflow) =>
    workflow.steps.flatMap((step) => {
      const operation = operations.get(step.operationId)
      return operation === undefined || !isPlain(step)
        ? []
        : [{ place: `${workflow.id}.${step.stepId}`, workflow, step, operation }]
    }),
  )
}
export const isPlain = (step: BusinessOperationStep): boolean =>
  step.websocket === undefined && step.voice === undefined && step.stream === undefined

/** Виды генераторов, из которых собрано значение шага; ссылка не на вход — `other`. */
export function sourceKinds(
  value: Parameters<typeof parseStepValue>[0],
  inputs: LoadedWorkflow["inputs"],
): readonly string[] {
  const kindsOf = (reference: ValueReference, seen: readonly string[]): readonly string[] => {
    if (reference.kind !== "input") return ["other"]
    const generator = inputs[reference.name]
    if (generator === undefined || seen.includes(reference.name)) return ["other"]
    if (generator.kind !== "template") return [generator.kind]
    return generator.parts.flatMap((part) => {
      const parsed = parseTemplatePart(part)
      return Result.isFailure(parsed) || parsed.success.kind === "literal"
        ? []
        : kindsOf(parsed.success, [...seen, reference.name])
    })
  }
  const parsed = parseStepValue(value)
  return Result.isFailure(parsed)
    ? ["other"]
    : stepValueReferences(parsed.success).flatMap((reference) => kindsOf(reference, []))
}
