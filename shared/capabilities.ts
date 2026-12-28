// Какими возможностями формата пользуется скомпилированный план. Worker пишет список в
// runs.spec при приёме, чтобы до решения о своём генераторе (openspec/changes/archive/2026-12-13-own-generator)
// было видно, что из формата нужно клиентам, а что можно убрать. Только имена возможностей:
// ни значений, ни имён шагов, полей данных или секретов.

import { userSides } from "./program/user-care"
import { Predicate } from "effect"
import { roleEntries, setupEntries, teardownEntries } from "./plan-roles"
import type { LoadPlan, ProgramNode } from "./load-plan"

/** Список имён возможностей плана, по алфавиту и без повторов. */
export function planCapabilities(plan: LoadPlan): string[] {
  const found = new Set<string>()

  if (setupEntries(plan).length > 0) found.add("setup")
  if (teardownEntries(plan).length > 0) found.add("teardown")
  if (plan.stopConditions !== undefined) found.add("stop_conditions")
  if (plan.insecureSkipTLSVerify === true) found.add("insecure_tls")
  if (Object.keys(plan.data ?? {}).length > 0 || plan.dataFiles !== undefined) found.add("data")
  if (plan.files !== undefined && Object.keys(plan.files).length > 0) found.add("files")
  if (plan.requiredSecretEnv.length > 0) found.add("secrets")
  if (Object.keys(plan.targets).length > 1) found.add("multi_target")

  for (const workflow of plan.workflows) {
    if (workflow.role === "background") found.add("background")
    if (workflow.arrivals.kind === "closed") found.add("closed_model")
  }

  const programs = [...plan.workflows, ...roleEntries(plan), ...userSides(plan)].map(({ program }) => program)
  for (const program of programs) {
    if (program === undefined) continue
    for (const step of program.steps) {
      if (step.client?.pause !== undefined) found.add("client.pause")
      if (step.client?.retry !== undefined) found.add("client.retry")
    }
    const structured = program.program
    if (structured === undefined) continue
    if (Object.keys(structured.workflows).length > 1) found.add("nested_workflows")
    for (const { steps } of Object.values(structured.workflows))
      steps.forEach((node, index) => programNode(node, index, steps, found))
  }

  for (const capability of deepCapabilities({ operations: plan.operations, workflows: programs })) found.add(capability)
  return [...found].sort()
}

const stepIdOf = (node: ProgramNode): string => (node.kind === "request" ? node.request.stepId : node.stepId)

function programNode(node: ProgramNode, index: number, steps: ReadonlyArray<ProgramNode>, found: Set<string>) {
  if (node.kind === "call") found.add("call")
  if (node.kind === "wait") found.add("wait")
  const { controls } = node
  if (controls.repetition.kind !== "once") found.add(controls.repetition.kind)
  if (controls.beforeSeconds > 0 || controls.afterSeconds > 0) found.add("pauses")
  if (controls.schedule.kind === "dependencies") {
    const deps = controls.schedule.steps
    const previous = index === 0 ? undefined : stepIdOf(steps[index - 1]!)
    const linear = index === 0 ? deps.length === 0 : deps.length === 1 && deps[0] === previous
    if (!linear) found.add("parallel_steps")
  }
  for (const action of [...controls.onSuccess, ...controls.onFailure]) found.add(`action_${action.kind}`)
}

/** Возможности, видные на любой глубине операций и программ: сессии, виды условий и тел. */
export function deepCapabilities(value: unknown): ReadonlySet<string> {
  const found = new Set<string>()
  walk(value, found)
  return found
}

/** Ключи, под которыми лежат выражения JSONPath (а не тела и значения клиента). */
const EXPRESSION_KEYS = new Set(["condition", "context", "outputs"])

/** Признаки, которые встречаются на любой глубине шагов и операций. */
function walk(value: unknown, found: Set<string>, expression = false) {
  if (typeof value === "string") {
    if (expression && /\b(match|search)\(/.test(value)) found.add("jsonpath_regex")
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, found, expression)
    return
  }
  if (!Predicate.isObject(value)) return
  if (value["websocket"] !== undefined && value["websocket"] !== false) found.add("websocket")
  if (value["voice"] !== undefined && value["voice"] !== false) found.add("voice")
  if (value["stream"] !== undefined && value["stream"] !== false) found.add("stream")
  const kind = value["kind"]
  if (kind === "jsonpath") found.add("criteria_jsonpath")
  if (kind === "expression") found.add("criteria_expression")
  if (kind === "urlencoded") found.add("body_urlencoded")
  if (kind === "multipart") found.add("body_multipart")
  if (kind === "binary") found.add("body_binary")
  for (const [key, item] of Object.entries(value)) {
    // Таблицы данных и файлы клиента не обходим: в них только значения.
    if (key === "data" || key === "files") continue
    walk(item, found, expression || EXPRESSION_KEYS.has(key))
  }
}
