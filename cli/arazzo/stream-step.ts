// Потоковый шаг LOAD/ (`x-capacitylab-stream`, sse-events-and-outputs / sse-reconnect-and-transport / sse-two-channel):
// валидация и компиляция в план. Чистые функции.
import { Buffer } from "node:buffer"
import { Result, Schema } from "effect"
import {
  SECRET_LOOKING_HEADER,
  isTransportHeader,
  jsonPointerSchema,
  parseResponseSelector,
  parseSessionOutputSelector,
  parseStreamOutputSelector,
  parseValueReference,
  workflowInputNames,
  type AuthoredStream,
  type StreamCondition,
  type StreamFormat,
  type StreamMatch,
} from "../contracts/index.js"
import { flatOf } from "../../shared/program/session-conditions.js"
import { isHttpHeaderName } from "../../shared/program/http-header-name.js"
import { parseLatencyMs } from "../stop.js"
import { MOVES_MAX } from "../../shared/analysis/summary.js"
import { type DocumentSteps, documentSteps, inputNameOf, noTables } from "./document-steps.js"
import { openingOf } from "./session-step.js"
import { DEFAULT_REPLY_TIMEOUT_MS, MAX_MOVES, MOVE_NAME, SESSION_NAME, type StepIssue } from "./websocket-step.js"

type Json = Schema.Json

type Path = readonly PropertyKey[]

const MAX_COMMAND_TOTAL_MS = 600_000
const MAX_COMMAND_BODY_BYTES = 65_536
const MAX_COMMAND_PATH_BYTES = 4_096
const MAX_INTERP_PARTS = 64
const DEFAULT_COMMAND_STATUSES = [200, 201, 202, 204] as const

export function streamFormatOf(stream: AuthoredStream): StreamFormat {
  return stream === "sse" ? "sse" : (stream.format ?? "sse")
}

export function streamHoldMsOf(stream: AuthoredStream): number | undefined {
  if (stream === "sse" || stream.hold === undefined) return undefined
  return parseLatencyMs(stream.hold)
}

/** Distinct session variable names declared in `capture[].set` of a streaming step. */
export function streamCapturedNames(stream: AuthoredStream): ReadonlySet<string> {
  const names = new Set<string>()
  if (stream === "sse") return names
  for (const rule of stream.capture ?? []) {
    for (const name of Object.keys(rule.set)) names.add(name)
  }
  return names
}

function matchConditions(match: StreamMatch): readonly StreamCondition[] {
  return "all" in match ? match.all : [match]
}

function isScalar(value: Json): boolean {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

function checkStreamRef(ref: string, at: Path, issue: (path: Path, message: string) => void): void {
  if (ref.startsWith("$session.")) {
    const name = ref.slice("$session.".length)
    if (!SESSION_NAME.test(name)) issue(at, "A session variable name is [A-Za-z0-9_], at most 32 characters")
    return
  }
  const parsed = parseValueReference(ref)
  if (Result.isFailure(parsed)) {
    issue(at, parsed.failure)
    return
  }
  if (parsed.success.kind !== "input" && parsed.success.kind !== "step_output") {
    issue(at, "Stream references support only $session.<name>, $inputs.* and $steps.*.outputs.*")
  }
}

/** Splits a string into literal and `{$...}` reference parts (whole `$...` returns 1 ref part). */
function extractStringRefs(text: string): Readonly<{ refs: readonly string[]; parts: number }> {
  if (text.startsWith("$")) return { refs: [text], parts: 1 }
  const refs: string[] = []
  let parts = 0
  let pos = 0
  const re = /\{(\$[^{}]+)\}/gu
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0
    if (start > pos) parts++
    refs.push(m[1]!)
    parts++
    pos = start + m[0].length
  }
  if (pos < text.length) parts++
  return { refs, parts }
}

function checkConditionValue(value: Json, at: Path, issue: (path: Path, message: string) => void): void {
  if (!isScalar(value)) {
    issue(at, "A match value must be a JSON scalar or a $session/$inputs/$steps reference")
    return
  }
  if (typeof value !== "string" || !value.startsWith("$")) return
  checkStreamRef(value, at, issue)
}

export type StreamContext = Readonly<{
  method?: string
  secretInputs?: ReadonlySet<string>
  /** The stream lives between steps (`x-capacitylab-load.session`). */
  named?: boolean
}>

