// Шаг HTTP с телом protobuf (`x-capacitylab-load.protobuf`): тело пишется как JSON, проверки читают ответ как JSON.
// Что `check` видит до прогона: сообщения схемы, значения тела, указатели в ответ. Чистые функции.
import { Result } from "effect"
import type { ArazzoDocumentStep } from "../contracts/index.js"
import { PROTOBUF_CONTENT_TYPE, type StepDecode, type StepProtobuf } from "../../shared/program/program.js"
import { GRPC_CONTENT_TYPE } from "../../shared/program/grpc.js"
import { noSchema, type ProtobufTypes, type ProtoSchemas } from "../protobuf-schema.js"
import { pointerField, valueIssues } from "../protobuf-values.js"
import { ARAZZO_LOAD_KEY as L } from "../contracts/index.js"
import type { StepIssue } from "./websocket-step.js"

/** Правила `decode` шага: сообщения protobuf — в план, замечания о том, что дешевле сделать иначе. */
export function decodeStep(
  step: ArazzoDocumentStep,
  decode: StepDecode,
  schemas: ProtoSchemas,
  limit: number | undefined,
): Readonly<{ issues: readonly StepIssue[]; notes: readonly string[] }> {
  const issues: StepIssue[] = []
  if (step["x-capacitylab-stream"] !== undefined)
    issues.push({
      path: [L, "decode"],
      message: "A streaming step reads events, not one body: decode has nothing to read",
    })
  for (const [index, { as }] of decode.entries())
    for (const [place, transform] of as.entries()) {
      if (typeof transform === "string") continue
      const { schema, message } = transform.protobuf
      const at = [L, "decode", index, "as", place, "protobuf"]
      if (!schemas.files.has(schema)) {
        issues.push({ path: [...at, "schema"], message: noSchema(schema) })
        continue
      }
      const types = schemas.types(schema, [message])
      if (Result.isFailure(types)) issues.push({ path: [...at, "message"], message: types.failure })
      else schemas.use({ schema }, types.success)
    }
  const whole = decode.filter(({ at }) => at === undefined)
  return {
    issues,
    notes: [
      ...(whole.some(({ as: [first] }) => typeof first === "object")
        ? ["decode: a body that is a protobuf message is read by `protobuf: {schema, response}`, without a rule"]
        : []),
      ...(whole.length > 0 && (limit ?? Number.POSITIVE_INFINITY) > 2 ** 20
        ? [
            "decode: a body over 1 MiB holds up the generator while it is unwrapped: give the step a maxResponseBytes in `limits`, no more than the answer needs",
          ]
        : []),
    ],
  }
}

/** Issues of the step (paths from the step) and notes; the types it reaches go into `schemas`. */
export function protobufStep(
  step: ArazzoDocumentStep,
  protobuf: StepProtobuf | undefined,
  schemas: ProtoSchemas,
  checksReadBody: boolean,
  decode: StepDecode = [],
): Readonly<{ issues: readonly StepIssue[]; notes: readonly string[] }> {
  const issues: StepIssue[] = []
  const issue = (path: StepIssue["path"], message: string) => issues.push({ path, message })
  const { contentType, payload } = step.requestBody ?? {}
  const sendsMessage =
    contentType !== undefined && PROTOBUF_CONTENT_TYPE.test(contentType) && typeof payload !== "string"
  // Неверный шаг gRPC уже назвал свою причину.
  if (protobuf === undefined && GRPC_CONTENT_TYPE.test(contentType ?? "")) return { issues, notes: [] }
  if (sendsMessage && protobuf?.request === undefined)
    issue(["requestBody", "payload"], `A JSON payload of ${contentType} needs ${L}.protobuf: {schema, request}`)
  if (protobuf === undefined) return { issues, notes: [] }
  const at = [L, "protobuf"]
  if (!schemas.files.has(protobuf.schema)) {
    issue([...at, "schema"], noSchema(protobuf.schema))
    return { issues, notes: [] }
  }
  const typesOf = (key: "request" | "response"): ProtobufTypes | undefined => {
    const name = protobuf[key]
    if (name === undefined) return undefined
    const types = schemas.types(protobuf.schema, [name])
    if (Result.isFailure(types)) {
      issue([...at, key], types.failure)
      return undefined
    }
    schemas.use(protobuf, types.success)
    return types.success
  }
  const request = typesOf("request")
  if (protobuf.request !== undefined && !sendsMessage)
    issue([...at, "request"], "request needs a requestBody of contentType application/protobuf with a JSON payload")
  // Сообщения потока проверены по одному.
  if (request !== undefined && sendsMessage && !("messages" in protobuf))
    issues.push(...valueIssues(request, protobuf.request!, payload ?? {}, ["requestBody", "payload"]))
  const response = typesOf("response")
  if (response === undefined) return { issues, notes: [] }
  if (step["x-capacitylab-stream"] !== undefined)
    issue([...at, "response"], "A streaming step reads events, not one message: drop response")
  const reads = [
    ...step.successCriteria.map((criterion, index) => [["successCriteria", index], criterion] as const),
    ...Object.entries(step.outputs).map(([name, output]) => [["outputs", name], output] as const),
  ]
  for (const [path, value] of reads)
    for (const [, pointer = ""] of JSON.stringify(value).matchAll(/\$response\.body#(\/[^\s"'}\\]*)/gu)) {
      // Что `decode` положит на место значения, схема не знает.
      if (decode.some(({ at = "" }) => `${pointer}/`.startsWith(`${at}/`))) continue
      const found = pointerField(response, protobuf.response!, pointer)
      if (typeof found === "string") issue(path, found)
    }
  const unread = !checksReadBody && !JSON.stringify([step.successCriteria, step.outputs]).includes("$response.body")
  return {
    issues,
    notes: unread ? ["nothing reads the protobuf response, so it is not decoded: check a field of it"] : [],
  }
}
