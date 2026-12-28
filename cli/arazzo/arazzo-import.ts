import { ProtoSchemas, type ProtoSchema } from "../protobuf-schema.js"
import { sessionDocumentIssues } from "./session-step.js"
import { storeInput } from "./store-settings.js"
import { compileWebsocket, expandSeats, websocketDocumentIssues } from "./websocket-step.js"
import { mediaDocumentIssues } from "./media-step.js"
import { compileVoice, voiceDocumentIssues } from "./voice-step.js"
import { roomDocumentIssues } from "./room-step.js"
import { inputNameOf, roomSizeOf, wholeInputOf } from "./document-steps.js"
import { DEFAULT_STEP_TIMEOUT_MS, type QueryStyle, type StepHttp } from "../../shared/program/step-http.js"
import { NAME } from "../../shared/program/ids.js"
import { usesStepChecks } from "../../shared/program/response-checks.js"
import { planChecks } from "./step-checks.js"
import { AnswerSchemas, SCHEMA_FILE, type AnswerSchemaSources, type SchemaIssue } from "../answer-schemas.js"
import {
  expandStatuses,
  ruleApplies,
  ruleText,
  statusesText,
  withDefaults,
  type PlacedCheck,
} from "./default-checks.js"
import {
  compileStreamConfig,
  streamDocumentIssues,
  streamFormatOf,
  streamHoldMsOf,
  streamReferences,
} from "./stream-step.js"
import { Option, Predicate, Result } from "effect"
import {
  importWorkflowBusinesses,
  roleWorkflowIds,
  rootWorkflowIds,
  splitLimits,
  structuredWorkflowIds,
  withCalled,
} from "./workflow-import.js"
import { clientStepKey, resolveClientSettings, type ResolvedClientSettings } from "../client.js"
import { inlineArazzoComponents } from "./local-components.js"
import { decodeStrictResult, canonicalJson, stableStringCompare } from "../contracts/index.js"
import {
  ARAZZO_IMPORT_VERSION,
  ARAZZO_LOAD_KEY,
  arazzoDocumentSchema,
  impliedStatusCriteria,
  isStatusCriterion,
  jsonPointer,
  jsonPathTargetPointers,
  selectionKind,
  isJsonSelector,
  parseCondition,
  parseOperationPath,
  parseStatusCondition,
  operationValueMaxLength,
  parameterItems,
  schemaRefusalIssues,
  workflowInputNames,
  type ArazzoDocument,
  type ArazzoDocumentStep,
  type ArazzoImportRefusal,
  type ArazzoLoadData,
  type HttpMethod,
  type RefusalIssue,
} from "../contracts/index.js"
import { sendsNothing } from "./step-flow.js"
import { pageForms } from "./page-forms.js"
import { applyDefaults } from "./step-defaults.js"
import { expandTransactions } from "./transaction.js"
import { layoutBlocks, type BlockLayout } from "./step-blocks.js"
import { wireSecrets, wireSteps } from "./wire-step.js"
import { decodeStep, protobufStep } from "./protobuf-step.js"
import { type AuthoredGrpc, binaryMetadata, grpcStep } from "./grpc-step.js"
import { GRPC_CONTENT_TYPE } from "../../shared/program/grpc.js"
import type { StepGrpc, StepSession } from "../../shared/program/program.js"
import { PROTOBUF_CONTENT_TYPE, type StepDecode, type StepProtobuf } from "../../shared/program/program.js"
import { expandMixVariants } from "./mix-variants.js"
import { hoistUserSteps } from "./user-steps.js"
import { abortIssue, planQuery, timeoutsIssue } from "./http-settings.js"
import { parseCall } from "../../shared/program/functions.js"
import { bodyNode, hasBodyNode, isBodyTemplate } from "../../shared/program/body-nodes.js"
import { MULTIPART_TYPES } from "../../shared/program/request-forms.js"
import { settingSecrets } from "../../shared/program/http-settings.js"
import type { traceSettingSchema } from "../../shared/program/trace-settings.js"
import { resolveLoadSettings, type LoadSettings } from "./load-settings.js"
import { type Json, type JsonObject, type Path, ownValue, stripExtensions, Origins } from "./arazzo-document.js"
import { jsonPathRegexRefusal, regexSelectorRefusal, replaceRefusal } from "../../shared/program/engine-regex.js"
import {
  type Bindings,
  type Located,
  type Literal,
  type StepParameter,
  type StepReplacement,
  type Criterion,
  type Body,
  type Occurrence,
  type ArazzoImport,
  leafDifferences,
  statusOf,
  literalKey,
  headerKey,
  bodyKey,
  type Shared,
  sharedOf,
} from "./arazzo-occurrences.js"
export { type ArazzoImport } from "./arazzo-occurrences.js"

/** A step of the Workload input as the import builds it: its values stay typed for the import's own checks. */
type StepValues = Record<string, Json> & {
  readonly parameters: ReadonlyArray<{ in: string; name: string; value: Json }>
  readonly replacements: ReadonlyArray<Omit<StepReplacement, "at">>
}
/** Статусы не из условия `$statusCode`: свои у шага или из правила документа. */
type ExpectedStatuses = Readonly<{ statuses: readonly [number, ...number[]]; at: Path; own: boolean }>
/** Проверка в форме LOAD/ читает тело; выражения внутри неё не разбираются. */
const checkReadsBody = (check: Json): boolean => {
  if (!Predicate.isObject(check)) return false
  const { any, kind, expected, on } = check as JsonObject
  if (Array.isArray(any)) return any.some(checkReadsBody)
  return (
    !["duration", "body_size", "cache", "hash"].includes(String(kind)) &&
    (kind !== "content_type" || expected === "json") &&
    (kind !== "text_matches" || on === undefined)
  )
}
/** A secret an operation places for every step. */
type PlacedSecret = { name: string; placement: JsonObject }
/** An operation of the Workload input as the import builds it. */
type OperationValues = Record<string, Json> & { readonly secrets: readonly PlacedSecret[] }

/** Проверки едут у шагов, если хоть у одного шага операции есть общие проверки или то, чего нет у `responseChecks`. */
const checksAtSteps = (group: readonly Occurrence[]): boolean =>
  group.some(({ checks }) => checks?.items !== undefined || usesStepChecks(checks?.value))

/**
 * Arazzo → Workload input: the subset document decodes strictly, maps to the encoded Workload
 * input, and remembers where each Workload field came from, so the Workload schema's refusals
 * point into the Arazzo document.
 *
 * Arazzo puts an operation's literals and a step's in one list, so the import normalizes: what
 * every step of an operation sends alike belongs to the operation, the rest to the step. That
 * changes no request.
 */

