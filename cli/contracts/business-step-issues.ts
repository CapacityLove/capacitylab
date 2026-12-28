import { FAKE_OBJECTS } from "../../shared/program/program.js"
import { hasCall } from "../../shared/program/functions.js"
import { outputContext, type OutputSelector } from "../../shared/program/json-selection.js"
import { Result } from "effect"
import { checkExpressions, readsBody as readsCheckBody } from "../../shared/program/response-checks.js"
import type { SecretRef } from "../../shared/program/secrets.js"
import { jsonPointerValue } from "../../shared/program/ids.js"
import type { RequestBinaryBody, RequestFormBody } from "../../shared/program/request-forms.js"
import {
  bounds,
  type Json,
  type ValueReference,
  type StepValue,
  responseReferences,
  stepValueReferences,
  parseValueReference,
  parseReplacementValue,
  parseStepValue,
  parseStepValues,
  parseResponseSelector,
  parseTemplatePart,
  isStatusCriterion,
  statusCriterionHolds,
} from "../../shared/program/business-expressions.js"
import type { BusinessOperationStep, DataGenerator, PinnedBusinessOperation } from "./business-operations.js"

/** The cross-field rules of one business operation step against its Workload operation. */

/** The operation shape the cross-field rules read. */
export type StepOperationShape = Readonly<{
  method: string
  path: string
  query: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  body?:
    | Readonly<{ kind: "json"; value: Json }>
    | Readonly<{ kind: "text"; value: string }>
    | RequestFormBody
    | RequestBinaryBody
    | undefined
  expectedStatuses: readonly number[]
  secrets: readonly SecretRef[]
}>

const PLACEHOLDER = /\{([^{}/]*)\}/gu
/** The `{name}` placeholders of an operation's path template, in order. */
export function pathPlaceholders(path: string): readonly string[] {
  return [...path.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "")
}

/** Why a literal cannot fill one path segment, or `undefined`. */
export function pathLiteralIssue(value: Json): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return "A path value is a string or a number"
  const text = String(value)
  return text === "" || text === "." || text === ".." || /[/\\\r\n?#]/u.test(text)
    ? "A path value is one non-empty segment without /, \\, ?, #, CR, LF, `.` or `..`"
    : undefined
}

/** One issue at a path relative to the checked value. */
export type PathIssue = Readonly<{ path: readonly PropertyKey[]; issue: string }>
export type Issue = PathIssue
export type Path = readonly PropertyKey[]
export type StepContext = Readonly<{
  businessOperation: Readonly<{ id: string } & Omit<PinnedBusinessOperation, "name" | "unit">>
  /** The steps before the current one: id → its declared outputs and position. */
  earlier: ReadonlyMap<string, readonly string[]>
  invokedWorkflows: ReadonlySet<string>
  /** Every step of the business operation: id → position. */
  positions: ReadonlyMap<string, number>
  /** Steps inside a parallel `foreach`, with its id: outside a pass their outputs are gone. */
  hidden?: ReadonlyMap<string, string>
  index: number
  stepId: string
  /** Room workflow: earlier steps run by exactly one seat (their outputs are `$room.steps`); undefined — no room. */
  room?: Readonly<{ single: ReadonlySet<string> }>
}>

