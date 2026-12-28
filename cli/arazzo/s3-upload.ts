// `s3.upload`: загрузка частями — блок из начала, частей и конца. Брошенную загрузку отменяет движок (uploads.blood).
import { Schema } from "effect"
import { MAX_GENERATED_BYTES } from "../../shared/program/request-forms.js"
import { ARAZZO_LOAD_KEY } from "../contracts/index.js"
import { type Fields, lastOf, textExpression, type Written, type WrittenBlock } from "./cloud-text.js"
import { FLOW_KEYS } from "./step-blocks.js"
import { parseBytes } from "./step-checks.js"

const MIB = 1024 * 1024
const UPLOAD = { bytes: 5 * 1024 * MIB, minPart: 5 * MIB, part: 8 * MIB, parts: 600, parallel: 16 } as const
/** Сборка объекта идёт минуты: соединение всё это время открыто. */
const COMPLETE_TIMEOUT_MS = 300_000
const PART_ATTEMPTS = 4
const size = (least: number, most: number, words: string) =>
  Schema.Union([Schema.String, Schema.Int]).check(
    Schema.makeFilter((value) => {
      const bytes = parseBytes(value)
      return (bytes !== undefined && bytes >= least && bytes <= most) || words
    }),
  )
export const authoredUploadSchema = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  bytes: size(1, UPLOAD.bytes, "`bytes` is a size up to 5GiB, e.g. 200MiB"),
  partSize: Schema.optionalKey(
    size(UPLOAD.minPart, MAX_GENERATED_BYTES, "`partSize` is from 5MiB, the least a store takes, to 100MiB"),
  ),
  parallel: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: UPLOAD.parallel }))),
})
type Upload = typeof authoredUploadSchema.Type

const planned = ({ bytes, partSize = UPLOAD.part }: Upload) => {
  const [total, part] = [parseBytes(bytes)!, parseBytes(partSize)!]
  const count = Math.ceil(total / part)
  return { part, count, last: total - (count - 1) * part }
}

export function uploadIssue(upload: Upload): string | undefined {
  const { count } = planned(upload)
  return count > UPLOAD.parts
    ? `${count} parts, and an upload has at most ${UPLOAD.parts}: make \`partSize\` larger`
    : undefined
}

/** Настройки шага, которые относятся к готовому объекту, а не к каждому запросу. */
const ONCE: readonly string[] = ["set", "save", "await", "delivers", "put", "user", "expectedStatuses"]
const pick = (block: Fields, keep: (key: string) => boolean): Fields =>
  Object.fromEntries(Object.entries(block).filter(([key]) => keep(key)))

export const uploadBlock = (
  upload: Upload,
  object: (key: string) => Pick<Written, "path" | "parameters">,
): WrittenBlock => ({
  block: (step, request) => {
    const { parallel = 4 } = upload
    const { part, count, last } = planned(upload)
    const {
      [ARAZZO_LOAD_KEY]: load,
      "x-capacitylab-client": client,
      parameters = [],
      outputs = {},
      timeout,
      successCriteria,
      ...outer
    } = step
    const id = String(step["stepId"])
    const authored = load as Fields
    const isFlow = (key: string) => FLOW_KEYS.includes(key) || key === "retry"
    const own = pick(authored, (key) => !isFlow(key) && !ONCE.includes(key))
    const names = { plan: `${id}_plan`, create: `${id}_create`, part: `${id}_part`, complete: lastOf(id) }
    const uploadId = { name: "uploadId", in: "query" as const, value: `$steps.${names.create}.outputs.uploadId` }
    // Ключ считается один раз: у `$fn.now()` и номера прохода в каждом запросе были бы свои значения.
    const { path, parameters: place = [] } = object(`$steps.${names.plan}.outputs.key`)
    const clientBlock = client as Fields | undefined
    const item = "loop_part"
    return {
      ...outer,
      [ARAZZO_LOAD_KEY]: {
        ...(authored["background"] === undefined ? { group: id } : {}),
        ...pick(authored, isFlow),
        steps: [
          {
            stepId: names.plan,
            [ARAZZO_LOAD_KEY]: {
              set: {
                key: textExpression(upload.key),
                parts: `$fn.split('${Array.from({ length: count }, (_, index) => index + 1).join(",")}', ',')`,
              },
            },
          },
          {
            stepId: names.create,
            ...request({
              method: "post",
              path,
              parameters: [...place, { name: "uploads", in: "query", value: "" }, ...(parameters as [])],
              status: 200,
            }),
            outputs: { uploadId: "$fn.match($response.bodyText, '<UploadId>([^<]+)</UploadId>')" },
            ...(timeout === undefined ? {} : { timeout }),
            ...(client === undefined ? {} : { "x-capacitylab-client": client }),
            [ARAZZO_LOAD_KEY]: own,
          },
          {
            stepId: names.part,
            ...request({
              method: "put",
              path,
              parameters: [...place, { name: "partNumber", in: "query", value: `$inputs.${item}` }, uploadId],
              body: { contentType: "application/octet-stream", payload: { generated: part } },
              status: 200,
            }),
            ...(last === part
              ? {}
              : {
                  requestBody: {
                    contentType: "application/octet-stream",
                    payload: { generated: part },
                    replacements: [
                      { target: "/generated", value: `$fn.if($inputs.${item} == '${count}', ${last}, ${part})` },
                    ],
                  },
                }),
            outputs: {
              xml: `$fn.concat('<Part><PartNumber>', $inputs.${item}, '</PartNumber><ETag>', $fn.xml_escape($response.header.ETag), '</ETag></Part>')`,
            },
            ...(timeout === undefined ? {} : { timeout }),
            "x-capacitylab-client": { retry: { maxAttempts: PART_ATTEMPTS }, ...clientBlock },
            [ARAZZO_LOAD_KEY]: {
              ...own,
              foreach: { in: `$steps.${names.plan}.outputs.parts`, as: item, max: count, concurrency: parallel },
            },
          },
          {
            stepId: names.complete,
            ...request({
              method: "post",
              path,
              parameters: [...place, uploadId],
              body: {
                contentType: "application/xml",
                payload: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">{$fn.join($fn.map($steps.${names.part}.outputs.items, '/xml'), '')}</CompleteMultipartUpload>`,
              },
              status: 200,
            }),
            ...(successCriteria === undefined ? {} : { successCriteria }),
            outputs: {
              etag: "$fn.html_unescape($fn.match($response.bodyText, '<ETag>([^<]+)</ETag>'))",
              ...(outputs as Fields),
            },
            timeout: timeout ?? COMPLETE_TIMEOUT_MS,
            ...(client === undefined ? {} : { "x-capacitylab-client": client }),
            [ARAZZO_LOAD_KEY]: {
              ...own,
              ...pick(authored, (key) => ONCE.includes(key)),
              set: { parts: `$fn.number('${count}')`, ...(authored["set"] as Fields | undefined) },
            },
          },
        ],
      },
    }
  },
})