const L = ARAZZO_LOAD_KEY
/** `x-amz-json` — запросы SQS, Kinesis и EventBridge. */
const JSON_CONTENT_TYPE = /^application\/(?:(?:[a-z0-9.+-]*\+)?json|x-amz-json-1\.[01])(?:\s*;|$)/iu
const PAYLOAD_EXPRESSION =
  /^\$\$|\{\$\$|(?:^|\{)\$(?:(?:fn|user|inputs|steps|workflows|outputs|response|request|room|run|workflow|step)\.|(?:url|method|statusCode)(?:$|\}))/u
const PREFIXED_SECRET = new RegExp(`^([^{}$][^{}]*)\\{\\$inputs\\.(${NAME})\\}$`, "su")

/** A text body is a node, or a list of texts and nodes written one after another. */
const textTemplate = (payload: unknown): boolean =>
  bodyNode(payload) !== undefined ||
  (Array.isArray(payload) &&
    hasBodyNode(payload) &&
    payload.every((part) => typeof part === "string" || bodyNode(part) !== undefined))

/** The secret a value is as a whole (`$inputs.<name>` bound to a secret). */
function secretInput(value: unknown, bindings: Bindings): Readonly<{ input: string; secret: string }> | undefined {
  const input = wholeInputOf(value)
  const secret = input === undefined ? undefined : bindings.secrets.get(input)
  return input === undefined || secret === undefined ? undefined : { input, secret }
}

/** Maps a decoded document to a Workload input, collecting issues and conflicts by pointer. */
class Importer {
  readonly issues: RefusalIssue[] = []
  readonly conflicts: RefusalIssue[] = []
  readonly origins = new Origins()
  /** Строки для вывода `check`: развёрнутые статусы и охват правил. */
  readonly notes: string[] = []
  private readonly ruleSteps: Record<number, Readonly<{ matched: number; applied: number; reads: readonly string[] }>> =
    {}
  private readonly load: ArazzoLoadData
  private readonly sources: readonly string[]
  private readonly bindings = new Map<string, Bindings>()
  /** The workflows the structured interpreter runs. */
  private readonly structured: ReadonlySet<string>
  private readonly client: ResolvedClientSettings

  constructor(
    private readonly document: ArazzoDocument,
    private readonly settings: LoadSettings,
    private readonly layout: BlockLayout,
    readonly protos: ProtoSchemas,
    private readonly binaryFiles: Readonly<
      Record<string, Readonly<{ filename?: string; contentType: string; content: string }>>
    > = {},
    readonly schemas: AnswerSchemas = new AnswerSchemas({ files: new Map(), openapi: undefined }),
  ) {
    this.load = document[ARAZZO_LOAD_KEY]
    this.structured = structuredWorkflowIds(document)
    this.sources = document.sourceDescriptions.map((item) => item.name)
    this.client = resolveClientSettings(document)
    this.issues.push(...this.client.issues)
  }

  private issue(path: Path, message: string): void {
    this.issues.push({ pointer: jsonPointer(path), message })
  }

  private conflict(path: Path, message: string): void {
    this.conflicts.push({ pointer: jsonPointer(path), message })
  }

  /** The bindings of one workflow, checked against its `inputs` JSON Schema. */
  private bindingsOf(workflow: ArazzoDocument["workflows"][number], index: number): Bindings {
    const { workflowId } = workflow
    // A workflow the load block writes no inputs for binds none.
    const entry = new Map(Object.entries(this.load.inputs)).get(workflowId)
    const written: Readonly<Record<string, Json>> = entry === undefined ? {} : entry
    const bindings = this.classifiedBindings(workflowId, written)
    this.bindingCoverage(workflow, index, written)
    return bindings
  }

  /** Each written binding as a generator or a secret generator. */
  private classifiedBindings(workflowId: string, written: Readonly<Record<string, Json>>): Bindings {
    const generators = new Map<string, Json>()
    const secrets = new Map<string, string>()
    for (const [name, binding] of Object.entries(written)) {
      const kind = Predicate.isObject(binding) ? binding["kind"] : undefined
      if (kind === "field") {
        this.issue(
          [L, "inputs", workflowId, name],
          "The `field` generator is gone: drop this input and read the column as `$inputs.<row input>#/<column>` (Arazzo 1.1)",
        )
        continue
      }
      if (kind === "secret" && Predicate.isObject(binding) && typeof binding["name"] === "string")
        secrets.set(name, binding["name"])
      const stored = storeInput(binding)
      if (Result.isFailure(stored)) {
        this.issue([L, "inputs", workflowId, name], stored.failure)
        continue
      }
      generators.set(name, stored.success as Json)
    }
    return { generators, secrets }
  }

  /** Every declared input is bound and every binding is declared. */
  private bindingCoverage(
    workflow: ArazzoDocument["workflows"][number],
    index: number,
    written: Readonly<Record<string, Json>>,
  ): void {
    const { workflowId } = workflow
    const properties = new Set(workflowInputNames(workflow.inputs))
    for (const name of properties)
      if (!Object.hasOwn(written, name) && Object.hasOwn(this.load.mix, workflowId))
        this.issue(
          ["workflows", index, "inputs", "properties", name],
          `Input \`${name}\` has no binding: declare its generator under ${L}.inputs.${workflowId}.${name}`,
        )
    for (const name of Object.keys(written))
      if (!properties.has(name))
        this.issue(
          [L, "inputs", workflowId, name],
          `Input \`${name}\` is not declared in the workflow's \`inputs\` properties`,
        )
  }

  /** The source, method and path a step's operation reference names. */
  private target(
    step: ArazzoDocumentStep,
    at: Path,
    named: HttpMethod | undefined,
  ): Readonly<{ source: string; method: HttpMethod; path: string; at: Path }> | undefined {
    if (step.operationPath !== undefined) {
      const parsed = parseOperationPath(step.operationPath, this.sources)
      if (Result.isFailure(parsed)) {
        this.issue([...at, "operationPath"], parsed.failure)
        return undefined
      }
      const method = parsed.success.method ?? named
      if (method !== undefined && (parsed.success.method === undefined || named === undefined))
        return { ...parsed.success, method, at: [...at, "operationPath"] }
      this.issue(
        method === undefined ? [...at, "operationPath"] : [...at, L, "method"],
        method === undefined
          ? `The operationPath names no method: end it with one, e.g. \`/get\`, or write \`${L}: {method: PURGE}\` on the step`
          : `The operationPath already names the method ${method}: drop \`method\`, or end the operationPath at the path`,
      )
      return undefined
    }
    // openapi-link.ts has turned every operationId it could resolve into an operationPath and refused the others.
    if (step.operationId !== undefined) this.issue([...at, "operationId"], "This operationId is not resolved")
    return undefined
  }

  private located(
    table: ArazzoLoadData["checks"],
    name: "checks" | "businessRefusals" | "limits",
    workflowId: string,
    stepId: string,
  ): Located<{ value: Json }> | undefined {
    const value = ownValue(ownValue(table, workflowId), stepId)
    return value === undefined ? undefined : { value, at: [L, name, workflowId, stepId] }
  }

  private parameters(step: ArazzoDocumentStep, at: Path, bindings: Bindings, occurrence: Occurrence): void {
    const { query } = this.settings.compile.step(occurrence.workflowIndex, occurrence.stepIndex)
    for (const name of Object.keys(query))
      if (!step.parameters.some((parameter) => parameter.in === "query" && parameter.name === name))
        this.issue([...at, L, "query", name], `The step has no query parameter \`${name}\``)
    const seen = new Set<string>()
    for (const [index, parameter] of step.parameters.entries()) {
      const where = [...at, "parameters", index]
      const key = `${parameter.in}\u0000${parameter.in === "header" ? parameter.name.toLowerCase() : parameter.name}`
      if (seen.has(key)) {
        this.issue(
          [...where, "name"],
          `${parameter.in} parameter \`${parameter.name}\` is filled twice; (name, in) is unique and header names ignore case`,
        )
        continue
      }
      seen.add(key)
      this.parameter(parameter, where, step, bindings, occurrence, ownValue(query, parameter.name))
    }
  }

  /**
   * One parameter of a step: refused as a second Content-Type, a secret header, an operation
   * literal (a short literal outside the path), else a step parameter with its inputs joined.
   */
  private parameter(
    parameter: ArazzoDocumentStep["parameters"][number],
    where: Path,
    step: ArazzoDocumentStep,
    bindings: Bindings,
    occurrence: Occurrence,
    written: QueryStyle | undefined,
  ): void {
    const { in: placement } = parameter
    const { grpc } = this.settings.compile.step(occurrence.workflowIndex, occurrence.stepIndex)
    const value = grpc ? binaryMetadata(parameter.name, parameter.value) : parameter.value
    if (placement === undefined)
      return this.issue([...where, "in"], "An HTTP parameter declares its path, query or header location")
    const expression = isJsonSelector(value) || (typeof value === "string" && PAYLOAD_EXPRESSION.test(value))
    const style = placement === "query" && written !== undefined ? planQuery(written) : undefined
    const header = placement === "header"
    if (header && step.requestBody !== undefined && parameter.name.toLowerCase() === "content-type")
      return this.issue(
        [...where, "name"],
        "With a requestBody the Content-Type is its contentType, not a header parameter",
      )
    if (
      header &&
      typeof value === "string" &&
      expression &&
      this.secretHeader(parameter.name, value, bindings, where, occurrence)
    )
      return
    if (
      (placement === "query" || placement === "header") &&
      !expression &&
      style === undefined &&
      typeof value === "string" &&
      value.length <= operationValueMaxLength
    ) {
      occurrence.literals.push({ in: placement, name: parameter.name, value, at: where })
      return
    }
    occurrence.parameters.push({
      ...parameter,
      in: placement,
      value,
      ...(style === undefined ? {} : { style }),
      at: where,
    })
  }

  /** A header filled by a secret input, whole or after a literal prefix; false for another value. */
  private secretHeader(name: string, value: string, bindings: Bindings, at: Path, occurrence: Occurrence): boolean {
    const prefixed = PREFIXED_SECRET.exec(value)
    const found = secretInput(prefixed === null ? value : `$inputs.${prefixed[2]}`, bindings)
    if (found === undefined) return false
    occurrence.secretHeaders.push({ name, prefix: prefixed?.[1], ...found, at })
    return true
  }

  private requestBody(
    step: ArazzoDocumentStep,
    at: Path,
    bindings: Bindings,
    occurrence: Occurrence,
  ): Body | undefined {
    if (step.requestBody === undefined) return undefined
    const { codec } = this.settings.compile.step(occurrence.workflowIndex, occurrence.stepIndex)
    const body = codec === undefined ? step.requestBody : { ...step.requestBody, contentType: codec.contentType }
    const bodyAt = [...at, "requestBody"]
    this.bodyReplacements(body.replacements, bodyAt, bindings, occurrence, body.payload)
    const { contentType } = body
    if (contentType !== undefined) {
      const parameter: Literal = {
        in: "header",
        name: "content-type",
        value: contentType,
        at: [...bodyAt, "contentType"],
      }
      // Operation headers are bounded by `operationValueMaxLength`; longer valid step literals stay local.
      if (contentType.length <= operationValueMaxLength) occurrence.literals.push(parameter)
      else occurrence.parameters.push(parameter)
    }
    const normalized = codec === undefined ? this.bodyOf(body, bodyAt) : this.messageOf(body, codec.body, bodyAt)
    if (Option.isNone(normalized)) return undefined
    const selected = normalized.value
    const payloadWrites: StepReplacement[] = []
    if (bodyNode(body.payload) === "if")
      this.issue([...bodyAt, "payload"], "`$if` removes a key or a list element: it cannot be the whole body")
    if (selected.kind === "text" && typeof body.payload !== "string") {
      occurrence.replacements.unshift({ target: "", value: body.payload as Json, at: [...bodyAt, "payload"] })
      return selected
    }
    const walk = (value: Json, path: readonly PropertyKey[]): Json => {
      if (path.length > 64) {
        this.issue([...bodyAt, "payload"], "A selected payload has at most 64 levels")
        return null
      }
      if (isBodyTemplate(value)) {
        if (step["x-capacitylab-websocket"] !== undefined)
          this.issue([...bodyAt, "payload"], "`$repeat` and `$if` work in a request body, not in WebSocket messages")
        payloadWrites.push({ target: jsonPointer(path), value, at: [...bodyAt, "payload", ...path] })
        return null
      }
      if (isJsonSelector(value) || (typeof value === "string" && PAYLOAD_EXPRESSION.test(value))) {
        const target = jsonPointer(path)
        const secret = secretInput(value, bindings)
        if (secret !== undefined) {
          occurrence.secretBodies.push({ pointer: target, ...secret, at: [...bodyAt, "payload", ...path] })
          return ""
        }
        if (!occurrence.replacements.some((replacement) => replacement.target === target))
          payloadWrites.push({
            target,
            value,
            at: [...bodyAt, "payload", ...path],
          })
        return selected.kind === "json" && typeof value !== "string" ? null : ""
      }
      if (Array.isArray(value)) return value.map((item: Json, index) => walk(item, [...path, index]))
      if (Predicate.isObject(value))
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item as Json, [...path, key])]))
      return value
    }
    const value = walk(selected.value, [])
    // Native payload values precede explicit replacements, including replacement of an ancestor.
    occurrence.replacements.unshift(...payloadWrites)
    return selected.kind === "text"
      ? { ...selected, value: typeof value === "string" ? value : selected.value }
      : { ...selected, value }
  }

  /** A replacement filled by a whole secret input is a secret body; any other is a step value. */
  private bodyReplacements(
    replacements: NonNullable<ArazzoDocumentStep["requestBody"]>["replacements"],
    bodyAt: Path,
    bindings: Bindings,
    occurrence: Occurrence,
    payload: unknown,
  ): void {
    for (const [index, replacement] of replacements.entries()) {
      const where = [...bodyAt, "replacements", index]
      const targets =
        replacement.targetSelectorType !== undefined && selectionKind(replacement.targetSelectorType) === "jsonpath"
          ? jsonPathTargetPointers(replacement.target, payload)
          : [replacement.target]
      const target = targets[0]
      if (target === undefined) {
        this.issue(
          [...where, "target"],
          "A JSONPath replacement target must resolve to a singular static name/index path in the admitted payload",
        )
        continue
      }
      const mode = replacement.mode === "replace" ? undefined : replacement.mode
      const secret = mode === undefined ? secretInput(replacement.value, bindings) : undefined
      if (secret !== undefined) {
        occurrence.secretBodies.push({ pointer: target, ...secret, at: where })
        continue
      }
      occurrence.replacements.push({
        target,
        value: replacement.value ?? null,
        ...(mode === undefined ? {} : { mode }),
        ...(replacement.when === undefined ? {} : { when: replacement.when }),
        at: where,
      })
    }
  }

  /** The body by content type: JSON with a payload, text as a string, untyped JSON. */
  /** Сообщение gRPC без схемы: вид называет `codec`, а не тип тела. */
  private messageOf(
    { contentType, payload }: NonNullable<ArazzoDocumentStep["requestBody"]>,
    codec: "json" | "text" | "bytes",
    bodyAt: Path,
  ): Option.Option<Body> {
    const at = [...bodyAt, "payload"]
    // Пустое сообщение назовёт grpc-step.ts.
    if (payload === undefined) return Option.none()
    if (codec === "json") return Option.some({ kind: "json", value: payload, contentType, at })
    if (codec === "text" && (typeof payload === "string" || textTemplate(payload)))
      return Option.some({ kind: "text", value: typeof payload === "string" ? payload : "", contentType, at })
    const bytes = codec === "bytes" ? (binaryPayload(payload) ?? base64Payload(payload)) : undefined
    if (bytes !== undefined) return Option.some({ kind: "binary", value: bytes, contentType, at })
    this.issue(
      at,
      codec === "text"
        ? "A text message is a string payload"
        : "A message of bytes is `{base64: …}` or `{file: <binary data name>}`",
    )
    return Option.none()
  }

  private bodyOf(body: NonNullable<ArazzoDocumentStep["requestBody"]>, bodyAt: Path): Option.Option<Body> {
    const { contentType, payload } = body
    const mediaType = contentType?.split(";")[0]?.trim().toLowerCase()
    if (
      Array.isArray(payload) &&
      mediaType !== undefined &&
      (mediaType === "application/x-www-form-urlencoded" || MULTIPART_TYPES.includes(mediaType))
    )
      return Option.some({
        kind: mediaType.startsWith("multipart/") ? "multipart" : "urlencoded",
        value: payload,
        contentType,
        at: [...bodyAt, "payload"],
      })
    const message = contentType !== undefined && PROTOBUF_CONTENT_TYPE.test(contentType) && typeof payload !== "string"
    if (contentType !== undefined && (JSON_CONTENT_TYPE.test(contentType) || message)) {
      if (payload !== undefined)
        return Option.some({
          kind: "json",
          value: payload,
          contentType,
          at: [...bodyAt, "payload"],
        })
      this.issue([...bodyAt, "payload"], "A JSON request body declares its payload")
      return Option.none()
    }
    const bytes = binaryPayload(payload)
    if (bytes !== undefined && contentType !== undefined)
      return Option.some({ kind: "binary", value: bytes, contentType, at: [...bodyAt, "payload"] })
    if (contentType !== undefined && textTemplate(payload))
      return Option.some({ kind: "text", value: "", contentType, at: [...bodyAt, "payload"] })
    if (typeof payload === "string")
      return Option.some({ kind: "text", value: payload, contentType, at: [...bodyAt, "payload"] })
    if (payload === undefined) {
      this.issue([...bodyAt, "payload"], "A request body declares its payload")
      return Option.none()
    }
    if (contentType === undefined)
      return Option.some({ kind: "json", value: payload, contentType, at: [...bodyAt, "payload"] })
    this.issue(
      [...bodyAt, "payload"],
      `A body of content type ${contentType} is text (a string payload) or a file (\`payload: {file: <binary data name>}\`)`,
    )
    return Option.none()
  }

  /** The status condition and the other criteria of a step. */
  private criteria(
    step: ArazzoDocumentStep,
    at: Path,
    workflowId: string,
    declared: ExpectedStatuses | undefined,
  ): Readonly<{ statuses: readonly [number, ...number[]]; statusAt: Path; criteria: Criterion[] }> | undefined {
    const statusIndex = step.successCriteria.findIndex(
      ({ condition, type }) =>
        (type === undefined || type === "simple") && parseStatusCondition(condition) !== undefined,
    )
    if (declared?.own === true && statusIndex !== -1)
      this.issue(
        declared.at,
        "The step names its statuses twice: keep `expectedStatuses` or the `$statusCode` condition",
      )
    const statuses = statusIndex === -1 ? declared?.statuses : statusOf(step.successCriteria, statusIndex)
    if (statuses === undefined) {
      this.issue(
        [...at, "successCriteria"],
        "A step's success criteria include its status condition, for example `$statusCode == 200` or `$statusCode == 200 || $statusCode == 201`, or its `x-capacitylab-load.expectedStatuses`",
      )
      return undefined
    }
    const criteria: Criterion[] = []
    for (const [index, { condition, type }] of step.successCriteria.entries()) {
      if (index === statusIndex || (type !== undefined && type !== "simple")) continue
      const where = [...at, "successCriteria", index]
      const parsed = parseCondition(condition)
      if (Result.isFailure(parsed)) {
        // The structured interpreter owns boolean/RHS-reference conditions. Scalar checks
        // keep their existing representation and request-level metrics.
        if (this.structured.has(workflowId)) continue
        this.issue([...where, "condition"], parsed.failure)
        continue
      }
      criteria.push({
        criterion: parsed.success,
        at: where,
      })
    }
    return {
      statuses,
      statusAt: statusIndex === -1 && declared !== undefined ? declared.at : [...at, "successCriteria", statusIndex],
      criteria,
    }
  }

  private occurrence(workflowIndex: number, stepIndex: number): Occurrence | undefined {
    const workflow = this.document.workflows[workflowIndex]
    const step = workflow?.steps[stepIndex]
    if (workflow === undefined || step === undefined) return undefined
    const at = ["workflows", workflowIndex, "steps", stepIndex]
    const bindings = this.bindings.get(workflow.workflowId) ?? this.bindingsOf(workflow, workflowIndex)
    this.bindings.set(workflow.workflowId, bindings)
    if (sendsNothing(step)) return undefined
    const target = this.target(step, at, this.settings.compile.step(workflowIndex, stepIndex).method)
    const operationId = ownValue(ownValue(this.load.stepOperations, workflow.workflowId), step.stepId) ?? step.stepId
    const rules = target === undefined ? [] : this.rulesOf(workflowIndex, stepIndex, operationId, target.path)
    const criteria = this.criteria(step, at, workflow.workflowId, this.statusesOf(workflowIndex, stepIndex, at, rules))
    if (target === undefined || criteria === undefined) return undefined
    const occurrence: Occurrence = {
      workflowIndex,
      stepIndex,
      workflowId: workflow.workflowId,
      stepId: step.stepId,
      operationId,
      at,
      targetAt: target.at,
      source: target.source,
      method: target.method,
      path: target.path,
      name: step.description ?? operationId,
      ...criteria,
      literals: [],
      secretHeaders: [],
      secretBodies: [],
      parameters: [],
      replacements: [],
      body: undefined,
      outputs: step.outputs,
      checks: this.checksOf(workflow.workflowId, step, target.method, criteria.statuses, rules),
      businessRefusals: this.located(this.load.businessRefusals, "businessRefusals", workflow.workflowId, step.stepId),
      limits: this.located(this.load.limits, "limits", workflow.workflowId, step.stepId),
    }
    this.parameters(step, at, bindings, occurrence)
    return { ...occurrence, body: this.requestBody(step, at, bindings, occurrence) }
  }

  private operationNames: ReadonlySet<string> = new Set()
  /** `trace.off` называет операции: в плане у их шагов просто `off`. */
  private traced(settings: JsonObject, operation: string): JsonObject {
    const { trace, ...http } = (settings["http"] ?? {}) as Readonly<{ trace?: typeof traceSettingSchema.Type }>
    if (trace === undefined || trace === "off") return settings
    const { off = [], ...rest } = trace
    for (const name of off)
      if (!this.operationNames.has(name))
        this.issue([L, "trace", "off"], `\`${name}\` is no operation of a step in this document`)
    return { ...settings, http: { ...http, trace: off.includes(operation) ? "off" : rest } as JsonObject }
  }

  /** Правила `defaultChecks`, под которые подходит шаг, с номером в списке. */
  private rulesOf(workflowIndex: number, stepIndex: number, operation: string, path: string): readonly number[] {
    const own = this.settings.compile.step(workflowIndex, stepIndex)
    if (!own.defaultChecks) return []
    return this.settings.compile.defaultChecks.flatMap((rule, index) => {
      if (!ruleApplies(rule, { operation, path, tags: own.tags })) return []
      const count = this.ruleSteps[index] ?? { matched: 0, applied: 0, reads: [] }
      this.ruleSteps[index] = { ...count, matched: count.matched + 1 }
      return [index]
    })
  }

  /** Статусы из настройки шага, без неё — из последнего подходящего правила. */
  private statusesOf(
    workflowIndex: number,
    stepIndex: number,
    at: Path,
    rules: readonly number[],
  ): ExpectedStatuses | undefined {
    const settings = this.settings.compile.step(workflowIndex, stepIndex)
    // Статус HTTP у gRPC всегда 200, коды называет `grpc.ok`.
    const { requestBody } = this.document.workflows[workflowIndex]!.steps[stepIndex]!
    if (settings.grpc || GRPC_CONTENT_TYPE.test(requestBody?.contentType ?? ""))
      return { statuses: [200], at: [...at, L, "grpc"], own: false }
    const own = settings.expectedStatuses
    const rule = rules.findLast((index) => this.settings.compile.defaultChecks[index]?.expectedStatuses !== undefined)
    const items = own ?? (rule === undefined ? undefined : this.settings.compile.defaultChecks[rule]?.expectedStatuses)
    if (items === undefined) return undefined
    const statuses = expandStatuses(items)
    if (Result.isFailure(statuses)) return undefined
    const stepId = this.document.workflows[workflowIndex]?.steps[stepIndex]?.stepId ?? ""
    if (own !== undefined) this.notes.push(`statuses of ${stepId}: ${statusesText(statuses.success)}`)
    return own !== undefined || rule === undefined
      ? { statuses: statuses.success, at: [...at, L, "expectedStatuses"], own: true }
      : { statuses: statuses.success, at: [L, "defaultChecks", rule, "expectedStatuses"], own: false }
  }

  /** Проверки шага: общие, которые к нему подходят, затем свои. */
  private checksOf(
    workflowId: string,
    step: ArazzoDocumentStep,
    method: HttpMethod,
    statuses: readonly number[],
    rules: readonly number[],
  ): Occurrence["checks"] {
    const own = this.located(this.load.checks, "checks", workflowId, step.stepId)
    const bodyless =
      method === "HEAD" ||
      statuses.every((status) => status === 204) ||
      step["x-capacitylab-stream"] !== undefined ||
      step["x-capacitylab-websocket"] !== undefined
    if (bodyless) return own
    const defaults = rules.flatMap((index): PlacedCheck[] => {
      const count = this.ruleSteps[index]
      const checks = this.settings.compile.defaultChecks[index]?.checks ?? []
      if (count !== undefined)
        this.ruleSteps[index] = {
          ...count,
          applied: count.applied + 1,
          reads: own === undefined && checks.some(checkReadsBody) ? [...count.reads, step.stepId] : count.reads,
        }
      return checks.map((value, item) => ({ value, at: [L, "defaultChecks", index, "checks", item] }))
    })
    if (defaults.length === 0 || (own !== undefined && !Array.isArray(own.value))) return own
    const items = withDefaults(
      defaults,
      ((own?.value ?? []) as readonly Json[]).map((value, index) => ({ value, at: [...(own?.at ?? []), index] })),
    )
    if (items.length > 50)
      this.issue(
        own?.at ?? [L, "defaultChecks"],
        `Step \`${step.stepId}\` has ${items.length} checks with the default ones, at most 50`,
      )
    return { value: items.map(({ value }) => value), at: own?.at ?? [L, "defaultChecks"], items }
  }

  /** Правило без шагов — почти всегда опечатка; остальные — в вывод `check`. */
  private ruleNotes(): void {
    const total = this.document.workflows.flatMap(({ steps }) =>
      steps.filter(({ workflowId }) => workflowId === undefined),
    ).length
    for (const [index, rule] of this.settings.compile.defaultChecks.entries()) {
      const count = this.ruleSteps[index]
      if (count === undefined) {
        this.issue([L, "defaultChecks", index, "for"], `The rule for ${ruleText(rule)} matches no step`)
        continue
      }
      const steps = rule.checks === undefined ? count.matched : count.applied
      this.notes.push(`default rule ${index + 1} (${ruleText(rule)}): ${steps} of ${total} steps`)
      if (count.reads.length > 0)
        this.notes.push(
          `warning: default rule ${index + 1} makes these steps read the response body: ${count.reads.join(", ")}`,
        )
    }
  }

  /** Keys of the per-workflow and per-step tables of the block name workflows and steps of the document. */
  private checkTables(): void {
    const steps = new Map(
      this.document.workflows.map((workflow) => [
        workflow.workflowId,
        new Set(workflow.steps.map(({ stepId }) => stepId)),
      ]),
    )
    const perWorkflow = { units: this.load.units, inputs: this.load.inputs }
    for (const [name, table] of Object.entries(perWorkflow))
      for (const workflowId of Object.keys(table))
        if (!steps.has(workflowId))
          this.issue([L, name, workflowId], `\`${workflowId}\` is no workflowId of this document`)
    const perStep = {
      stepOperations: this.load.stepOperations,
      checks: this.load.checks,
      businessRefusals: this.load.businessRefusals,
      limits: this.load.limits,
    }
    for (const [name, table] of Object.entries(perStep))
      for (const [workflowId, byStep] of Object.entries(table))
        for (const stepId of Object.keys(byStep))
          if (steps.get(workflowId)?.has(stepId) !== true)
            this.issue([L, name, workflowId, stepId], `\`${workflowId}\`/\`${stepId}\` is no step of this document`)
  }

  run(): Readonly<Record<string, Json>> {
    this.checkTables()
    const occurrences: Occurrence[] = []
    for (const [workflowIndex, workflow] of this.document.workflows.entries())
      for (const stepIndex of workflow.steps.keys()) {
        const occurrence = this.occurrence(workflowIndex, stepIndex)
        if (occurrence !== undefined) occurrences.push(occurrence)
      }
    this.ruleNotes()
    for (const [index, workflow] of this.document.workflows.entries())
      if (!this.bindings.has(workflow.workflowId))
        this.bindings.set(workflow.workflowId, this.bindingsOf(workflow, index))
    const groups = new Map<string, Occurrence[]>()
    for (const occurrence of occurrences)
      groups.set(occurrence.operationId, [...(groups.get(occurrence.operationId) ?? []), occurrence])
    this.operationNames = new Set(groups.keys())
    const steps = new Map<Occurrence, StepValues>()
    const consumed = new Map<string, Set<string>>()
    const orderedGroups =
      this.structured.size > 0
        ? [...groups.entries()].sort(([left], [right]) => stableStringCompare(left, right)).map(([, group]) => group)
        : [...groups.values()]
    const operations = orderedGroups.map((group, operationIndex) =>
      this.operation(group, operationIndex, steps, consumed),
    )
    return this.workload(operations, steps, consumed)
  }

  /** One operation from every step that sends it, and each step's own values (normalization). */
  private operation(
    group: readonly Occurrence[],
    operationIndex: number,
    steps: Map<Occurrence, StepValues>,
    consumed: Map<string, Set<string>>,
  ): OperationValues {
    const [first] = group
    if (first === undefined) throw new TypeError("An operation has a step")
    const at = ["operations", operationIndex]
    this.origins.set(at, first.at)
    for (const field of ["id", "method", "path"]) this.origins.set([...at, field], first.targetAt)
    this.origins.set([...at, "name"], [...first.at, "description"])
    this.origins.set([...at, "expectedStatuses"], first.statusAt)
    for (const field of ["headers", "query", "secrets"]) this.origins.set([...at, field], [...first.at, "parameters"])
    this.sameShape(group)
    const shared = sharedOf(group)
    const refusals = first.businessRefusals
    if (refusals !== undefined) this.origins.set([...at, "businessRefusals"], refusals.at, true)
    if (first.body !== undefined) {
      this.origins.set([...at, "body"], first.body.at)
      this.origins.set([...at, "body", "value"], first.body.at, true)
    }
    const stepChecks = checksAtSteps(group)
    for (const occurrence of group) steps.set(occurrence, this.step(occurrence, shared, consumed, stepChecks))
    const maxResponseBytes = this.maxResponseBytes(first, at)
    const graphql = this.graphqlOf(first)
    if (graphql !== undefined && graphql.get !== (first.method === "GET"))
      this.issue(
        [...first.at, ARAZZO_LOAD_KEY, "graphql", "method"],
        graphql.get
          ? `graphql.method is GET, but the step calls ${first.method}: point operationPath at the \`get\` of the endpoint`
          : "The step calls GET: add `method: GET` to graphql, or point operationPath at the `post` of the endpoint",
      )
    const soap = this.soapOf(first)
    const cloud = this.cloudOf(first)
    return {
      id: first.operationId,
      name: first.name,
      ...(this.sources.length > 1 ? { source: first.source } : {}),
      method: first.method,
      path: first.path,
      ...(this.document.workflows[first.workflowIndex]?.steps[first.stepIndex]?.["x-capacitylab-websocket"] ===
      undefined
        ? {}
        : { websocket: true }),
      ...this.literalsOf(first, shared, at),
      ...(first.body === undefined ? {} : { body: { kind: first.body.kind, value: first.body.value } }),
      expectedStatuses: [...first.statuses].sort((left, right) => left - right),
      responseChecks: stepChecks ? [] : this.responseChecks(first, at),
      // The Workload input lists the operation's refusals, none when the step declares none.
      businessRefusals: refusals === undefined ? [] : refusals.value,
      secrets: this.secretsOf(first, shared, at),
      ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
      ...(graphql === undefined ? {} : { graphql: graphql.rule }),
      ...(soap === undefined ? {} : { soap: { fault: soap } }),
      ...(cloud === undefined ? {} : { cloud }),
    }
  }

  private graphqlOf({ workflowIndex, stepIndex }: Occurrence) {
    return this.settings.compile.step(workflowIndex, stepIndex).graphql
  }

  private cloudOf({ workflowIndex, stepIndex }: Occurrence) {
    return this.settings.compile.step(workflowIndex, stepIndex).cloud
  }

  private soapOf({ workflowIndex, stepIndex }: Occurrence) {
    return this.settings.compile.step(workflowIndex, stepIndex).soap
  }

  /** The query and headers every step of the operation sends alike, and its Content-Type. */
  private literalsOf(
    first: Occurrence,
    shared: Shared,
    at: Path,
  ): Readonly<{ query: JsonObject; headers: JsonObject }> {
    const query: [string, Json][] = []
    const headers: [string, Json][] = []
    for (const literal of first.literals) {
      if (!shared.literals.has(literalKey(literal))) continue
      const header = literal.in === "header"
      ;(header ? headers : query).push([literal.name, literal.value])
      this.origins.set([...at, header ? "headers" : "query", literal.name], literal.at)
    }
    return { query: Object.fromEntries(query), headers: Object.fromEntries(headers) }
  }

  /** The secrets every step of the operation places alike. */
  private secretsOf(first: Occurrence, shared: Shared, at: Path): PlacedSecret[] {
    const secrets: PlacedSecret[] = []
    for (const secret of first.secretHeaders)
      if (shared.headers.has(headerKey(secret))) {
        this.origins.set([...at, "secrets", secrets.length], secret.at)
        secrets.push({
          name: secret.secret,
          placement: {
            kind: "header",
            name: secret.name,
            ...(secret.prefix === undefined ? {} : { prefix: secret.prefix }),
          },
        })
      }
    for (const secret of first.secretBodies)
      if (shared.bodies.has(bodyKey(secret))) {
        this.origins.set([...at, "secrets", secrets.length], secret.at)
        secrets.push({
          name: secret.secret,
          placement: { kind: "json_body", pointer: secret.pointer },
        })
      }
    return secrets
  }

  /** The operation's response checks: the block's `checks`. */
  private responseChecks(first: Occurrence, at: Path): Json[] {
    const responseChecks: Json[] = []
    const checks = first.checks
    if (checks === undefined) return responseChecks
    if (!Array.isArray(checks.value)) {
      this.issue(checks.at, "`checks` of a step is a list of response checks")
      return responseChecks
    }
    for (const [index, check] of (checks.value as readonly Json[]).entries()) {
      this.origins.set([...at, "responseChecks", responseChecks.length], [...checks.at, index], true)
      responseChecks.push(check)
    }
    return responseChecks
  }

  private maxResponseBytes(first: Occurrence, at: Path): Json | undefined {
    const limits = first.limits
    if (limits === undefined) return undefined
    this.origins.set([...at, "maxResponseBytes"], [...limits.at, "maxResponseBytes"])
    if (!Predicate.isObject(limits.value) || Object.keys(limits.value).some((key) => key !== "maxResponseBytes")) {
      this.issue(limits.at, "`limits` of a step holds only maxResponseBytes")
      return undefined
    }
    return (limits.value as Readonly<Record<string, Json>>)["maxResponseBytes"]
  }

  /** Conflicts between the steps of one operation that would send different requests. */
  private sameShape(group: readonly Occurrence[]): void {
    const [first, ...rest] = group
    if (first === undefined) return
    const text = (value: Located<{ value: Json }> | undefined) =>
      value === undefined ? "" : canonicalJson(value.value)
    const statuses = (occurrence: Occurrence) => [...occurrence.statuses].sort((a, b) => a - b).join(",")
    for (const other of rest) {
      const where = `step \`${other.stepId}\` of workflow \`${other.workflowId}\` and step \`${first.stepId}\` of workflow \`${first.workflowId}\` send operation \`${first.operationId}\``
      if (other.source !== first.source || other.method !== first.method || other.path !== first.path)
        this.conflict(other.targetAt, `${where} with different sources, methods or paths`)
      if (other.name !== first.name) this.conflict([...other.at, "description"], `${where} under different names`)
      if (JSON.stringify(this.graphqlOf(other)) !== JSON.stringify(this.graphqlOf(first)))
        this.conflict([...other.at, ARAZZO_LOAD_KEY], `${where} with different rules for GraphQL errors`)
      if (this.soapOf(other) !== this.soapOf(first))
        this.conflict([...other.at, ARAZZO_LOAD_KEY], `${where} with different rules for SOAP faults`)
      if (this.cloudOf(other) !== this.cloudOf(first))
        this.conflict([...other.at, ARAZZO_LOAD_KEY], `${where} for different cloud services`)
      if (statuses(other) !== statuses(first))
        this.conflict(other.statusAt, `${where} with different expected statuses`)
      for (const [name, value] of [
        // Проверки шага — его собственные: разные шаги одной операции проверяют разное.
        ...(checksAtSteps(group) ? [] : [["checks", other.checks] as const]),
        ["businessRefusals", other.businessRefusals],
        ["limits", other.limits],
      ] as const)
        if (text(value) !== text(first[name])) this.conflict(value?.at ?? other.at, `${where} with different ${name}`)
      this.sameBody(first, other, where)
    }
  }

  private sameBody(first: Occurrence, other: Occurrence, where: string): void {
    const base = first.body
    const body = other.body
    if (base === undefined && body === undefined) return
    if (base === undefined || body === undefined || base.kind !== body.kind) {
      this.conflict(body?.at ?? other.at, `${where} with different request bodies`)
      return
    }
    const replaced = new Set(other.replacements.map(({ target }) => target))
    const differences = leafDifferences(base.value, body.value)
    if (differences === undefined) {
      this.conflict(body.at, `${where} with request bodies of different structure; only scalar values may differ`)
      return
    }
    // These differences belong to the payload, before any expression writes. Appending them
    // after an ancestor expression would overwrite part of the dynamically selected value.
    const literals: StepReplacement[] = differences.flatMap(({ target, value }) =>
      replaced.has(target)
        ? []
        : [
            {
              target,
              value,
              at: [
                ...body.at,
                ...target
                  .slice(1)
                  .split("/")
                  .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~")),
              ],
            },
          ],
    )
    other.replacements.unshift(...literals)
  }

  /** Проверка схемы без `sample`: разбор и обход каждого ответа. */
  wholeSchemas = false

  private schemaOf(written: string, { method, path }: Occurrence): Result.Result<JsonObject, string> {
    if (written === "openapi")
      return Result.map(this.schemas.operation(method, path), (responses) => ({ responses: responses as Json }))
    return SCHEMA_FILE.test(written)
      ? Result.map(this.schemas.file(written), (schema) => ({ schema }))
      : Result.fail("`schema` is `openapi` or a file of the folder such as ./schemas/order.json")
  }

  /** The step-level values of one occurrence after the operation took what all its steps share. */
  private step(
    occurrence: Occurrence,
    shared: Shared,
    consumed: Map<string, Set<string>>,
    stepChecks: boolean,
  ): StepValues {
    const at = ["businessOperations", occurrence.workflowIndex, "steps", occurrence.stepIndex]
    const checks = stepChecks ? occurrence.checks : undefined
    if (checks !== undefined) this.origins.set([...at, "checks"], checks.at, true)
    for (const [index, item] of (checks?.items ?? []).entries())
      this.origins.set([...at, "checks", index], item.at, true)
    this.origins.set(at, occurrence.at)
    this.origins.set([...at, "http"], occurrence.at, true)
    this.origins.set([...at, "stepId"], [...occurrence.at, "stepId"])
    this.origins.set([...at, "operationId"], occurrence.targetAt)
    this.origins.set([...at, "outputs"], [...occurrence.at, "outputs"], true)
    const used = consumed.get(occurrence.workflowId) ?? new Set<string>()
    consumed.set(occurrence.workflowId, used)
    const parameters = this.stepParameters(occurrence, shared, used)
    const replacements = stepReplacements(occurrence, shared, used)
    const criteria = occurrence.criteria
    for (const [index, parameter] of parameters.entries())
      this.origins.set([...at, "parameters", index], parameter.at, true)
    for (const [index, replacement] of replacements.entries())
      this.origins.set([...at, "replacements", index], replacement.at, true)
    const status = criteria.some(({ criterion }) => isStatusCriterion(criterion))
    const implied = status ? [] : impliedStatusCriteria(occurrence.statuses)
    for (const index of implied.keys()) this.origins.set([...at, "successCriteria", index], occurrence.statusAt)
    for (const [index, { at: where }] of criteria.entries())
      this.origins.set([...at, "successCriteria", implied.length + index], where)
    const documentStep = this.document.workflows[occurrence.workflowIndex]?.steps[occurrence.stepIndex]
    const timeout = documentStep?.timeout
    const stream = documentStep?.["x-capacitylab-stream"]
    const streamHoldMs = stream === undefined ? undefined : streamHoldMsOf(stream)
    const streamConfig = stream === undefined ? undefined : compileStreamConfig(stream)
    if (stream !== undefined) {
      for (const ref of streamReferences(stream)) {
        const input = inputNameOf(ref)
        if (input !== undefined) used.add(input)
      }
    }
    const settings = this.traced(
      this.settings.step(occurrence.workflowIndex, occurrence.stepIndex, occurrence.source),
      occurrence.operationId,
    )
    if (settings["mcp"] !== undefined) {
      const http = settings["http"] as StepHttp | undefined
      if (http?.requestCompression !== undefined)
        this.issue(
          [...occurrence.at, L, "requestCompression"],
          "An MCP step sends its messages as they are: drop `requestCompression`",
        )
      const signed = http?.sign !== undefined ? "sign" : http?.auth?.type === "aws-sigv4" ? "auth" : undefined
      if (signed !== undefined)
        this.issue(
          [...occurrence.at, L, signed],
          `A signature covers one body, and an MCP step sends several messages: write \`${signed}: none\` on this step`,
        )
    }
    const websocket = documentStep?.["x-capacitylab-websocket"]
    const voice = documentStep?.["x-capacitylab-voice"]
    const client = this.client.steps.get(clientStepKey(occurrence.workflowId, occurrence.stepId))
    if (stream === undefined && websocket === undefined) {
      const late = timeoutsIssue(settings["http"] as StepHttp | undefined, timeout ?? DEFAULT_STEP_TIMEOUT_MS)
      if (late !== undefined) this.issue([...occurrence.at, L, "timeouts"], late)
      const never = abortIssue(settings["http"] as StepHttp | undefined, timeout ?? DEFAULT_STEP_TIMEOUT_MS)
      if (never !== undefined) this.issue([...occurrence.at, L, "abort"], never)
    }
    let grpc: StepGrpc | undefined
    if (documentStep !== undefined) {
      const written = settings["grpc"] as AuthoredGrpc | undefined
      const media = documentStep.requestBody?.contentType ?? ""
      if (written === undefined && settings["protobuf"] === undefined && GRPC_CONTENT_TYPE.test(media))
        this.issue([...occurrence.at, "requestBody", "contentType"], `${media} needs ${L}.grpc: {schema}`)
      const call = written === undefined ? undefined : grpcStep(documentStep, written, occurrence, this.protos)
      if (call !== undefined && Result.isSuccess(call)) grpc = call.success
      if (call !== undefined && Result.isFailure(call))
        for (const { path, message } of call.failure) this.issue([...occurrence.at, ...path], message)
      const protobuf =
        grpc?.schema === undefined
          ? (settings["protobuf"] as StepProtobuf | undefined)
          : { ...grpc, schema: grpc.schema }
      const decode = settings["decode"] as StepDecode | undefined
      const readsBody = checks !== undefined && [checks.value].flat().some((check) => checkReadsBody(check as Json))
      const found = protobufStep(documentStep, protobuf, this.protos, readsBody, decode)
      const largest = occurrence.limits?.value as Readonly<{ maxResponseBytes?: number }> | undefined
      const unwrapped =
        decode === undefined
          ? { issues: [], notes: [] }
          : decodeStep(documentStep, decode, this.protos, largest?.maxResponseBytes)
      for (const { path, message } of unwrapped.issues) this.issue([...occurrence.at, ...path], message)
      if (decode !== undefined && (settings["mcp"] !== undefined || (grpc !== undefined && grpc.kind !== "unary")))
        this.issue([...occurrence.at, L, "decode"], "The step reads messages, not one body: decode has nothing to read")
      this.notes.push(...unwrapped.notes.map((note) => `${occurrence.workflowId}.${occurrence.stepId}: ${note}`))
      for (const { path, message } of found.issues) this.issue([...occurrence.at, ...path], message)
      if (grpc !== undefined && grpc.kind !== "unary") {
        if (roleWorkflowIds(this.load).has(occurrence.workflowId))
          this.issue(
            [...occurrence.at, L, "grpc"],
            "setup, teardown and background workflows cannot open a stream: put the step in a load workflow",
          )
        if (client?.retry !== undefined)
          this.issue(
            [...occurrence.at, L, "grpc"],
            "client.retry does not repeat a stream: its messages have already gone",
          )
      }
      this.notes.push(...found.notes.map((note) => `${occurrence.workflowId}.${occurrence.stepId}: ${note}`))
    }
    return {
      stepId: occurrence.stepId,
      operationId: occurrence.operationId,
      ...(client === undefined ? {} : { client }),
      ...settings,
      ...(grpc === undefined ? {} : { grpc: grpc as Json }),
      ...(timeout === undefined ? {} : { timeoutMilliseconds: timeout }),
      ...(stream === undefined ? {} : { stream: streamFormatOf(stream) }),
      ...(streamHoldMs === undefined ? {} : { streamHoldMs }),
      ...(streamConfig === undefined ? {} : { streamConfig }),
      ...(websocket === undefined
        ? {}
        : {
            websocket: compileWebsocket(websocket, this.protos) as Json,
          }),
      ...(voice === undefined
        ? {}
        : {
            voice: compileVoice(voice, {
              binaryFiles: this.binaryFiles,
              room: roomSizeOf(this.load, occurrence.workflowId) !== undefined,
            }) as unknown as Json,
          }),
      ...(documentStep?.["x-capacitylab-room"] === undefined
        ? {}
        : { seats: [...new Set(expandSeats(documentStep["x-capacitylab-room"].seats) ?? [])].sort((x, y) => x - y) }),
      parameters: parameters.map(({ in: placement, name, value, style }) => ({
        in: placement,
        name,
        value,
        ...style,
      })),
      replacements: replacements.map(({ at: _at, ...replacement }) => replacement),
      successCriteria: [...implied, ...criteria.map(({ criterion }) => criterion)] as Json,
      ...(checks === undefined
        ? {}
        : {
            checks: planChecks(
              checks.value,
              checks.items ?? checks.at,
              (path, message) => this.issue(path, message),
              (written, sampled) => {
                this.wholeSchemas ||= !sampled
                return this.schemaOf(written, occurrence)
              },
            ),
          }),
      outputs: occurrence.outputs,
    }
  }

  /**
   * A step's own parameters: the operation literals it does not share, and its secret headers
   * unless the operation places them for every step (a prefixed one must be shared).
   */
  private stepParameters(occurrence: Occurrence, shared: Shared, used: Set<string>): StepParameter[] {
    const parameters: StepParameter[] = [...occurrence.parameters]
    for (const literal of occurrence.literals) if (!shared.literals.has(literalKey(literal))) parameters.push(literal)
    for (const secret of occurrence.secretHeaders) {
      if (shared.headers.has(headerKey(secret))) {
        if (secret.input === secret.secret) used.add(secret.input)
        continue
      }
      if (secret.prefix !== undefined)
        this.conflict(
          secret.at,
          `A header secret with a prefix belongs to operation \`${occurrence.operationId}\`: every step that sends it places it alike`,
        )
      else
        parameters.push({
          in: "header",
          name: secret.name,
          value: `$inputs.${secret.input}`,
          at: secret.at,
        })
    }
    return parameters
  }

  private workload(
    operations: readonly OperationValues[],
    steps: ReadonlyMap<Occurrence, StepValues>,
    consumed: ReadonlyMap<string, ReadonlySet<string>>,
  ): Readonly<Record<string, Json>> {
    const load = this.load
    this.origins.set(["name"], ["info", "title"])
    for (const name of [
      "model",
      "mix",
      "slo",
      "correlation",
      "journey",
      "sloSuggestion",
      "setup",
      "teardown",
      "background",
      "rooms",
    ])
      this.origins.set([name], [L, name], true)
    const roles = roleWorkflowIds(load)
    const sessions = new Map<ArazzoDocumentStep, StepSession>()
    for (const [{ workflowIndex, stepIndex }, { session }] of steps) {
      const step = this.document.workflows[workflowIndex]?.steps[stepIndex]
      if (step !== undefined && session !== undefined) sessions.set(step, session as StepSession)
    }
    const document = {
      sessions,
      workflows: this.document.workflows,
      load,
      roles: withCalled(this.document, roles),
      structured: this.structured,
    }
    for (const found of [
      ...streamDocumentIssues(document, (id) => new Set(this.bindings.get(id)?.secrets.keys())),
      ...websocketDocumentIssues(document, this.protos, this.binaryFiles),
      ...sessionDocumentIssues(document),
      ...mediaDocumentIssues(document),
      ...voiceDocumentIssues(document, this.binaryFiles),
      ...roomDocumentIssues(document),
    ])
      this.issue(found.path, found.message)
    this.origins.set(["slo", "perBusinessOperation"], [L, "slo", "workflows"], true)
    this.origins.set(["businessOperations"], ["workflows"])
    const byOccurrence = [...steps].sort(
      ([left], [right]) => left.workflowIndex - right.workflowIndex || left.stepIndex - right.stepIndex,
    )
    const businessOperations = this.document.workflows.map((workflow, index) => {
      const at = ["businessOperations", index]
      this.origins.set(at, ["workflows", index])
      this.origins.set([...at, "id"], ["workflows", index, "workflowId"])
      this.origins.set([...at, "name"], ["workflows", index, "summary"])
      this.origins.set([...at, "unit"], [L, "units", workflow.workflowId], true)
      this.origins.set([...at, "inputs"], [L, "inputs", workflow.workflowId], true)
      const bindings = this.bindings.get(workflow.workflowId)
      const workflowSteps = byOccurrence.flatMap(([occurrence, step]) =>
        occurrence.workflowIndex === index ? [step] : [],
      )
      const referenced = new Set(
        workflowSteps.flatMap((step) => [
          ...[...step.parameters, ...step.replacements].flatMap(({ value }) =>
            parameterItems(value).flatMap((item) => inputNameOf(item) ?? []),
          ),
          ...[
            ...JSON.stringify(READING_FIELDS.map((key) => step[key] ?? null)).matchAll(/\$inputs\.([A-Za-z0-9_-]+)/gu),
          ].map(([, input = ""]) => input),
        ]),
      )
      const dropped = consumed.get(workflow.workflowId) ?? new Set<string>()
      const outputLimits = splitLimits(load, workflow.workflowId).outputs
      this.origins.set([...at, "outputLimits"], [L, "execution", "limits", workflow.workflowId], true)
      const inputs = [...(bindings?.generators ?? new Map<string, Json>())].filter(
        ([name]) => this.structured.has(workflow.workflowId) || !dropped.has(name) || referenced.has(name),
      )
      // A workflow outside the mix reports no throughput, so it needs no unit of its own.
      const unit =
        ownValue(load.units, workflow.workflowId) ??
        (roles.has(workflow.workflowId) ? { one: "run", many: "runs" } : undefined)
      return {
        id: workflow.workflowId,
        name: workflow.summary ?? workflow.workflowId,
        ...(unit === undefined ? {} : { unit }),
        inputs: Object.fromEntries(inputs),
        steps: workflowSteps,
        ...(outputLimits === undefined ? {} : { outputLimits }),
      }
    })
    const structured =
      this.structured.size > 0
        ? importWorkflowBusinesses(this.document, businessOperations, this.structured, this.layout)
        : Result.succeed(businessOperations)
    if (Result.isFailure(structured)) this.issues.push(...structured.failure)
    if (this.structured.size > 0)
      this.origins.workflowRoots(this.document, rootWorkflowIds(load), this.structured, this.layout)
    this.checkSecrets(operations, [...steps.values()])
    const slo = load.slo
    return {
      schema: "capacitylab.workload",
      name: this.document.info.title,
      model: load.model,
      operations: [...operations],
      businessOperations: Result.isSuccess(structured) ? structured.success : businessOperations,
      mix: load.mix,
      ...(slo === undefined
        ? {}
        : {
            slo: {
              ...(slo.default === undefined ? {} : { default: slo.default }),
              perBusinessOperation: slo.workflows,
              ...(slo.aggregate === undefined ? {} : { aggregate: slo.aggregate }),
            },
          }),
      correlation: load.correlation,
      ...(load.setup === undefined ? {} : { setup: load.setup }),
      ...(load.teardown === undefined ? {} : { teardown: load.teardown }),
      ...(load.background === undefined ? {} : { background: load.background }),
      ...(load.userSteps === undefined ? {} : { userSteps: load.userSteps }),
      ...(load.rooms === undefined ? {} : { rooms: load.rooms }),
      ...(load.journey === undefined ? {} : { journey: load.journey }),
      ...(load.sloSuggestion === undefined ? {} : { sloSuggestion: load.sloSuggestion }),
    }
  }

  /** `x-capacitylab-load.secrets` names exactly the secrets the document places. */
  private checkSecrets(operations: readonly OperationValues[], steps: readonly StepValues[]): void {
    const placed = new Set<string>([
      ...settingSecrets([
        steps.map((step) => step["http"]),
        this.settings.plan.targets,
        this.settings.plan.run["proxies"],
        Object.values(this.settings.plan.workflows).map(({ cookies }) => cookies),
      ]),
      ...wireSecrets(this.settings.plan.wire),
    ])
    for (const bindings of this.bindings.values()) for (const name of bindings.secrets.values()) placed.add(name)
    for (const operation of operations) for (const secret of operation.secrets) placed.add(secret.name)
    const listed = new Set(this.load.secrets)
    const differs = placed.size !== listed.size || [...placed].some((name) => !listed.has(name))
    if (differs)
      this.issue(
        [L, "secrets"],
        `\`secrets\` lists exactly the secret names the document places: ${placed.size === 0 ? "none" : [...placed].sort(stableStringCompare).join(", ")}`,
      )
  }
}