/** The issues of one value reference in the step at `context.index`. */
export function referenceIssues(reference: ValueReference, context: StepContext, path: Path): Issue[] {
  const where = `step \`${context.stepId}\``
  switch (reference.kind) {
    case "workflow_output":
      return workflowReferenceIssues(reference, context, path)
    case "room": {
      if (context.room === undefined)
        return [
          {
            path: [...path],
            issue: `${where} reads $room, which belongs to a room workflow: declare x-capacitylab-load.rooms.${context.businessOperation.id}: {size}`,
          },
        ]
      if (reference.what !== "step") return []
      if (!context.room.single.has(reference.stepId) || !context.earlier.has(reference.stepId))
        return [
          {
            path: [...path],
            issue: `${where} reads \`$room.steps.${reference.stepId}\`: a room step reads an earlier step run by exactly one seat`,
          },
        ]
      return context.earlier.get(reference.stepId)!.includes(reference.output)
        ? []
        : [
            {
              path: [...path],
              issue: `${where} reads \`$room.steps.${reference.stepId}.outputs.${reference.output}\`, but \`${reference.stepId}\` declares no output \`${reference.output}\``,
            },
          ]
    }
    case "input": {
      const input = Object.hasOwn(context.businessOperation.inputs, reference.name)
        ? context.businessOperation.inputs[reference.name]
        : undefined
      if (input === undefined)
        return [
          {
            path: [...path],
            issue: `${where} reads \`$inputs.${reference.name}\`, which business operation \`${context.businessOperation.id}\` does not declare; declare it under \`inputs\``,
          },
        ]
      if (input.kind === "totp")
        return totpReferences(input).flatMap((inner) =>
          // Код не читает сам себя.
          inner.kind === "input" && inner.name === reference.name
            ? [{ path: [...path], issue: `\`$inputs.${reference.name}\` reads itself` }]
            : referenceIssues(inner, context, path),
        )
      if (input.kind === "fake") return fakeFieldIssues(input, reference, path)
      if (input.kind === "pkce" && !PKCE_FIELDS.has(reference.pointer))
        return [
          {
            path: [...path],
            issue: `${where}: \`$inputs.${reference.name}\` of a sign-in with a code is read by field: #/challenge, #/method, #/state, #/nonce or #/verifier`,
          },
        ]
      const from = input.kind === "pick" ? input.from : input.kind === "choice" ? input.values : undefined
      if (typeof from !== "string") return []
      const source = Result.getOrUndefined(parseValueReference(from))
      const available = source?.kind === "step_output" && context.earlier.has(source.stepId)
      return available
        ? []
        : [
            {
              path: [...path],
              issue: `${where} reads \`$inputs.${reference.name}\`, which picks from a step that does not run before it; read it in a step after its source`,
            },
          ]
    }
    case "run":
    case "user": // имя сверяют со значениями workflow на готовом плане (user-state.ts)
      return []
    case "outcome":
      if (context.businessOperation.program === undefined)
        return [{ path: [...path], issue: `${where} reads a step outcome, which only a structured workflow has` }]
      return reference.stepId === "" || context.positions.has(reference.stepId)
        ? []
        : [
            {
              path: [...path],
              issue: `${where} reads \`$steps.${reference.stepId}.${reference.what}\`, which is no step of business operation \`${context.businessOperation.id}\``,
            },
          ]
    case "step_output": {
      const outputs = context.earlier.get(reference.stepId)
      if (outputs !== undefined)
        return outputs.includes(reference.output)
          ? []
          : [
              {
                path: [...path],
                issue: `${where} reads \`$steps.${reference.stepId}.outputs.${reference.output}\`, but \`${reference.stepId}\` declares no output \`${reference.output}\`; add it to that step's \`outputs\``,
              },
            ]
      const at = context.positions.get(reference.stepId)
      const loop = context.hidden?.get(reference.stepId)
      if (loop !== undefined && loop !== context.hidden?.get(context.stepId))
        return [
          {
            path: [...path],
            issue: `${where} reads \`$steps.${reference.stepId}\`, which runs in parallel passes of \`${loop}\` and keeps its outputs inside; read \`$steps.${loop}.outputs.items\``,
          },
        ]
      return [
        {
          path: [...path],
          issue:
            at === undefined
              ? `${where} reads \`$steps.${reference.stepId}\`, which is no step of business operation \`${context.businessOperation.id}\``
              : `${where} reads \`$steps.${reference.stepId}\`, which is this step or a step after it; a step reads only earlier steps`,
        },
      ]
    }
  }
}

function workflowReferenceIssues(
  reference: Extract<ValueReference, { kind: "workflow_output" }>,
  context: StepContext,
  path: Path,
): Issue[] {
  const workflow = context.businessOperation.program?.workflows[reference.workflowId]
  return workflow !== undefined &&
    Object.hasOwn(workflow.outputs, reference.output) &&
    context.invokedWorkflows.has(reference.workflowId)
    ? []
    : [
        {
          path,
          issue: "A workflow output names a declared output of an invoked reusable workflow",
        },
      ]
}

/** The input a reference names when that input is a secret, or `undefined`. */
export function secretInput(
  reference: StepValue,
  context: StepContext,
): reference is Extract<StepValue, { kind: "input" }> {
  return (
    reference.kind === "input" &&
    reference.signed !== true &&
    Object.hasOwn(context.businessOperation.inputs, reference.name) &&
    readsSecret(context.businessOperation.inputs[reference.name], reference.pointer)
  )
}

/** An input that holds a secret: a secret, or a row of a secret table. */
export const isSecretInput = (input: DataGenerator | undefined): boolean =>
  input?.kind === "secret" || (input?.kind === "row" && input.secretTable !== undefined)