/** Distinct move names declared in `commands[].name` of a streaming step. */
export function streamCommandMoveNames(stream: AuthoredStream): ReadonlySet<string> {
  const names = new Set<string>()
  if (stream === "sse") return names
  for (const cmd of stream.commands ?? []) {
    if ("send" in cmd && cmd.reply !== undefined && cmd.name !== undefined) names.add(cmd.name)
  }
  return names
}

const DETAIL_PRICES = new Set(["cache_read_per_mtok", "cache_write_per_mtok", "reasoning_per_mtok"])

/** Validates an authored `x-capacitylab-stream` block; returns issues with document paths. */
export function streamIssues(stream: AuthoredStream, base: Path, context: StreamContext = {}): StepIssue[] {
  if (stream === "sse") return []
  const issues: StepIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ path, message })
  const format = streamFormatOf(stream)

  if (stream.pricing !== undefined) {
    const at = [...base, "pricing"]
    const price = (value: unknown, key: string) => {
      if (value === undefined) return false
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100_000)
        issue([...at, key], "pricing is a finite number 0…100000 (USD per 1M tokens)")
      return true
    }
    const hasInput = price(stream.pricing.input_per_mtok, "input_per_mtok")
    const hasOutput = price(stream.pricing.output_per_mtok, "output_per_mtok")
    if (!hasInput && !hasOutput) issue(at, "pricing needs input_per_mtok and/or output_per_mtok")
    for (const [key, value] of Object.entries(stream.pricing)) {
      if (DETAIL_PRICES.has(key)) price(value, key)
      else if (key !== "input_per_mtok" && key !== "output_per_mtok")
        issue([...at, key], `pricing has input_per_mtok, output_per_mtok, ${[...DETAIL_PRICES].join(", ")}`)
    }
  }

  if (stream.hold !== undefined && parseLatencyMs(stream.hold) === undefined)
    issue([...base, "hold"], "hold is 1ms…600s, e.g. 60s")

  if (stream.reconnect !== undefined) {
    const rc = stream.reconnect
    const at = [...base, "reconnect"]
    if (context.method !== undefined && context.method.toLowerCase() !== "get")
      issue(at, "reconnect is only allowed on GET SSE steps")
    if (format === "ndjson") issue(at, "reconnect is only allowed on format: sse")
    if (!Number.isInteger(rc.maxAttempts) || rc.maxAttempts < 1 || rc.maxAttempts > 20)
      issue([...at, "maxAttempts"], "maxAttempts must be an integer between 1 and 20")
    if (rc.delay !== undefined) {
      const ms = parseLatencyMs(rc.delay)
      if (ms === undefined || ms < 1 || ms > 60_000) issue([...at, "delay"], "delay is 1ms…60s, e.g. 1s")
    }
    if (rc.on !== undefined) {
      if (new Set(rc.on).size !== rc.on.length) issue([...at, "on"], "reconnect.on entries must be unique")
      if (rc.on.includes("eof") && stream.hold === undefined && stream.commands === undefined && context.named !== true)
        issue([...at, "on"], 'reconnect.on cannot include "eof" without hold or commands')
    }
  }

  const checkMatch = (match: StreamMatch, where: Path) => {
    const conds = matchConditions(match)
    const isAll = "all" in match
    const check = (cond: StreamCondition, at: Path): void => {
      if ("not" in cond) return check(cond.not, [...at, "not"])
      if ("any" in cond) return cond.any.forEach((inner, index) => check(inner, [...at, "any", index]))
      if ("event" in cond) {
        if (format === "ndjson") issue([...at, "event"], "`event` matching applies only to `format: sse`")
        return
      }
      if ("contains" in cond || "exactly" in cond) return
      if ("session" in cond) {
        if (!SESSION_NAME.test(cond.session))
          issue([...at, "session"], "A session variable name is [A-Za-z0-9_], at most 32 characters")
      }
      if ("pointer" in cond) {
        if (cond.pointer !== "" && !Schema.is(jsonPointerSchema)(cond.pointer))
          issue([...at, "pointer"], "pointer is a JSON Pointer: empty or starting with /")
      }
      if ("equals" in cond) checkConditionValue(cond.equals, [...at, "equals"], issue)
      if ("in" in cond) cond.in.forEach((v, i) => checkConditionValue(v, [...at, "in", i], issue))
    }
    conds.forEach((cond, index) => check(cond, isAll ? [...where, "all", index] : where))
  }

  const variables = new Set<string>()
  stream.capture?.forEach((rule, index) => {
    const at = [...base, "capture", index]
    if (rule.when !== undefined) checkMatch(rule.when, [...at, "when"])
    const entries = Object.entries(rule.set)
    if (entries.length === 0) {
      issue([...at, "set"], "capture.set must declare at least one variable")
      return
    }
    for (const [name, source] of entries) {
      variables.add(name)
      if (!SESSION_NAME.test(name))
        issue([...at, "set", name], "A session variable name is [A-Za-z0-9_], at most 32 characters")
      if (source !== "$data" && source !== "" && !Schema.is(jsonPointerSchema)(source))
        issue([...at, "set", name], 'capture source must be "$data" or a JSON Pointer (empty or starting with /)')
    }
  })
  if (variables.size > 32) issue([...base, "capture"], "At most 32 distinct session variables per step")

  stream.error?.forEach((match, index) => checkMatch(match, [...base, "error", index]))
  stream.expect?.forEach((match, index) => checkMatch(match, [...base, "expect", index]))

  if (stream.accumulate !== undefined) {
    const fields = Object.keys(stream.accumulate)
    if (fields.length === 0) issue([...base, "accumulate"], "accumulate must declare text and/or reasoning")
    for (const field of ["text", "reasoning"] as const) {
      const rules = stream.accumulate[field]
      if (rules === undefined) continue
      rules.forEach((rule, index) => {
        const at = [...base, "accumulate", field, index]
        if (rule.when !== undefined) checkMatch(rule.when, [...at, "when"])
        if (rule.pointer !== "" && !Schema.is(jsonPointerSchema)(rule.pointer))
          issue([...at, "pointer"], "pointer is a JSON Pointer: empty or starting with /")
      })
    }
  }

  if (stream.assert !== undefined) {
    stream.assert.forEach((condition, index) => {
      const at = [...base, "assert", index]
      if (condition.pointer !== "" && !Schema.is(jsonPointerSchema)(condition.pointer))
        issue([...at, "pointer"], "pointer is a JSON Pointer: empty or starting with /")
    })
  }

  if (stream.tally !== undefined) {
    const entries = Object.entries(stream.tally)
    if (entries.length === 0) issue([...base, "tally"], "tally must declare at least one entry")
    if (entries.length > 8) issue([...base, "tally"], "At most 8 tallies")
    for (const [name, match] of entries) {
      if (!SESSION_NAME.test(name))
        issue([...base, "tally", name], "A tally name is [A-Za-z0-9_], at most 32 characters")
      checkMatch(match, [...base, "tally", name])
    }
  }

  if (stream.commands !== undefined) {
    const cmdsAt = [...base, "commands"]
    if (stream.hold !== undefined)
      issue(cmdsAt, "commands cannot be combined with top-level hold: put holds inside commands")
    if (context.method !== undefined && !["get", "post"].includes(context.method.toLowerCase()))
      issue(cmdsAt, "commands is only allowed on GET or POST streaming steps")

    const moves = new Set<string>()
    let totalMs = 0

    const checkBodyRefs = (node: Json, at: Path) => {
      if (typeof node === "string") {
        const { refs, parts } = extractStringRefs(node)
        if (parts > MAX_INTERP_PARTS) issue(at, `At most ${MAX_INTERP_PARTS} interpolation parts`)
        for (const ref of refs) checkStreamRef(ref, at, issue)
        return
      }
      if (Array.isArray(node)) {
        node.forEach((item, i) => checkBodyRefs(item, [...at, i]))
        return
      }
      if (node !== null && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) checkBodyRefs(v, [...at, k])
      }
    }

    stream.commands.forEach((cmd, index) => {
      const at = [...cmdsAt, index]
      const hasReply = "send" in cmd && cmd.reply !== undefined
      if (cmd.name !== undefined) {
        if (!MOVE_NAME.test(cmd.name))
          issue([...at, "name"], "A move name is [a-z][a-z0-9_], at most 32 characters, e.g. tools_call")
        else if (!hasReply)
          issue([...at, "name"], "A command name measures a reply: add reply on a send command, or drop name")
        else moves.add(cmd.name)
      }

      if ("hold" in cmd) {
        const ms = parseLatencyMs(cmd.hold)
        if (ms === undefined) issue([...at, "hold"], "hold is 1ms…600s, e.g. 30s")
        else totalMs += ms
        return
      }

      if ("expect" in cmd) {
        checkMatch(cmd.expect, [...at, "expect"])
        if (cmd.timeout !== undefined) {
          const ms = parseLatencyMs(cmd.timeout)
          if (ms === undefined) issue([...at, "timeout"], "timeout is 1ms…600s, e.g. 10s")
          else totalMs += ms
        } else {
          totalMs += DEFAULT_REPLY_TIMEOUT_MS
        }
        return
      }

      // send command
      const send = cmd.send
      const sendAt = [...at, "send"]
      const method = (send.method ?? "post").toLowerCase()
      if (method === "get" && send.body !== undefined)
        issue([...sendAt, "body"], "send.body is not allowed on method: get")

      if (Buffer.byteLength(send.path, "utf8") > MAX_COMMAND_PATH_BYTES)
        issue([...sendAt, "path"], `send.path exceeds ${MAX_COMMAND_PATH_BYTES} UTF-8 bytes`)
      const pathRefs = extractStringRefs(send.path)
      if (pathRefs.parts > MAX_INTERP_PARTS)
        issue([...sendAt, "path"], `send.path has at most ${MAX_INTERP_PARTS} interpolation parts`)
      for (const ref of pathRefs.refs) {
        checkStreamRef(ref, [...sendAt, "path"], issue)
        const input = inputNameOf(ref)
        if (input !== undefined && context.secretInputs?.has(input))
          issue([...sendAt, "path"], `Secret input \`$inputs.${input}\` cannot appear in send.path`)
      }

      if (send.headers !== undefined) {
        const seenHeaders = new Set<string>()
        for (const [headerName, headerValue] of Object.entries(send.headers)) {
          const hAt = [...sendAt, "headers", headerName]
          if (!isHttpHeaderName(headerName)) {
            issue(hAt, `\`${headerName}\` is not a valid HTTP header name`)
            continue
          }
          const lower = headerName.toLowerCase()
          if (seenHeaders.has(lower))
            issue(hAt, `Header \`${headerName}\` is declared twice (header names ignore case)`)
          seenHeaders.add(lower)
          if (isTransportHeader(headerName))
            issue(hAt, `Header \`${headerName}\` is a transport header and cannot be set`)
          if (!isScalar(headerValue) || headerValue === null) {
            issue(hAt, "A header value must be a string, number or boolean")
            continue
          }
          const text = String(headerValue)
          const { refs, parts } = extractStringRefs(text)
          if (parts > MAX_INTERP_PARTS) issue(hAt, `At most ${MAX_INTERP_PARTS} interpolation parts`)
          for (const ref of refs) checkStreamRef(ref, hAt, issue)
          if (SECRET_LOOKING_HEADER.test(headerName) && refs.length === 0)
            issue(
              hAt,
              `Header \`${headerName}\` looks like a credential: pass it via a secret $inputs.<name>, $steps.* or $session.* reference, not a literal`,
            )
        }
      }

      if (send.body !== undefined) {
        const bodyBytes =
          typeof send.body === "string"
            ? Buffer.byteLength(send.body, "utf8")
            : Buffer.byteLength(JSON.stringify(send.body), "utf8")
        if (bodyBytes > MAX_COMMAND_BODY_BYTES)
          issue([...sendAt, "body"], `send.body exceeds ${MAX_COMMAND_BODY_BYTES} bytes`)
        checkBodyRefs(send.body, [...sendAt, "body"])
      }

      if (cmd.statuses !== undefined && new Set(cmd.statuses).size !== cmd.statuses.length)
        issue([...at, "statuses"], "statuses entries must be unique")

      if (cmd.reply !== undefined) checkMatch(cmd.reply, [...at, "reply"])

      if (cmd.timeout !== undefined) {
        const ms = parseLatencyMs(cmd.timeout)
        if (ms === undefined) issue([...at, "timeout"], "timeout is 1ms…600s, e.g. 10s")
        else totalMs += ms
      } else {
        totalMs += DEFAULT_REPLY_TIMEOUT_MS
      }
    })

    if (moves.size > MAX_MOVES) issue(cmdsAt, `At most ${MAX_MOVES} distinct move names per step`)
    if (totalMs > MAX_COMMAND_TOTAL_MS) issue(cmdsAt, "Sum of command timeouts and holds cannot exceed 600s")
  }

  return issues
}