const invalid = (issues: readonly RefusalIssue[]): ArazzoImportRefusal => {
  const [first, ...rest] = issues
  return {
    code: "workload_invalid",
    issues: first === undefined ? [{ pointer: "", message: "The Arazzo document is invalid" }] : [first, ...rest],
  }
}

/** Форма документа: настройки, схема и компоненты; ссылки между шагами проверяет импорт. */
export function arazzoForm(
  document: unknown,
  protos: ReadonlyMap<string, ProtoSchema> = new Map(),
): Result.Result<
  Readonly<{
    document: ArazzoDocument
    settings: LoadSettings
    layout: BlockLayout
    /** Место в написанном документе: шаги блоков уложены в плоские списки. */
    place: (pointer: string) => string
    notes: readonly string[]
  }>,
  ArazzoImportRefusal
> {
  if (!Predicate.isObject(document))
    return Result.fail(invalid([{ pointer: "", message: "An Arazzo document is a YAML or JSON object" }]))
  const version = document["arazzo"]
  if (typeof version !== "string" || !ARAZZO_IMPORT_VERSION.test(version))
    return Result.fail(
      invalid([
        {
          pointer: "/arazzo",
          message: "CapacityLab imports Arazzo 1.1.x and 1.0.x documents (write `arazzo: 1.1.0`)",
        },
      ]),
    )
  if (!Predicate.isObject(document[ARAZZO_LOAD_KEY]))
    return Result.fail({
      code: "arazzo_load_data_missing",
      message: `The document has no ${ARAZZO_LOAD_KEY} block: Arazzo carries no model, rate, mix, units or input generators. Add the block: \`capacitylab-load init\` writes a sample, and https://capacitylab.dev/docs/load-format.md describes it.`,
    })
  const variants = expandMixVariants(document as JsonObject)
  if (variants.issues.length > 0) return Result.fail(invalid(variants.issues))
  const steps = hoistUserSteps(variants.document)
  const hoisted = { document: steps.document, place: (pointer: string) => variants.place(steps.place(pointer)) }
  if (steps.issues.length > 0)
    return Result.fail(
      invalid(steps.issues.map(({ pointer, message }) => ({ pointer: variants.place(pointer), message }))),
    )
  const opened = expandTransactions(hoisted.document)
  const layout = layoutBlocks(opened.document)
  const early = [
    ...opened.issues,
    ...layout.issues.map((issue) => ({ ...issue, pointer: opened.place(issue.pointer) })),
  ]
  if (early.length > 0)
    return Result.fail(invalid(early.map(({ pointer, message }) => ({ pointer: hoisted.place(pointer), message }))))
  const forms = pageForms(layout.document as JsonObject)
  const wired = wireSteps(forms.document, protos)
  const defaulted = applyDefaults(wired.document as typeof forms.document, layout)
  const place = (pointer: string) =>
    hoisted.place(opened.place(layout.place(forms.place(wired.place(defaulted.place(pointer))))))
  // Дальше все шаги — плоские списки; место в написанном документе возвращает `written`.
  const written = (issues: readonly RefusalIssue[]) =>
    issues.map(({ pointer, message }) => ({ pointer: place(pointer), message }))
  const refused = (issues: readonly RefusalIssue[]) => Result.fail(invalid(written(issues)))
  if (forms.issues.length > 0) return refused(forms.issues)
  if (wired.issues.length > 0) return refused(wired.issues)
  if (defaulted.issues.length > 0) return refused(defaulted.issues)
  const settings = wired.settings(resolveLoadSettings(wired.clean(defaulted.document)))
  if (settings.issues.length > 0) return refused(settings.issues)
  const stripped = stripExtensions(settings.document)
  if (!Predicate.isObject(stripped)) return Result.fail(invalid([]))
  const engineRegexes = engineRegexRefusals(stripped)
  if (engineRegexes.length > 0) return refused(engineRegexes)
  const inlined = inlineArazzoComponents(stripped)
  if (Result.isFailure(inlined)) return refused(inlined.failure)
  const regexSelectors = regexSelectorRefusals(inlined.success, [])
  if (regexSelectors.length > 0) return refused(regexSelectors)
  const decoded = decodeStrictResult(arazzoDocumentSchema, inlined.success)
  if (Result.isFailure(decoded)) return refused(schemaRefusalIssues(decoded.failure))
  return Result.succeed({
    document: decoded.success,
    settings,
    layout,
    place,
    notes: [...opened.notes, ...wired.notes],
  })
}