/** Of a secret table everything is a secret but the columns marked `public`. */
function readsSecret(input: DataGenerator | undefined, pointer: string): boolean {
  if (input?.kind !== "row") return input?.kind === "secret"
  return input.secretTable !== undefined && input.secretTable.public?.includes(pointer.slice(1)) !== true
}
/** One whole secret: the input itself, or one column of a row. */
export function wholeSecret(reference: Extract<ValueReference, { kind: "input" }>, context: StepContext): boolean {
  const input = context.businessOperation.inputs[reference.name]
  return input?.kind === "row" ? /^\/[^/]+$/u.test(reference.pointer) : reference.pointer === ""
}

/** A form keeps its part names and structure, and owns its wire Content-Type. */
function formStepIssues(step: BusinessOperationStep, operation: StepOperationShape, path: Path): Issue[] {
  const body = operation.body
  switch (body?.kind) {
    case undefined:
    case "json":
    case "text":
    case "binary":
      return []
    case "multipart":
    case "urlencoded":
      break
  }
  const issues: Issue[] = []
  for (const [index, parameter] of step.parameters.entries())
    if (parameter.in === "header" && parameter.name.toLowerCase() === "content-type")
      issues.push({
        path: [...path, "parameters", index],
        issue: "A form body owns its Content-Type; a step cannot override it",
      })
  for (const [index, replacement] of step.replacements.entries()) {
    const at = [...path, "replacements", index]
    if (!/^\/(?:0|[1-9][0-9]*)\/(?:value|file)$/u.test(replacement.target))
      issues.push({
        path: [...at, "target"],
        issue: "A form replacement changes one existing value or file reference, never a part name or structure",
      })
    const value = Result.getOrUndefined(parseReplacementValue(replacement.value))
    if (value?.kind === "template")
      issues.push({ path: [...at, "value"], issue: "`$repeat` and `$if` work in a JSON or text body, not in a form" })
    if (value?.kind === "literal" && value.value === null)
      issues.push({
        path: [...at, "value"],
        issue: "A form value is a string, number or boolean, never null",
      })
  }
  return issues
}

/** A text body replacement is a string literal. */
function invalidTextReplacement(kind: string, value: StepValue): boolean {
  return kind === "text" && value.kind === "literal" && typeof value.value !== "string"
}

/** Secrets replace a whole string: a JSON string or a form field's text value, never a file. */
function invalidSecretReplacement(
  value: StepValue,
  context: StepContext,
  kind: string,
  target: string,
  current: unknown,
): boolean {
  return stepValueReferences(value).some(
    (reference) =>
      secretInput(reference, context) &&
      (value.kind === "interpolated" ||
        value.kind === "selection" ||
        value.kind === "template" ||
        !secretBodyTarget(kind, target) ||
        typeof current !== "string" ||
        !wholeSecret(reference, context)),
  )
}

/** Where a body can hold a secret: any JSON string, or the text value of a form field. */
export function secretBodyTarget(kind: string, target: string): boolean {
  if (kind === "json") return true
  return (kind === "urlencoded" || kind === "multipart") && FORM_VALUE_TARGET.test(target)
}
const FORM_VALUE_TARGET = /^\/(?:0|[1-9][0-9]*)\/value$/u

