// Шаги `aws` (Lambda, SQS, SNS, Kinesis, EventBridge) и `pubsub`. Подписывает запрос `auth`, здесь его нет.
import { Result, Schema } from "effect"
import type { Json } from "./arazzo-document.js"
import { messageBase64, messageText, type Written, type Writer } from "./cloud-text.js"

const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
const listOf = <S extends Schema.Top>(item: S, max: number) =>
  Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(max))
const attributes = Schema.optionalKey(Schema.Record(text(256), Schema.String).check(Schema.isMaxProperties(10)))
/** Без `deduplicationId` он свой у каждой отправки. */
const fifo = { groupId: Schema.optionalKey(text(128)), deduplicationId: Schema.optionalKey(text(128)) }
const target = Schema.optionalKey(text(128))

const services = {
  lambda: Schema.Struct({
    function: text(512),
    qualifier: Schema.optionalKey(text(128)),
    invocation: Schema.optionalKey(Schema.Literals(["RequestResponse", "Event", "DryRun"])),
    event: Schema.optionalKey(Schema.Json),
  }),
  sqs: Schema.Struct({
    queue: text(1024),
    messages: listOf(
      Schema.Struct({
        body: Schema.Json,
        ...fifo,
        delaySeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 900 }))),
        attributes,
      }),
      10,
    ),
  }),
  sns: Schema.Struct({
    topic: text(1024),
    messages: listOf(
      Schema.Struct({ body: Schema.Json, subject: Schema.optionalKey(text(100)), ...fifo, attributes }),
      10,
    ),
  }),
  kinesis: Schema.Struct({
    stream: text(1024),
    records: listOf(Schema.Struct({ data: Schema.Json, partitionKey: text(256) }), 500),
  }),
  eventbridge: Schema.Struct({
    events: listOf(
      Schema.Struct({
        source: text(256),
        detailType: text(128),
        detail: Schema.Json,
        bus: Schema.optionalKey(text(1600)),
        resources: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(50))),
      }),
      10,
    ),
  }),
}
export const AWS_SERVICES = Object.keys(services) as readonly (keyof typeof services)[]
export const authoredAwsSchema = Schema.Struct({
  target,
  lambda: Schema.optionalKey(services.lambda),
  sqs: Schema.optionalKey(services.sqs),
  sns: Schema.optionalKey(services.sns),
  kinesis: Schema.optionalKey(services.kinesis),
  eventbridge: Schema.optionalKey(services.eventbridge),
}).check(
  Schema.makeFilter(
    (value) =>
      AWS_SERVICES.filter((name) => value[name] !== undefined).length === 1 ||
      `Name one service: ${AWS_SERVICES.join(", ")}`,
  ),
)
export type AuthoredAws = typeof authoredAwsSchema.Type
export const awsServiceOf = (value: AuthoredAws) => AWS_SERVICES.find((name) => value[name] !== undefined)!

export const authoredPubsubSchema = Schema.Struct({
  target,
  publish: Schema.optionalKey(
    Schema.Struct({
      topic: text(512),
      messages: listOf(
        Schema.Struct({ data: Schema.Json, attributes, orderingKey: Schema.optionalKey(text(1024)) }),
        1000,
      ),
    }),
  ),
  pull: Schema.optionalKey(
    Schema.Struct({
      subscription: text(512),
      maxMessages: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
    }),
  ),
  acknowledge: Schema.optionalKey(
    Schema.Struct({ subscription: text(512), ackIds: Schema.Union([text(4096), listOf(Schema.String, 1000)]) }),
  ),
}).check(
  Schema.makeFilter(
    ({ publish, pull, acknowledge }) =>
      [publish, pull, acknowledge].filter((one) => one !== undefined).length === 1 ||
      "Name one of publish, pull and acknowledge",
  ),
)

/** Имя из документа или шаблон с ним: `orders.fifo`, `{$inputs.queue}.fifo`. */
const isFifo = (name: string) => name.endsWith(".fifo")
/** Свой у каждой отправки: у проходов одного `foreach` и номер итерации, и время общие, и брокер молча съел бы сообщение. */
const UNIQUE_ID = "{$fn.uuid()}"
type Fifo = Readonly<{ groupId?: string; deduplicationId?: string }>
const fifoFields = (one: Fifo, name: string): readonly (readonly [string, string])[] => [
  ...(one.groupId === undefined ? [] : [["MessageGroupId", one.groupId] as const]),
  ...(one.deduplicationId !== undefined || isFifo(name)
    ? [["MessageDeduplicationId", one.deduplicationId ?? UNIQUE_ID] as const]
    : []),
]
const groupless = (name: string, messages: readonly Fifo[]) =>
  isFifo(name) ? messages.findIndex(({ groupId }) => groupId === undefined) : -1
const GROUP = "A `.fifo` name needs `groupId` in every message: the order holds inside a group"

const amz = (version: "1.0" | "1.1", action: string, payload: Json): Written => ({
  method: "post",
  path: "/",
  parameters: [{ name: "X-Amz-Target", in: "header", value: action }],
  body: { contentType: `application/x-amz-json-${version}`, payload },
  status: 200,
})

function lambda(call: typeof services.lambda.Type): Written {
  const kind = call.invocation ?? "RequestResponse"
  return {
    method: "post",
    path: "/2015-03-31/functions/{function}/invocations",
    parameters: [
      { name: "function", in: "path", value: call.function },
      ...(call.qualifier === undefined ? [] : [{ name: "Qualifier", in: "query" as const, value: call.qualifier }]),
      { name: "X-Amz-Invocation-Type", in: "header", value: kind },
    ],
    ...(call.event === undefined ? {} : { body: { contentType: "application/json", payload: call.event } }),
    status: { RequestResponse: 200, Event: 202, DryRun: 204 }[kind],
  }
}

