import { Predicate } from "effect"
import { loadedWorkflows } from "../repeats.js"
import type { Rule } from "./rule.js"

const unnamed = (value: unknown): boolean =>
  Predicate.isObject(value) && "query" in value && !("operationName" in value)

/** Операция GraphQL без имени: в журнале сервера и в отчёте её не отличить от соседней с теми же полями. */
export const graphqlUnnamed: Rule = ({ workload }) => {
  const operations = new Map(workload.operations.map((operation) => [operation.id as string, operation]))
  return loadedWorkflows(workload).flatMap((workflow) =>
    workflow.steps.flatMap((step) => {
      const operation = operations.get(step.operationId)
      const body: unknown = operation?.body?.value
      // Подписки — сообщения сокета: тело каждой лежит в payload.
      const asked = step.websocket?.strictSubprotocol === true && Array.isArray(body)
      const found = asked
        ? body.some(
            (message: unknown) => Predicate.isObject(message) && "payload" in message && unnamed(message.payload),
          )
        : operation?.graphql !== undefined && unnamed(body)
      return operation === undefined || !found
        ? []
        : [
            {
              place: `${workflow.id}.${step.stepId}`,
              message: `the GraphQL operation has no name and is shown as "${operation.name}"; write query <Name> {…}`,
            },
          ]
    }),
  )
}