/** Existing leaves are replaceable; secrets retain their own placement authority. */
export function replacementIssues(
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  path: Path,
): Issue[] {
  const issues = formStepIssues(step, operation, path)
  const body = operation.body
  const secretPointers = new Set(
    operation.secrets.flatMap((reference) =>
      reference.placement.kind === "json_body" ? [reference.placement.pointer] : [],
    ),
  )
  const targets = new Set<string>()
  for (const [index, replacement] of step.replacements.entries()) {
    const at = [...path, "replacements", index]
    if (body === undefined || (body.kind === "text" && replacement.target !== "")) {
      issues.push({
        path: [...at, "target"],
        issue: `Operation \`${step.operationId}\` has no structured body to replace values in`,
      })
      continue
    }
    // После `add` и `remove` места тела уже другие: их видит только движок.
    const edited = step.replacements.slice(0, index).some(({ mode }) => mode !== undefined)
    if (replacement.mode === undefined && targets.has(replacement.target))
      issues.push({ path: [...at, "target"], issue: "Each body value is replaced at most once" })
    if (replacement.mode === undefined) targets.add(replacement.target)
    const current = jsonPointerValue(body.value, replacement.target)
    if (current === undefined && replacement.mode === undefined && !edited)
      issues.push({
        path: [...at, "target"],
        issue: `The JSON body of operation \`${step.operationId}\` has no value at \`${replacement.target}\`; replace an existing value`,
      })
    if (secretPointers.has(replacement.target))
      issues.push({
        path: [...at, "target"],
        issue: "A secret of the operation fills this value; a step cannot replace it",
      })
    const leaves = Result.getOrElse(parseStepValues(replacement.value), () => [])
    if (body.kind !== "json" && (replacement.mode !== undefined || leaves.some((leaf) => leaf.path.length > 0)))
      issues.push({ path: at, issue: "Only a JSON body takes a list, an object, `add` or `remove`" })
    for (const { path: inside, value } of leaves) {
      const here = [...at, "value", ...inside]
      if (invalidTextReplacement(body.kind, value))
        issues.push({ path: here, issue: "A text body replacement is a string or runtime expression" })
      if (value.kind === "literal") continue
      if (responseReferences(value).length > 0)
        issues.push({
          path: here,
          issue: "A request cannot read its own response: take an output of an earlier step",
        })
      for (const reference of stepValueReferences(value)) issues.push(...referenceIssues(reference, context, here))
      const place = inside.length > 0 || replacement.mode === "add" ? "" : current
      if (invalidSecretReplacement(value, context, body.kind, replacement.target, place))
        issues.push({
          path: here,
          issue:
            "A body secret replaces a whole existing string: a JSON string or a form field's text value (`/<index>/value`)",
        })
    }
  }
  return issues
}

/** A materialized request body must never become a way to export AccountSecret values. */
export function requestBodyPrivacyIssues(
  value: unknown,
  operation: StepOperationShape,
  context: StepContext,
  path: Path,
): Issue[] {
  const secretInputs =
    Object.values(context.businessOperation.inputs).some(isSecretInput) ||
    Object.values(context.businessOperation.program?.workflows ?? {}).some((workflow) =>
      Object.values(workflow.inputs).some(isSecretInput),
    )
  const encoded = JSON.stringify(value)
  const headerNames = operation.secrets.flatMap((secret) =>
    secret.placement.kind === "header" ? [secret.placement.name.toLowerCase()] : [],
  )
  if (headerNames.some((name) => encoded.toLowerCase().includes(`$request.header.${name}`)))
    return [{ path, issue: "Request header expressions cannot extract an AccountSecret header" }]
  if (
    (secretInputs || operation.secrets.some((secret) => secret.placement.kind !== "header")) &&
    JSON.stringify(value).includes("$request.body")
  )
    return [
      {
        path,
        issue: "Request body expressions cannot extract a body in a workflow with AccountSecret bindings",
      },
    ]
  return []
}

/**
 * Criteria and outputs read what the response has: a status criterion holds for at least one
 * expected status of the operation, and HEAD has no body.
 */
export function responseIssues(step: BusinessOperationStep, operation: StepOperationShape, path: Path): Issue[] {
  const issues: Issue[] = []
  for (const [index, criterion] of step.successCriteria.entries())
    if (
      isStatusCriterion(criterion) &&
      !operation.expectedStatuses.some((status) => statusCriterionHolds(criterion, status))
    )
      issues.push({
        path: [...path, "successCriteria", index],
        issue: `\`$statusCode ${criterion.op} ${criterion.right}\` holds for none of the expected statuses ${operation.expectedStatuses.join(", ")} of operation \`${step.operationId}\`; the step could never succeed`,
      })
  for (const [name, output] of Object.entries(step.outputs)) {
    const selector = outputContext(output)
    if (
      selector.startsWith("$session.") &&
      step.stream === undefined &&
      step.grpc?.capture === undefined &&
      step.websocket === undefined
    )
      issues.push({
        path: [...path, "outputs", name],
        issue: "`$session.<name>` is only available in outputs of a streaming, gRPC or WebSocket step with `capture`",
      })
    if (selector.startsWith("$stream.") && step.stream === undefined)
      issues.push({
        path: [...path, "outputs", name],
        issue: "`$stream.<field>` is only available in outputs of a streaming step",
      })
  }
  if (operation.method !== "HEAD") return issues
  const readsBody = (selector: string | OutputSelector): boolean =>
    (typeof selector === "string" && hasCall(selector)
      ? (Result.getOrUndefined(Result.map(parseStepValue(selector), responseReferences)) ?? [])
      : [outputContext(selector)]
    ).some((expression) => Result.getOrUndefined(parseResponseSelector(expression))?.kind === "body")
  for (const [index, criterion] of step.successCriteria.entries())
    if (readsBody(criterion.left))
      issues.push({ path: [...path, "successCriteria", index, "left"], issue: "HEAD has no body" })
  for (const [index, check] of (step.checks ?? []).entries())
    if (readsCheckBody(check)) issues.push({ path: [...path, "checks", index], issue: "HEAD has no body" })
  for (const [name, selector] of Object.entries(step.outputs))
    if (readsBody(selector)) issues.push({ path: [...path, "outputs", name], issue: "HEAD has no body" })
  return issues
}