/** Validates `outputs` of a streaming step against its `capture` variables. */
export function streamOutputIssues(
  outputs: Readonly<Record<string, unknown>>,
  captured: ReadonlySet<string>,
  stepAt: Path,
): StepIssue[] {
  const issues: StepIssue[] = []
  for (const [name, selector] of Object.entries(outputs)) {
    const at = [...stepAt, "outputs", name]
    if (typeof selector !== "string") {
      issues.push({
        path: at,
        message:
          "A streaming step output cannot use XPath or JSONPath selectors: capture values in x-capacitylab-stream.capture and read $session.<name>",
      })
      continue
    }
    if (selector.startsWith("$session.")) {
      const parsed = parseSessionOutputSelector(selector)
      if (Result.isFailure(parsed)) {
        issues.push({ path: at, message: parsed.failure })
        continue
      }
      if (!captured.has(parsed.success.name)) {
        issues.push({
          path: at,
          message: `\`$session.${parsed.success.name}\` is not declared in this step's \`x-capacitylab-stream.capture\``,
        })
      }
      continue
    }
    if (selector.startsWith("$stream.")) {
      const parsed = parseStreamOutputSelector(selector)
      if (Result.isFailure(parsed)) issues.push({ path: at, message: parsed.failure })
      continue
    }
    const parsed = parseResponseSelector(selector)
    if (Result.isFailure(parsed)) {
      issues.push({ path: at, message: parsed.failure })
      continue
    }
    if (parsed.success.kind === "body") {
      issues.push({
        path: at,
        message:
          "A streaming step cannot read $response.body: capture values in x-capacitylab-stream.capture and expose $session.<name>",
      })
    }
  }
  return issues
}