/**
 * Maps a parsed Arazzo document to the encoded Workload input, or the refusal with JSON Pointers
 * into the document.
 */
export function importArazzo(
  document: unknown,
  protos: ReadonlyMap<string, ProtoSchema> = new Map(),
  binaryFiles: Readonly<Record<string, Readonly<{ filename?: string; contentType: string; content: string }>>> = {},
  sources: AnswerSchemaSources = { files: new Map(), openapi: undefined },
): Result.Result<ArazzoImport, ArazzoImportRefusal> {
  const form = arazzoForm(document, protos)
  if (Result.isFailure(form)) return Result.fail(form.failure)
  const { settings, layout, place } = form.success
  const written = (issues: readonly RefusalIssue[]) =>
    issues.map(({ pointer, message }) => ({ pointer: place(pointer), message }))
  const importer = new Importer(
    form.success.document,
    settings,
    layout,
    new ProtoSchemas(protos),
    binaryFiles,
    new AnswerSchemas(sources),
  )
  const input = importer.run()
  const { schemas } = importer
  const limit = schemas.limit()
  const inSchemas: SchemaIssue[] = [...schemas.issues]
  const [conflict, ...conflicts] = written(importer.conflicts)
  if (conflict !== undefined) return Result.fail({ code: "arazzo_step_conflict", issues: [conflict, ...conflicts] })
  if (importer.issues.length > 0) return Result.fail(invalid(written(importer.issues)))
  if (limit !== undefined)
    return Result.fail(invalid(written([{ pointer: jsonPointer([ARAZZO_LOAD_KEY, "checks"]), message: limit }])))
  return Result.succeed({
    input,
    origin: (pointer) => place(importer.origins.map(pointer)),
    sources: form.success.document.sourceDescriptions.map((item) => item.name),
    sourceUrls: form.success.document.sourceDescriptions.map((item) => item.url),
    settings: schemas.empty
      ? settings.plan
      : { ...settings.plan, run: { ...settings.plan.run, schemas: schemas.toPlan() as JsonObject } },
    schemaIssues: inSchemas,
    protobuf: importer.protos.plan,
    notes: [
      ...form.success.notes,
      ...importer.notes,
      ...(schemas.notes.size === 0
        ? []
        : [`response schemas: ${[...schemas.notes].sort().join(", ")} describe a value and are not checked`]),
      ...(!schemas.empty && importer.wholeSchemas
        ? [
            "response schemas: every answer is checked, about 0.5 ms of CPU for 50 KB; `sample: 0.1` checks a tenth of them",
          ]
        : []),
    ],
  })
}