/** `person` and `address` have fields, the other types are one text; a wrong field is found before the run. */
function fakeFieldIssues(
  input: Extract<DataGenerator, { kind: "fake" }>,
  reference: Extract<ValueReference, { kind: "input" }>,
  path: Path,
): Issue[] {
  const fields: readonly string[] =
    input.type === "person"
      ? FAKE_OBJECTS.person.filter((field) => field !== "middle_name" || input.locale === "ru")
      : input.type === "address"
        ? FAKE_OBJECTS.address
        : []
  if (reference.pointer === "" || fields.includes(reference.pointer.slice(1))) return []
  return [
    {
      path: [...path],
      issue:
        fields.length === 0
          ? `\`$inputs.${reference.name}\` is one text (${input.type}): it has no fields`
          : `${input.type} has no field \`${reference.pointer.slice(1)}\`: ${fields.join(", ")}`,
    },
  ]
}

/** What a one-time code reads: its key and its number. */
const totpReferences = (input: Extract<DataGenerator, { kind: "totp" }>): readonly ValueReference[] =>
  [input.secret, input.counter ?? 0].flatMap((value) => {
    const parsed = parseStepValue(value)
    return Result.isSuccess(parsed) ? stepValueReferences(parsed.success) : []
  })

/** The input rules: `pick` names a step output, a template only literals and generated inputs. */
export function inputIssues(
  businessOperation: StepContext["businessOperation"],
  outputs: ReadonlyMap<string, readonly string[]>,
): Issue[] {
  return Object.entries(businessOperation.inputs).flatMap(([name, generator]): Issue[] => {
    const at = ["inputs", name]
    switch (generator.kind) {
      case "pick":
        return pickIssues(generator.from, [...at, "from"], outputs)
      case "choice":
        return typeof generator.values === "string" ? pickIssues(generator.values, [...at, "values"], outputs) : []
      case "totp":
        return totpReferences(generator).flatMap((reference) =>
          reference.kind !== "input"
            ? []
            : !Object.hasOwn(businessOperation.inputs, reference.name)
              ? [{ path: [...at, "secret"], issue: `\`$inputs.${reference.name}\` is not declared here` }]
              : businessOperation.inputs[reference.name]!.kind === "totp"
                ? [{ path: [...at, "secret"], issue: "A one-time code cannot be the key of another" }]
                : [],
        )
      case "get":
        return storeKeyIssues(generator.key ?? "", [...at, "key"], businessOperation.inputs, outputs)
      case "template":
        return templateIssues(generator.parts, at, businessOperation.inputs)
      // The data file and columns of a row, and setup outputs, are checked with the Workload's content.
      case "row":
      case "setup":
      case "take":
      case "peek":
      case "size":
      case "counter":
      case "pkce":
      case "string":
      case "bytes":
      case "fake":
      case "uuid":
      case "iteration":
      case "user":
      case "userIteration":
      case "naughty":
      case "random":
      case "date":
      case "secret":
        return []
    }
  })
}

/** The key of a map reads declared inputs and step outputs. */
function storeKeyIssues(
  key: string,
  path: PropertyKey[],
  inputs: StepContext["businessOperation"]["inputs"],
  outputs: ReadonlyMap<string, readonly string[]>,
): Issue[] {
  const parsed = parseStepValue(key)
  if (Result.isFailure(parsed)) return [{ path, issue: parsed.failure }]
  return stepValueReferences(parsed.success).flatMap((reference) => {
    if (reference.kind === "input" && !Object.hasOwn(inputs, reference.name))
      return [{ path, issue: `\`$inputs.${reference.name}\` is not declared here` }]
    if (reference.kind === "input" && isSecretInput(inputs[reference.name]))
      return [{ path, issue: "secret_in_store: a store keeps no secret, not even in a key" }]
    if (reference.kind === "step_output" && outputs.get(reference.stepId)?.includes(reference.output) !== true)
      return [{ path, issue: `No step gives \`$steps.${reference.stepId}.outputs.${reference.output}\`` }]
    return []
  })
}

