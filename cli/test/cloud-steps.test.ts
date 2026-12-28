// Помощники облака: `aws`, `pubsub`, `s3` → обычные запросы плана, правило сервиса у операции, отказы `check`.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { requirementsOf } from "../../shared/requirements.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { cloudWarnings, networkIssue } from "../network.js"
import { flowFolder, flowPlan, removeFlowFolders } from "./flow-folder.js"

afterAll(removeFlowFolders)

const L = "x-capacitylab-load"
type Fields = Readonly<Record<string, unknown>>
const signed = (service: string) => ({
  type: "aws-sigv4",
  service,
  region: "eu-west-1",
  accessKeyId: { secret: "AWS_ID" },
  secretAccessKey: { secret: "AWS_KEY" },
})
const parts = (block: Fields, step: Fields = {}) => ({
  steps: [{ stepId: "call", [L]: block, ...step }],
  workflow: { inputs: { type: "object", properties: { id: { type: "string" } } } },
  load: { secrets: "auth" in block ? ["AWS_ID", "AWS_KEY"] : [], inputs: { buy: { id: { kind: "uuid" } } } },
  secrets: "auth" in block ? ["AWS_ID", "AWS_KEY"] : [],
})
const planOf = (block: Fields) => flowPlan(parts(block) as never)
const refusal = (block: Fields, step: Fields = {}) => {
  const read = flowFolder(parts(block, step) as never)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
const text = (value: unknown) => JSON.stringify(value)

test("Lambda: путь, версия, вид вызова и статус успеха", () => {
  const plan = planOf({
    auth: signed("lambda"),
    aws: { lambda: { function: "resize", qualifier: "live", invocation: "Event", event: { id: "$inputs.id" } } },
  })
  expect(plan.operations[0]).toMatchObject({
    method: "POST",
    path: "/2015-03-31/functions/{function}/invocations?Qualifier=live",
    cloud: "lambda",
    expectedStatuses: [202],
  })
  expect([...requirementsOf(plan).keys()]).toContain("rpc.aws-lambda")
  expect(networkIssue(plan)).toBeUndefined()
  expect(cloudWarnings([...plan.operations, ...plan.operations])).toHaveLength(1)
})

test("SQS: тело сообщения — текст JSON, у очереди FIFO свой номер на каждую отправку", () => {
  const plan = planOf({
    auth: signed("sqs"),
    aws: {
      sqs: {
        queue: "https://sqs.eu-west-1.amazonaws.com/1/orders.fifo",
        messages: [
          { body: { id: 1 }, groupId: "a" },
          { body: { id: "$inputs.id" }, groupId: "a" },
        ],
      },
    },
  })
  const wire = text([plan.operations, plan.workflows])
  expect(wire).toContain("AmazonSQS.SendMessageBatch")
  expect(wire).toContain(text(text({ id: 1 })))
  expect(wire).toContain(`$fn.concat('{\\"id\\":', $fn.json($inputs.id), '}')`)
  expect(wire).toContain("{$fn.uuid()}")
  expect([...requirementsOf(plan).keys()]).toContain("messaging.cloud-queues")
})

test("подпись нужна и подготовке из списка", () => {
  const plan = planOf({ auth: signed("lambda"), aws: { lambda: { function: "resize" } } })
  const seed = JSON.parse(text(plan.workflows[0]).replaceAll('"service":"lambda"', '"service":"sqs"'))
  expect(networkIssue({ ...plan, setups: [seed] } as never)).toContain("the signature names the service sqs")
})

test("Kinesis и Pub/Sub получают base64", () => {
  const kinesis = planOf({
    auth: signed("kinesis"),
    aws: { kinesis: { stream: "s", records: [{ data: "hi", partitionKey: "$inputs.id" }] } },
  })
  expect(text(kinesis.operations)).toContain('"Data":"aGk="')
  const pubsub = planOf({
    pubsub: { publish: { topic: "projects/p/topics/t", messages: [{ data: { a: "$inputs.id" } }] } },
  })
  expect(pubsub.operations[0]).toMatchObject({ path: "/v1/projects/{project}/topics/{name}:publish", cloud: "pubsub" })
  expect(text(pubsub)).toContain("$fn.base64($fn.concat(")
})

test("S3: порождённый объект, чтение куска, копия и бакет в пути", () => {
  const put = planOf({ auth: signed("s3"), s3: { put: { key: "load/{$inputs.id}", bytes: "5MiB" } } })
  expect(put.operations[0]).toMatchObject({
    method: "PUT",
    path: "/{key}",
    body: { kind: "binary", value: { generated: 5 * 1024 * 1024 } },
  })
  expect([...requirementsOf(put).keys()]).toContain("other-protocol.s3")
  const get = planOf({ auth: signed("s3"), s3: { bucket: "b", get: { key: "k", range: "0-9" } } })
  expect(get.operations[0]).toMatchObject({ path: "/{bucket}/{key}", expectedStatuses: [206] })
  const copy = planOf({ auth: signed("s3"), s3: { copy: { key: "k", from: "b/a b" } } })
  expect(text(copy)).toContain("b/a%20b")
})

test("S3 частями: начало, части с короткой последней, конец; выход — у шага", () => {
  const plan = flowPlan({
    ...parts({ auth: signed("s3"), s3: { bucket: "b", upload: { key: "k/{$inputs.id}", bytes: "20MiB" } } }),
    steps: [
      {
        stepId: "up",
        [L]: { auth: signed("s3"), s3: { bucket: "b", upload: { key: "k/{$inputs.id}", bytes: "20MiB" } } },
      },
      { stepId: "note", [L]: { set: { tag: "$steps.up.outputs.etag", parts: "$steps.up.outputs.parts" } } },
    ],
  } as never)
  expect(plan.operations.map(({ id, method, cloud }) => [id, method, cloud])).toEqual([
    ["up_complete", "POST", "s3"],
    ["up_create", "POST", "s3"],
    ["up_part", "PUT", "s3"],
  ])
  const wire = text(plan)
  expect(wire).toContain(`$fn.if($inputs.loop_part == '3', ${4 * 1024 * 1024}, ${8 * 1024 * 1024})`)
  expect(wire).toContain("$steps.up_complete.outputs.etag")
  expect([...requirementsOf(plan).keys()]).toContain("other-protocol.s3-multipart")
})

test.each([
  [
    "частей больше 600",
    { s3: { upload: { key: "k", bytes: "5GiB", partSize: "5MiB" } } },
    {},
    "make `partSize` larger",
  ],
  ["часть меньше 5 МиБ", { s3: { upload: { key: "k", bytes: "9MiB", partSize: "1MiB" } } }, {}, "from 5MiB"],
  [
    "два сервиса",
    { aws: { lambda: { function: "f" }, sqs: { queue: "q", messages: [{ body: 1 }] } } },
    {},
    "Name one service",
  ],
  [
    "FIFO без группы",
    { aws: { sqs: { queue: "https://x/1/q.fifo", messages: [{ body: 1 }] } } },
    {},
    "needs `groupId`",
  ],
  [
    "11 сообщений",
    { aws: { sqs: { queue: "q", messages: Array.from({ length: 11 }, () => ({ body: 1 })) } } },
    {},
    "sqs",
  ],
  ["свой путь", { s3: { delete: { key: "k" } } }, { operationPath: "x" }, "drop `operationPath`"],
  ["чужая цель", { s3: { target: "other", delete: { key: "k" } } }, {}, 'No sourceDescriptions named "other"'],
  ["больше 100 МиБ", { s3: { put: { key: "k", bytes: "101MiB" } } }, {}, "up to 100MiB"],
  ["ни файла, ни размера", { s3: { put: { key: "k" } } }, {}, "`file`"],
  ["имя темы", { pubsub: { publish: { topic: "t", messages: [{ data: 1 }] } } }, {}, "Write the full name"],
] as const)("отказ: %s", (_, block, step, words) => {
  expect(refusal(block, step)).toContain(words)
})

test("подпись: нет её или она для другого сервиса", () => {
  expect(() => planOf({ s3: { delete: { key: "k" } } })).toThrow("service: s3")
  expect(() => planOf({ auth: signed("sqs"), s3: { delete: { key: "k" } } })).toThrow("needs `service: s3`")
})