/** A `type: regex` selector or a `replace` transform the engine refuses at load, at the field to change. */
function regexSelectorRefusals(value: unknown, path: readonly PropertyKey[]): RefusalIssue[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => regexSelectorRefusals(item, [...path, index]))
  if (!Predicate.isObject(value)) return []
  if (value["type"] === "regex" && isJsonSelector(value) && typeof value.selector === "string") {
    const refusal = regexSelectorRefusal(value.selector, value.group)
    if (refusal !== undefined) return [{ pointer: jsonPointer([...path, refusal.field]), message: refusal.message }]
    const template = value.template === undefined ? undefined : replaceRefusal(value.selector, value.template)
    if (template !== undefined) return [{ pointer: jsonPointer([...path, "template"]), message: template }]
    if (value.groups !== undefined && regexSelectorRefusal(value.selector, 1) !== undefined)
      return [{ pointer: jsonPointer([...path, "groups"]), message: "The regular expression has no groups to take" }]
  }
  const replace: unknown = Reflect.get(value, "replace")
  if (path.at(-2) === "transform" && Array.isArray(replace) && replace.length === 2) {
    const refusal = replaceRefusal(String(replace[0]), String(replace[1]))
    return refusal === undefined ? [] : [{ pointer: jsonPointer([...path, "replace"]), message: refusal }]
  }
  return Object.entries(value).flatMap(([key, item]) => regexSelectorRefusals(item, [...path, key]))
}