/** `pick` draws from a step output this business operation declares. */
function pickIssues(from: string, at: PropertyKey[], outputs: ReadonlyMap<string, readonly string[]>): Issue[] {
  const source = Result.getOrUndefined(parseValueReference(from))
  if (source?.kind !== "step_output") return []
  return outputs.get(source.stepId)?.includes(source.output) === true
    ? []
    : [
        {
          path: at,
          issue: `\`${at.at(-1) === "values" ? "choice" : "pick"}\` draws from \`$steps.${source.stepId}.outputs.${source.output}\`, which no step of this business operation declares`,
        },
      ]
}

/** A template is literals and whole generated inputs, within its literal-character bound. */
function templateIssues(
  parts: readonly string[],
  at: PropertyKey[],
  inputs: StepContext["businessOperation"]["inputs"],
): Issue[] {
  const issues: Issue[] = []
  let characters = 0
  for (const [index, part] of parts.entries()) {
    const parsedPart = parseTemplatePart(part)
    if (Result.isFailure(parsedPart)) {
      issues.push({ path: [...at, "parts", index], issue: parsedPart.failure })
      continue
    }
    const value = parsedPart.success
    if (value.kind === "literal") characters += value.text.length
    else if (!isGeneratedPart(value, inputs))
      issues.push({
        path: [...at, "parts", index],
        issue:
          "A template part is a literal or a whole `uuid`, `iteration`, `user`, `userIteration`, `counter`, `string`, `bytes`, `random` or `date` input",
      })
  }
  if (characters > bounds.templateCharacters)
    issues.push({
      path: [...at, "parts"],
      issue: `A template has at most ${bounds.templateCharacters} literal characters`,
    })
  return issues
}

const PKCE_FIELDS: ReadonlySet<string> = new Set(["/challenge", "/method", "/state", "/nonce", "/verifier"])
const TEMPLATE_KINDS: ReadonlySet<string> = new Set([
  "uuid",
  "iteration",
  "user",
  "userIteration",
  "random",
  "date",
  "counter",
  "string",
  "bytes",
  "fake",
])

/** A template reference that reads a whole input of `TEMPLATE_KINDS`. */
function isGeneratedPart(
  value: Exclude<Extract<ReturnType<typeof parseTemplatePart>, { _tag: "Success" }>["success"], { kind: "literal" }>,
  inputs: StepContext["businessOperation"]["inputs"],
): boolean {
  if (value.kind !== "input" || value.pointer !== "" || !Object.hasOwn(inputs, value.name)) return false
  const kind = inputs[value.name]?.kind
  return kind !== undefined && TEMPLATE_KINDS.has(kind)
}

/** An output computed from values, not only the response, reads declared values, and never a secret: an output may go to any request. */
export function outputValueIssues(text: string, context: StepContext, path: Path): Issue[] {
  const value = Result.getOrUndefined(parseStepValue(text))
  if (value === undefined) return []
  const references = stepValueReferences(value)
  return [
    ...references.flatMap((reference) => referenceIssues(reference, context, path)),
    ...(references.some((reference) => secretInput(reference, context))
      ? [{ path, issue: "An AccountSecret cannot be exported as a step output" }]
      : []),
  ]
}

/** Проверка читает ответ, входы и прежние шаги; секрет в ожидаемом движок скрывает сам. */
export function checkIssues(step: BusinessOperationStep, context: StepContext, path: Path): Issue[] {
  return (step.checks ?? []).flatMap((check, index) =>
    checkExpressions(check).flatMap(({ path: within, text }): Issue[] => {
      if (Result.isSuccess(parseResponseSelector(text))) return []
      const at = [...path, "checks", index, ...within]
      const value = parseStepValue(text)
      if (Result.isFailure(value)) return [{ path: at, issue: value.failure }]
      return stepValueReferences(value.success).flatMap((reference) => referenceIssues(reference, context, at))
    }),
  )
}

export const unknownCookieOperation = (operation: string, path: Path): Issue => ({
  path,
  issue: `\`operation\` names \`${operation}\`, which no step of this scenario sends`,
})
