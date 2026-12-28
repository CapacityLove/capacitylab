import { effectIssues, messageIssues, outputNames } from "./step-effects.js"
import { observationIssues } from "./step-observations.js"
import {
  type BusinessOperationStep,
  type DataGenerator,
  type PinnedBusinessOperation,
} from "../../shared/program/program.js"
export * from "../../shared/program/program.js"
import { allNodes } from "../../shared/workflow-nodes.js"
import type { WorkflowNode } from "../../shared/program/program.js"
import { hasCall } from "../../shared/program/functions.js"
import { outputContext } from "../../shared/program/json-selection.js"
import { Result } from "effect"
import { parseResponseSelector, parseValueReference } from "../../shared/program/business-expressions.js"
import {
  unknownCookieOperation,
  outputValueIssues,
  checkIssues,
  type StepOperationShape,
  type Issue,
  type StepContext,
  replacementIssues,
  requestBodyPrivacyIssues,
  responseIssues,
  inputIssues,
} from "./business-step-issues.js"
import { parameterIssues } from "./business-parameter-issues.js"
import { stepHttpIssues } from "./step-http-issues.js"
import { workflowBusinessIssues } from "./business-workflow-issues.js"
export { businessOperationIdSchema, workloadOperationIdSchema } from "../../shared/program/ids.js"
export { isTransportHeader } from "../../shared/program/reserved-headers.js"
export { issuesAt } from "./business-workflow-issues.js"

export { type StepOperationShape, pathPlaceholders, type PathIssue, secretBodyTarget } from "./business-step-issues.js"

export {
  businessOperationBounds,
  SECRET_LOOKING_HEADER,
  parseTemplatePart,
  successCriterionSchema,
  type SuccessCriterion,
  isStatusCriterion,
  dataNameSchema,
  businessOperationNameSchema,
  businessUnitSchema,
  type ValueReference,
  type ScalarLiteral,
  type StepValue,
  stepValueReferences,
  type ResponseSelector,
  parseValueReference,
  parameterItems,
  parseReplacementValue,
  parseStepValue,
  parseStepValues,
  parseResponseSelector,
  parseSessionOutputSelector,
  parseStreamOutputSelector,
  stepValueSchema,
  responseSelectorSchema,
  stepOutputSelectorSchema,
} from "../../shared/program/business-expressions.js"

/** The derived maximum visits of a request leaf, one for an ordinary step. */
export function businessStepExecutions(step: Pick<BusinessOperationStep, "maxExecutions">): number {
  return step.maxExecutions === undefined ? 1 : step.maxExecutions
}

/** Request declarations include inactive helpers; only derived leaves receive traffic. */
export function businessRequestDeclarations(
  business: Pick<PinnedBusinessOperation, "steps" | "program">,
): readonly BusinessOperationStep[] {
  return business.program === undefined
    ? business.steps
    : Object.values(business.program.workflows).flatMap((definition) =>
        allNodes<WorkflowNode>(definition.steps).flatMap((node) => (node.kind === "request" ? [node.request] : [])),
      )
}

/** All declared generators, including reusable helper workflows, retain their authored path. */
export function businessInputGenerators(
  business: Pick<PinnedBusinessOperation, "inputs" | "program">,
): readonly Readonly<{ name: string; input: DataGenerator; path: readonly PropertyKey[] }>[] {
  const root = Object.entries(business.inputs).map(([name, input]) => ({
    name,
    input,
    path: ["inputs", name],
  }))
  return business.program === undefined
    ? root
    : [
        ...root,
        ...Object.entries(business.program.workflows).flatMap(([workflow, definition]) =>
          Object.entries(definition.inputs).map(([name, input]) => ({
            name,
            input,
            path: ["program", "workflows", workflow, "inputs", name],
          })),
        ),
      ]
}