/**
 * JSONPath `match()`/`search()` patterns the generator engine refuses at load (it takes I-Regexp),
 * at their place in the document.
 */
function engineRegexRefusals(document: Readonly<Record<string, unknown>>): RefusalIssue[] {
  const issues: RefusalIssue[] = []
  const isJsonPathType = (type: unknown): boolean =>
    type === "jsonpath" || (Predicate.isObject(type) && type["type"] === "jsonpath")
  // The RFC 9535 check would refuse most such patterns too, but only as an invalid query: this
  // names the pattern and the rule.
  const query = (text: unknown, path: readonly PropertyKey[]): void => {
    if (typeof text !== "string") return
    const message = jsonPathRegexRefusal(text)
    if (message !== undefined) issues.push({ pointer: jsonPointer(path), message })
  }
  const walk = (value: unknown, path: readonly PropertyKey[]): void => {
    if (Array.isArray(value)) return value.forEach((item, index) => walk(item, [...path, index]))
    if (!Predicate.isObject(value)) return
    // A selector is compiled as written; a condition with `{$..}` only after substitution
    // (conditionRegexError in the engine skips it at load).
    if (isJsonSelector(value) && isJsonPathType(value["type"])) query(value["selector"], [...path, "selector"])
    else if ("condition" in value && isJsonPathType(value["type"])) {
      const condition = value["condition"]
      if (typeof condition !== "string" || !condition.includes("{$")) query(condition, [...path, "condition"])
    }
    for (const [key, item] of Object.entries(value)) walk(item, [...path, key])
  }
  // Before components are inlined, so the pointers name the place written.
  walk(document, [])
  return issues
}

