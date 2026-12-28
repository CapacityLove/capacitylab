// Шаг `udp`: датаграмма и, если сказано, ответ на неё.
import { Schema } from "effect"
import type { Json } from "../arazzo-document.js"
import { bytesSchema, byteLength, expectSchema, intBetween, ms, waitSchema, wireProtocol } from "./protocol.js"

const DEFAULT_BYTES = 1200
const MAX_BYTES = 8192

export const udp = wireProtocol({
  protocol: "udp",
  schemes: { udp: "udp" },
  unnamed: true,
  endpoint: Schema.Struct({}),
  step: Schema.Struct({
    send: bytesSchema,
    expect: Schema.optionalKey(expectSchema),
    match: Schema.optionalKey(Schema.Struct({ offset: intBetween(0, MAX_BYTES), length: intBetween(1, 16) })),
    timeout: Schema.optionalKey(waitSchema),
    retries: Schema.optionalKey(intBetween(0, 5)),
    maxBytes: Schema.optionalKey(intBetween(1, MAX_BYTES)),
  }),
  plan: () => ({}),
  compile: (step, { issue }) => {
    const maxBytes = step.maxBytes ?? DEFAULT_BYTES
    const length = byteLength(step.send)
    if (length === 0) issue(["send"], "A datagram has at least one byte")
    if (length !== undefined && length > maxBytes)
      issue(
        ["send"],
        `The datagram has ${length} bytes and the limit is ${maxBytes}: a longer one is cut into fragments on the way; raise maxBytes (up to ${MAX_BYTES}) to send it anyway`,
      )
    if (step.expect === undefined)
      for (const field of ["match", "timeout", "retries"] as const)
        if (step[field] !== undefined) issue([field], `${field} belongs to expect: without it no answer is awaited`)
    if (step.match !== undefined && length !== undefined && length < step.match.offset + step.match.length)
      issue(["match"], "match lies outside the datagram")
    return {
      wire: {
        maxBytes,
        ...(step.match === undefined ? {} : { match: step.match }),
        timeoutMs: ms(step.timeout, 1000),
        ...(step.retries === undefined ? {} : { retries: step.retries }),
      },
      input: { send: step.send as Json, ...(step.expect === undefined ? {} : { expect: step.expect as Json }) },
      verb: "UDP",
      ...(step.expect === undefined ? { untimed: true as const } : {}),
    }
  },
})