/**
 * The cross-field rules of one business operation against the Workload's operations: unique step ids and at most one step per operation; each step names a declared
 * operation; a value reads only declared inputs and earlier steps' declared outputs; each path
 * placeholder is filled exactly once; a step never overrides what its operation fills; secrets
 * only by name in a header or a JSON body string. Each issue explains the step in its
 * language and proposes one fix. Paths are relative to the business operation.
 */
export function businessOperationIssues(
  businessOperation: StepContext["businessOperation"],
  operations: ReadonlyMap<string, StepOperationShape>,
  roomSize?: number,
): Issue[] {
  if (businessOperation.program !== undefined) return workflowBusinessIssues(businessOperation, operations)
  const issues: Issue[] = []
  const positions = new Map<string, number>()
  const outputs = new Map<string, readonly string[]>()
  const usedOperations = new Set<string>()
  for (const [index, step] of businessOperation.steps.entries()) {
    if (step.maxExecutions !== undefined)
      issues.push({
        path: ["steps", index, "maxExecutions"],
        issue: "Only a compiled workflow leaf carries a derived execution bound",
      })
    if (positions.has(step.stepId))
      issues.push({
        path: ["steps", index, "stepId"],
        issue: `Step id \`${step.stepId}\` repeats; step ids are unique within a business operation`,
      })
    else positions.set(step.stepId, index)
    if (usedOperations.has(step.operationId))
      issues.push({
        path: ["steps", index, "operationId"],
        issue: `Operation \`${step.operationId}\` is already a step of this business operation; an operation is at most one step of it`,
      })
    usedOperations.add(step.operationId)
    outputs.set(step.stepId, outputNames(step))
  }
  issues.push(...inputIssues(businessOperation, outputs))
  const earlier = new Map<string, readonly string[]>()
  const single = new Set<string>()
  for (const [index, step] of businessOperation.steps.entries()) {
    const path = ["steps", index]
    const operation = operations.get(step.operationId)
    const context: StepContext = {
      businessOperation,
      earlier,
      invokedWorkflows: new Set(),
      positions,
      index,
      stepId: step.stepId,
      ...(roomSize === undefined ? {} : { room: { single } }),
    }
    if (step.seats !== undefined && roomSize === undefined)
      issues.push({
        path: [...path, "seats"],
        issue: "seats belong to a room workflow: declare x-capacitylab-load.rooms",
      })
    if (operation === undefined)
      issues.push({
        path: [...path, "operationId"],
        issue: `Step \`${step.stepId}\` names operation \`${step.operationId}\`, which this Workload does not declare; add the operation or name a declared one`,
      })
    else
      issues.push(
        ...parameterIssues(step, operation, context, path),
        ...stepHttpIssues(step, operation, context, path),
        ...replacementIssues(step, operation, context, path),
        ...responseIssues(step, operation, path),
        ...checkIssues(step, context, path),
        ...effectIssues(step, context, path),
        ...messageIssues(step, context, path),
        ...observationIssues(step, context, path),
        ...requestBodyPrivacyIssues(step, operation, context, path),
        ...Object.entries(step.outputs).flatMap(([name, selector]) => {
          if (typeof selector === "string")
            return hasCall(selector) ? outputValueIssues(selector, context, [...path, "outputs", name]) : []
          const expression = outputContext(selector)
          if (selector.operation !== undefined && !operations.has(selector.operation))
            return [unknownCookieOperation(selector.operation, [...path, "outputs", name, "operation"])]
          if (selector.type === "value" && /^\$(?:session|stream)\./u.test(expression)) return []
          const parsed = parseResponseSelector(expression)
          if (Result.isSuccess(parsed)) return []
          return Result.isSuccess(parseValueReference(expression))
            ? outputValueIssues(expression, context, [...path, "outputs", name, "context"])
            : [{ path: [...path, "outputs", name, "context"], issue: parsed.failure }]
        }),
      )
    if (!earlier.has(step.stepId)) earlier.set(step.stepId, outputNames(step))
    if (step.seats?.length === 1) single.add(step.stepId)
  }
  return issues
}