/** A Workload refusal's issues with their pointers mapped into the Arazzo document. */
export function issuesInDocument(
  issues: readonly [RefusalIssue, ...RefusalIssue[]],
  origin: (pointer: string) => string,
): readonly [RefusalIssue, ...RefusalIssue[]] {
  const [first, ...rest] = issues
  return [
    { pointer: origin(first.pointer), message: first.message },
    ...rest.map((issue) => ({ pointer: origin(issue.pointer), message: issue.message })),
  ]
}

/** Поля шага, чьи значения читают входы workflow. */
const READING_FIELDS = ["checks", "http", "effects", "log", "labels", "record", "metadata", "streamConfig"] as const

/** `{file: avatar}` or an expression whose result is bytes; the plan has the latter as base64 text. */
function binaryPayload(payload: unknown): Json | undefined {
  if (typeof payload === "string") {
    const base64 = `$fn.base64(${payload})`
    return payload.startsWith("$fn.") && Result.isFailure(parseCall(payload)) && Result.isSuccess(parseCall(base64))
      ? { base64 }
      : undefined
  }
  if (!Predicate.isObject(payload)) return undefined
  const only = Object.keys(payload).join()
  if (only === "generated") return payload as JsonObject
  if (only !== "file") return undefined
  const file = (payload as JsonObject)["file"]
  return typeof file === "string" ? { file } : undefined
}

/** `{base64: …}`: байты текстом. */
const base64Payload = (payload: unknown): Json | undefined =>
  Predicate.isObject(payload) &&
  Object.keys(payload).join() === "base64" &&
  typeof (payload as JsonObject)["base64"] === "string"
    ? (payload as JsonObject)
    : undefined

/** A step's own replacements: its secret bodies unless the operation places them for every step. */
function stepReplacements(
  occurrence: Occurrence,
  shared: Shared,
  used: Set<string>,
): { target: string; value: Json; at: Path }[] {
  const replacements: StepReplacement[] = [...occurrence.replacements]
  for (const secret of occurrence.secretBodies)
    if (shared.bodies.has(bodyKey(secret))) {
      if (secret.input === secret.secret) used.add(secret.input)
    } else
      replacements.push({
        target: secret.pointer,
        value: `$inputs.${secret.input}`,
        at: secret.at,
      })
  return replacements
}