function sqs({ queue, messages }: typeof services.sqs.Type): ReturnType<Writer> {
  const bare = groupless(queue, messages)
  if (bare !== -1) return { at: ["sqs", "messages", bare], message: GROUP }
  return amz("1.0", "AmazonSQS.SendMessageBatch", {
    QueueUrl: queue,
    Entries: messages.map((one, at) => ({
      Id: String(at),
      MessageBody: messageText(one.body),
      ...Object.fromEntries(fifoFields(one, queue)),
      ...(one.delaySeconds === undefined ? {} : { DelaySeconds: one.delaySeconds }),
      ...(one.attributes === undefined
        ? {}
        : {
            MessageAttributes: Object.fromEntries(
              Object.entries(one.attributes).map(([name, value]) => [name, { DataType: "String", StringValue: value }]),
            ),
          }),
    })),
  })
}

/** SNS понимает только форму и отвечает XML. */
function sns({ topic, messages }: typeof services.sns.Type): ReturnType<Writer> {
  const bare = groupless(topic, messages)
  if (bare !== -1) return { at: ["sns", "messages", bare], message: GROUP }
  const entries = messages.flatMap((one, at) => {
    const own = `PublishBatchRequestEntries.member.${at + 1}`
    return [
      [`${own}.Id`, String(at)],
      [`${own}.Message`, messageText(one.body)],
      ...(one.subject === undefined ? [] : [[`${own}.Subject`, one.subject]]),
      ...fifoFields(one, topic).map(([name, value]) => [`${own}.${name}`, value]),
      ...Object.entries(one.attributes ?? {}).flatMap(([name, value], index) => {
        const entry = `${own}.MessageAttributes.entry.${index + 1}`
        return [
          [`${entry}.Name`, name],
          [`${entry}.Value.DataType`, "String"],
          [`${entry}.Value.StringValue`, value],
        ]
      }),
    ]
  })
  return {
    method: "post",
    path: "/",
    body: {
      contentType: "application/x-www-form-urlencoded",
      payload: [["Action", "PublishBatch"], ["Version", "2010-03-31"], ["TopicArn", topic], ...entries].map(
        ([name, value]) => ({ name: name!, value: value! }),
      ),
    },
    status: 200,
  }
}

const kinesis = ({ stream, records }: typeof services.kinesis.Type) =>
  amz("1.1", "Kinesis_20131202.PutRecords", {
    [stream.startsWith("arn:") ? "StreamARN" : "StreamName"]: stream,
    Records: records.map(({ data, partitionKey }) => ({ Data: messageBase64(data), PartitionKey: partitionKey })),
  })

const eventbridge = ({ events }: typeof services.eventbridge.Type) =>
  amz("1.1", "AWSEvents.PutEvents", {
    Entries: events.map((one) => ({
      Source: one.source,
      DetailType: one.detailType,
      Detail: messageText(one.detail),
      ...(one.bus === undefined ? {} : { EventBusName: one.bus }),
      ...(one.resources === undefined ? {} : { Resources: one.resources }),
    })),
  })

const decodeAws = Schema.decodeUnknownResult(authoredAwsSchema, { onExcessProperty: "error" })
export const awsStep: Writer = (value, step) => {
  const decoded = decodeAws(value)
  if (Result.isFailure(decoded)) return undefined
  const call = decoded.success
  if (call.lambda !== undefined) return lambda(call.lambda)
  if (call.sqs !== undefined) return sqs(call.sqs)
  if (call.sns !== undefined) return sns(call.sns)
  return call.kinesis === undefined ? eventbridge(call.eventbridge!) : kinesis(call.kinesis)
}

const decodePubsub = Schema.decodeUnknownResult(authoredPubsubSchema, { onExcessProperty: "error" })
export const pubsubStep: Writer = (value) => {
  const decoded = decodePubsub(value)
  if (Result.isFailure(decoded)) return undefined
  const { publish, pull, acknowledge } = decoded.success
  const [name, verb, payload]: readonly [string, string, Json] =
    publish !== undefined
      ? [
          publish.topic,
          "publish",
          {
            messages: publish.messages.map(({ data, attributes: marks, orderingKey }) => ({
              data: messageBase64(data),
              ...(marks === undefined ? {} : { attributes: marks }),
              ...(orderingKey === undefined ? {} : { orderingKey }),
            })),
          },
        ]
      : pull !== undefined
        ? [pull.subscription, "pull", { maxMessages: pull.maxMessages ?? 1 }]
        : [acknowledge!.subscription, "acknowledge", { ackIds: acknowledge!.ackIds as Json }]
  const place = /^projects\/([^/]+)\/(topics|subscriptions)\/([^/]+)$/u.exec(name)
  const kind = verb === "publish" ? "topics" : "subscriptions"
  if (place === null || place[2] !== kind)
    return {
      at: [verb, verb === "publish" ? "topic" : "subscription"],
      message: `Write the full name: projects/<project>/${kind}/<name>`,
    }
  return {
    method: "post",
    path: `/v1/projects/{project}/${kind}/{name}:${verb}`,
    parameters: [
      { name: "project", in: "path", value: place[1]! },
      { name: "name", in: "path", value: place[3]! },
    ],
    body: { contentType: "application/json", payload },
    status: 200,
  }
}
