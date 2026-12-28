import { loadedWorkflows } from "../repeats.js"
import { isPlain, type Rule } from "./rule.js"

/** От стольких запросов подряд без паузы workflow не похож на человека. */
const STEPS_MIN = 3

export const noPauses: Rule = ({ workload }) =>
  workload.model.kind === "closed" && workload.model.think !== undefined
    ? []
    : loadedWorkflows(workload)
        .filter(
          ({ steps, nodes }) =>
            steps.length >= STEPS_MIN &&
            steps.every((step) => isPlain(step) && step.client?.pause === undefined) &&
            !nodes.some((node) => node.kind === "wait"),
        )
        .map(({ id, steps }) => ({
          place: id,
          message: `${steps.length} requests in a row without a pause, and people read between clicks; add a pause to the steps, or turn this off with a reason if the client is a program`,
        }))