/** Compiles advanced `x-capacitylab-stream` options into `step.streamConfig` (undefined when none used). */
export function compileStreamConfig(stream: AuthoredStream): Json | undefined {
  if (stream === "sse") return undefined
  const out: Record<string, Json> = {}
  if (stream.pricing !== undefined) {
    out["pricing"] = { ...stream.pricing }
  }
  if (stream.transport !== undefined && stream.transport !== "auto") {
    out["transport"] = stream.transport
  }
  if (stream.reconnect !== undefined) {
    const rc = stream.reconnect
    out["reconnect"] = {
      maxAttempts: rc.maxAttempts,
      delayMs: rc.delay === undefined ? 1000 : (parseLatencyMs(rc.delay) ?? 1000),
      respectRetry: rc.respectRetry ?? true,
      on: [...(rc.on ?? ["broken"])],
    }
  }
  if (stream.capture !== undefined && stream.capture.length > 0) {
    out["capture"] = stream.capture.map((rule) => ({
      ...(rule.when === undefined ? {} : { when: rule.when as unknown as Json }),
      ...(rule.on === undefined ? {} : { on: rule.on }),
      set: rule.set as unknown as Json,
    }))
  }
  if (stream.error !== undefined && stream.error.length > 0) {
    out["error"] = stream.error as unknown as Json
  }
  if (stream.expect !== undefined && stream.expect.length > 0) {
    out["expect"] = stream.expect as unknown as Json
  }
  if (stream.tally !== undefined && Object.keys(stream.tally).length > 0) {
    out["tally"] = stream.tally as unknown as Json
  }
  if (stream.assert !== undefined && stream.assert.length > 0) {
    out["assert"] = stream.assert as unknown as Json
  }
  if (stream.accumulate !== undefined && Object.keys(stream.accumulate).length > 0) {
    out["accumulate"] = stream.accumulate as unknown as Json
  }
  if (stream.commands !== undefined && stream.commands.length > 0) {
    out["commands"] = stream.commands.map((cmd): Json => {
      if ("hold" in cmd) {
        return { holdMs: parseLatencyMs(cmd.hold) ?? 1 }
      }
      if ("expect" in cmd) {
        return {
          expect: cmd.expect as unknown as Json,
          timeoutMs:
            cmd.timeout === undefined
              ? DEFAULT_REPLY_TIMEOUT_MS
              : (parseLatencyMs(cmd.timeout) ?? DEFAULT_REPLY_TIMEOUT_MS),
        }
      }
      const timeoutMs =
        cmd.timeout === undefined ? DEFAULT_REPLY_TIMEOUT_MS : (parseLatencyMs(cmd.timeout) ?? DEFAULT_REPLY_TIMEOUT_MS)
      const send: Record<string, Json> = {
        method: (cmd.send.method ?? "post").toUpperCase(),
        path: cmd.send.path,
        ...(cmd.send.headers === undefined ? {} : { headers: cmd.send.headers as unknown as Json }),
        ...(cmd.send.body === undefined ? {} : { body: cmd.send.body }),
        statuses: [...(cmd.statuses ?? DEFAULT_COMMAND_STATUSES)],
      }
      return {
        send,
        ...(cmd.reply === undefined ? {} : { reply: cmd.reply as unknown as Json }),
        timeoutMs,
        ...(cmd.reply !== undefined && cmd.name !== undefined ? { name: cmd.name } : {}),
      }
    })
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** Collects all `$inputs.*` and `$steps.*.outputs.*` string references inside a compiled/authored stream config. */
export function streamReferences(stream: AuthoredStream): string[] {
  if (stream === "sse") return []
  const refs: string[] = []
  const pushRef = (ref: string) => {
    if (ref.startsWith("$") && !ref.startsWith("$session.")) refs.push(ref)
  }
  const collectString = (text: string) => {
    for (const ref of extractStringRefs(text).refs) pushRef(ref)
  }
  const collectJson = (node: Json) => {
    if (typeof node === "string") {
      collectString(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) collectJson(item)
      return
    }
    if (node !== null && typeof node === "object") {
      for (const value of Object.values(node)) collectJson(value)
    }
  }
  const collectMatch = (match: StreamMatch) => {
    for (const cond of matchConditions(match).flatMap(flatOf)) {
      if ("equals" in cond && typeof cond.equals === "string") pushRef(cond.equals)
      if ("in" in cond) for (const v of cond.in) if (typeof v === "string") pushRef(v)
    }
  }
  for (const rule of stream.capture ?? []) if (rule.when !== undefined) collectMatch(rule.when)
  for (const match of stream.error ?? []) collectMatch(match)
  for (const match of stream.expect ?? []) collectMatch(match)
  for (const match of Object.values(stream.tally ?? {})) collectMatch(match)
  for (const field of [stream.accumulate?.text ?? [], stream.accumulate?.reasoning ?? []]) {
    for (const rule of field) if (rule.when !== undefined) collectMatch(rule.when)
  }
  for (const cmd of stream.commands ?? []) {
    if ("expect" in cmd) collectMatch(cmd.expect)
    else if ("send" in cmd) {
      collectString(cmd.send.path)
      if (cmd.send.headers !== undefined) {
        for (const value of Object.values(cmd.send.headers)) {
          if (typeof value === "string") collectString(value)
        }
      }
      if (cmd.send.body !== undefined) collectJson(cmd.send.body)
      if (cmd.reply !== undefined) collectMatch(cmd.reply)
    }
  }
  return refs
}

/** Which move names the streaming steps of the document share, and that they are not too many. */
function moveNameIssues({ workflows }: DocumentSteps): StepIssue[] {
  const issues: StepIssue[] = []
  const owners = new Map<string, string>()
  for (const { workflowId, step, at } of documentSteps(workflows)) {
    const stream = step["x-capacitylab-stream"]
    if (stream === undefined) continue
    const path = [...at, "x-capacitylab-stream", "commands"]
    const own = `${workflowId}/${step.stepId}`
    for (const name of streamCommandMoveNames(stream)) {
      const other = owners.get(name)
      if (other !== undefined && other !== own)
        issues.push({
          path,
          message: `Move name "${name}" is used in streaming steps ${other} and ${own}: a move name is unique in the document`,
        })
      else owners.set(name, own)
    }
    if (owners.size > MOVES_MAX)
      issues.push({ path, message: `At most ${MOVES_MAX} distinct move names across streaming steps in a document` })
  }
  return issues
}

/** What a stream's conditions and commands read: declared inputs and declared outputs of earlier steps. */
function streamReferenceIssues(
  stream: AuthoredStream,
  workflow: DocumentSteps["workflows"][number],
  stepIndex: number,
  path: Path,
): StepIssue[] {
  const inputs = workflowInputNames(workflow.inputs)
  return streamReferences(stream).flatMap((text) => {
    const input = inputNameOf(text)
    if (input !== undefined)
      return inputs.includes(input)
        ? []
        : [
            {
              path,
              message: `Stream match reads \`$inputs.${input}\`, which workflow \`${workflow.workflowId}\` does not declare`,
            },
          ]
    const reference = Result.getOrUndefined(parseValueReference(text))
    if (reference?.kind !== "step_output") return []
    const { stepId, output } = reference
    const source = workflow.steps.slice(0, stepIndex).find((step) => step.stepId === stepId)
    if (source === undefined)
      return [
        {
          path,
          message: `Stream match reads \`$steps.${stepId}\`, which is not an earlier step of workflow \`${workflow.workflowId}\``,
        },
      ]
    return Object.hasOwn(source.outputs, output)
      ? []
      : [
          {
            path,
            message: `Stream match reads \`$steps.${stepId}.outputs.${output}\`, which \`${stepId}\` does not declare`,
          },
        ]
  })
}

/**
 * Streaming steps (`x-capacitylab-stream`: `"sse"`, `{}` or `{format, hold, capture, error, expect, tally}`) in the
 * document: a step belongs to a load workflow, sends a JSON body or none, exposes captured
 * `$session.*` and response/request metadata in `outputs`, and refuses `$response.body` / `$session.*` in
 * `successCriteria`.
 */
export function streamDocumentIssues(
  document: DocumentSteps,
  secretInputsOf: (workflowId: string) => ReadonlySet<string>,
): StepIssue[] {
  const issues = document.workflows.flatMap((workflow, workflowIndex) =>
    workflow.steps.flatMap((step, stepIndex): StepIssue[] => {
      const stream = step["x-capacitylab-stream"]
      if (stream === undefined) return []
      const at: Path = ["workflows", workflowIndex, "steps", stepIndex]
      const base: Path = [...at, "x-capacitylab-stream"]
      const session = document.sessions.get(step)
      // Переменные сессии живут вместе с ней: `use` читает и то, что запомнило открытие.
      const opened = session?.op === "use" ? openingOf(document, session.name)?.step["x-capacitylab-stream"] : undefined
      const kept = opened === undefined ? [] : streamCapturedNames(opened)
      const found: StepIssue[] = []
      const refuse = (message: string, path: Path = base) => found.push({ path, message })
      if (document.roles.has(workflow.workflowId))
        refuse("setup, teardown and background workflows cannot stream: put the streaming step in a load workflow")
      if (
        step.successCriteria.some((criterion) =>
          /\$response\.body|\$session\./.test(`${criterion.condition} ${criterion.context ?? ""}`),
        )
      )
        refuse(
          "A streaming step's successCriteria cannot read $response.body or $session.*: use x-capacitylab-stream.expect or error",
          [...at, "successCriteria"],
        )
      found.push(
        ...noTables(
          document.load,
          { workflowId: workflow.workflowId, step, at },
          "A streaming step",
          "x-capacitylab-stream.expect or error",
        ),
      )
      const contentType = (step.requestBody?.contentType ?? "application/json").split(";")[0]!.trim().toLowerCase()
      if (
        step.requestBody !== undefined &&
        (step.requestBody.payload === undefined || contentType !== "application/json")
      )
        refuse(
          'A streaming step sends a JSON request body (the model request with "stream": true) or none (a GET feed)',
        )
      const method = /\/(get|post|put|patch|delete|head)$/iu.exec(step.operationPath ?? "")?.[1]
      found.push(
        ...streamIssues(stream, base, {
          ...(method === undefined ? {} : { method }),
          secretInputs: secretInputsOf(workflow.workflowId),
          named: session !== undefined,
        }),
        ...streamOutputIssues(step.outputs, new Set([...streamCapturedNames(stream), ...kept]), at),
        ...streamReferenceIssues(stream, workflow, stepIndex, base),
      )
      return found
    }),
  )
  return [...issues, ...moveNameIssues(document)]
}
