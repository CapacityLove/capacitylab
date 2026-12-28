// Client behavior of plain request lists: x-capacitylab-load.client defaults and
// x-capacitylab-client step overrides for pauses and retries. Validation returns JSON Pointers into the
// Arazzo document; the resolved form is what the compiler writes into Step.client of the plan.
import { Predicate, Result } from "effect"
import { durationMs, durationRangeMs } from "./duration.js"
import { parsePause, sideOf } from "./pause.js"
import type { ArazzoDocument } from "./contracts/arazzo.js"
import type { PlanClient, PlanClientPause, PlanClientRetry } from "../shared/program/client.js"

export type ClientIssue = { readonly pointer: string; readonly message: string }
type JsonObject = Readonly<Record<string, unknown>>

const LOAD_KEY = "x-capacitylab-load"
const STEP_KEY = "x-capacitylab-client"
const PAUSE_MAX_MS = 600_000
const RETRY_DELAY_MAX_MS = 10_000
const RETRY_MAX_DELAY_MAX_MS = 60_000
const DEFAULT_RETRY_ON = ["429", "5xx", "network", "timeout"] as const
const RETRY_TOKEN = /^(?:[1-5]\d{2}|5xx|network|timeout)$/u

const isObject: (value: unknown) => value is JsonObject = Predicate.isObject

function own(record: JsonObject | undefined, key: string): unknown {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined
}

/** Parses one duration (`250ms`, `1s`, `1m`); ranges are refused for retry delay fields. */
function parseSingleDuration(
  raw: unknown,
  pointer: string,
  maxMs: number,
  issues: ClientIssue[],
  label: string,
): number | undefined {
  const value = durationMs(raw)
  if (value === undefined) {
    issues.push({
      pointer,
      message: `${label} must be a single duration such as 250ms, 1s or 1m (ranges are not allowed)`,
    })
    return undefined
  }
  if (value > maxMs) {
    issues.push({
      pointer,
      message: `${label} must be at most ${maxMs % 1000 === 0 ? `${maxMs / 1000}s` : `${maxMs}ms`}`,
    })
    return undefined
  }
  return value
}

/** A duration (`500ms`, `2s`, `1m`, a number of seconds) or, unless `single`, a range `1s-3s`. */
export function parseDurationRange(
  raw: string | number,
  single: boolean,
): Result.Result<Readonly<{ minMs: number; maxMs: number }>, string> {
  const text = typeof raw === "number" ? `${Math.round(raw * 1000)}ms` : raw
  const range = durationRangeMs(text)
  if (range === undefined || (single && text.includes("-")))
    return Result.fail(`must be a duration such as 500ms, 2s or 1m${single ? "" : ", or a range 1s-3s"}`)
  const [minMs, maxMs] = range
  return minMs > maxMs ? Result.fail("range start must not exceed its end") : Result.succeed({ minMs, maxMs })
}

/** Parses a fixed duration or an inclusive `A-B` range; reports issues at the pointer. */
function parseRange(
  raw: unknown,
  pointer: string,
  maxMs: number,
  issues: ClientIssue[],
  label: string,
): { minMs: number; maxMs: number } | undefined {
  if (typeof raw !== "string") {
    issues.push({ pointer, message: `${label} must be a duration such as 500ms, 2s, 1m or a range 100ms-500ms` })
    return undefined
  }
  const range = durationRangeMs(raw)
  if (range === undefined) {
    issues.push({ pointer, message: `${label} must be a duration such as 500ms, 2s, 1m or a range 100ms-500ms` })
    return undefined
  }
  const [minMs, maxMsValue] = range
  if (minMs > maxMs) {
    issues.push({ pointer, message: `${label} must be at most ${maxMs / 60_000}m` })
    return undefined
  }
  if (maxMsValue > maxMs) {
    issues.push({ pointer, message: `${label} must be at most ${maxMs / 60_000}m` })
    return undefined
  }
  if (minMs > maxMsValue) {
    issues.push({ pointer, message: `${label} range start must not exceed its end` })
    return undefined
  }
  return { minMs, maxMs: maxMsValue }
}

function parsePauseBlock(
  raw: unknown,
  pointer: string,
  issues: ClientIssue[],
  allowFalse = true,
): PlanClientPause | false | undefined {
  if (raw === false) {
    if (!allowFalse) {
      issues.push({ pointer, message: "pause: false is only allowed on a step, not in document defaults" })
      return undefined
    }
    return false
  }
  if (raw === true) {
    issues.push({ pointer, message: "pause must be an object with before/after or false, not true" })
    return undefined
  }
  if (!isObject(raw)) {
    issues.push({ pointer, message: "pause must be an object with before/after or false" })
    return undefined
  }
  const keys = Object.keys(raw)
  if (keys.length === 0) {
    issues.push({ pointer, message: "pause must declare before or after" })
    return undefined
  }
  let pause: PlanClientPause = {}
  let sawField = false
  for (const key of keys) {
    if (key !== "before" && key !== "after") {
      issues.push({ pointer: `${pointer}/${key}`, message: `unknown pause field "${key}": use before or after` })
      continue
    }
    sawField = true
    const side = own(raw, key)
    const range = isObject(side)
      ? Result.getOrElse(parsePause(side), (failure) => {
          issues.push({ pointer: `${pointer}/${key}`, message: `pause ${key} ${failure}` })
          return undefined
        })
      : parseRange(side, `${pointer}/${key}`, PAUSE_MAX_MS, issues, "pause " + key)
    if (range !== undefined) pause = { ...pause, ...sideOf(key, range) }
  }
  if (!sawField) return undefined
  if (pause.beforeMinMs === undefined && pause.afterMinMs === undefined) return undefined
  return pause
}

type RetryPartial = {
  maxAttempts?: number
  on?: string[]
  backoff?: PlanClientRetry["backoff"]
  delayMs?: number
  maxDelayMs?: number
  jitter?: PlanClientRetry["jitter"]
  respectRetryAfter?: boolean
  /** Whether the block itself declared each side, for merging defaults and pointers. */
  rawOn?: unknown
}

function parseRetryBlock(
  raw: unknown,
  pointer: string,
  issues: ClientIssue[],
  requireMaxAttempts: boolean,
  allowFalse = true,
): RetryPartial | false | undefined {
  if (raw === false) {
    if (!allowFalse) {
      issues.push({ pointer, message: "retry: false is only allowed on a step, not in document defaults" })
      return undefined
    }
    return false
  }
  if (raw === true) {
    issues.push({ pointer, message: "retry must be an object with maxAttempts or false, not true" })
    return undefined
  }
  if (!isObject(raw)) {
    issues.push({ pointer, message: "retry must be an object with maxAttempts or false" })
    return undefined
  }
  const keys = Object.keys(raw)
  if (keys.length === 0) {
    issues.push({ pointer, message: "retry must declare maxAttempts" })
    return undefined
  }
  const partial: RetryPartial = {}
  const allowed = new Set(["maxAttempts", "on", "backoff", "delay", "maxDelay", "jitter", "respectRetryAfter"])
  for (const key of keys) {
    if (!allowed.has(key)) {
      issues.push({ pointer: `${pointer}/${key}`, message: `unknown retry field "${key}"` })
    }
  }
  const rawMaxAttempts = own(raw, "maxAttempts")
  if (rawMaxAttempts === undefined) {
    if (requireMaxAttempts) {
      issues.push({ pointer: `${pointer}/maxAttempts`, message: "retry.maxAttempts is required (an integer 2..10)" })
    }
  } else if (
    typeof rawMaxAttempts !== "number" ||
    !Number.isInteger(rawMaxAttempts) ||
    rawMaxAttempts < 2 ||
    rawMaxAttempts > 10
  ) {
    issues.push({ pointer: `${pointer}/maxAttempts`, message: "retry.maxAttempts must be an integer from 2 to 10" })
  } else {
    partial.maxAttempts = rawMaxAttempts
  }

  const rawOn = own(raw, "on")
  if (rawOn !== undefined) {
    partial.rawOn = rawOn
    if (!Array.isArray(rawOn) || rawOn.length < 1 || rawOn.length > 8) {
      issues.push({ pointer: `${pointer}/on`, message: "retry.on must list 1 to 8 conditions" })
    } else {
      const seen = new Set<string>()
      const conditions: string[] = []
      for (const [index, token] of rawOn.entries()) {
        const at = `${pointer}/on/${index}`
        if (typeof token !== "string" || !RETRY_TOKEN.test(token)) {
          issues.push({
            pointer: at,
            message: `retry.on condition must be an exact status "100".."599", "5xx", "network" or "timeout"`,
          })
          continue
        }
        if (seen.has(token)) {
          issues.push({ pointer: at, message: `retry.on repeats condition "${token}"` })
          continue
        }
        seen.add(token)
        conditions.push(token)
      }
      partial.on = conditions
    }
  }

  const rawBackoff = own(raw, "backoff")
  if (rawBackoff !== undefined) {
    if (rawBackoff !== "fixed" && rawBackoff !== "exponential") {
      issues.push({ pointer: `${pointer}/backoff`, message: 'retry.backoff must be "fixed" or "exponential"' })
    } else {
      partial.backoff = rawBackoff
    }
  }

  const rawDelay = own(raw, "delay")
  if (rawDelay !== undefined) {
    const parsed = parseSingleDuration(rawDelay, `${pointer}/delay`, RETRY_DELAY_MAX_MS, issues, "retry.delay")
    if (parsed !== undefined) partial.delayMs = parsed
  }
  const rawMaxDelay = own(raw, "maxDelay")
  if (rawMaxDelay !== undefined) {
    const parsed = parseSingleDuration(
      rawMaxDelay,
      `${pointer}/maxDelay`,
      RETRY_MAX_DELAY_MAX_MS,
      issues,
      "retry.maxDelay",
    )
    if (parsed !== undefined) partial.maxDelayMs = parsed
  }

  const rawJitter = own(raw, "jitter")
  if (rawJitter !== undefined) {
    if (rawJitter !== "none" && rawJitter !== "full") {
      issues.push({ pointer: `${pointer}/jitter`, message: 'retry.jitter must be "none" or "full"' })
    } else {
      partial.jitter = rawJitter
    }
  }
  const rawRespect = own(raw, "respectRetryAfter")
  if (rawRespect !== undefined) {
    if (typeof rawRespect !== "boolean") {
      issues.push({ pointer: `${pointer}/respectRetryAfter`, message: "retry.respectRetryAfter must be a boolean" })
    } else {
      partial.respectRetryAfter = rawRespect
    }
  }
  return partial
}

function finalizeRetry(
  docPointer: string,
  docPartial: RetryPartial | undefined,
  stepPointer: string,
  stepPartial: RetryPartial | undefined,
  issues: ClientIssue[],
): PlanClientRetry | undefined {
  const merged: RetryPartial = {
    ...(docPartial ?? {}),
    ...Object.fromEntries(
      Object.entries(stepPartial ?? {}).filter(([key, value]) => key !== "rawOn" && value !== undefined),
    ),
  }
  const delayMs = merged.delayMs ?? 250
  const maxDelayMs = merged.maxDelayMs ?? Math.max(5000, delayMs)
  if (maxDelayMs < delayMs) {
    const pointer =
      stepPartial?.maxDelayMs !== undefined
        ? `${stepPointer}/maxDelay`
        : docPartial?.maxDelayMs !== undefined
          ? `${docPointer}/maxDelay`
          : stepPartial?.delayMs !== undefined
            ? `${stepPointer}/delay`
            : `${docPointer}/delay`
    issues.push({
      pointer,
      message: `retry.maxDelay (${maxDelayMs}ms) must be at least retry.delay (${delayMs}ms)`,
    })
  }
  if (merged.maxAttempts === undefined) {
    const pointer =
      stepPartial?.maxAttempts === undefined && stepPartial !== undefined
        ? `${stepPointer}/maxAttempts`
        : `${docPointer}/maxAttempts`
    if (!issues.some((issue) => issue.pointer === pointer)) {
      issues.push({ pointer, message: "retry.maxAttempts is required (an integer 2..10)" })
    }
    return undefined
  }
  if (maxDelayMs < delayMs) return undefined
  return {
    maxAttempts: merged.maxAttempts,
    on: merged.on ?? [...DEFAULT_RETRY_ON],
    backoff: merged.backoff ?? "exponential",
    delayMs,
    maxDelayMs,
    jitter: merged.jitter ?? "none",
    respectRetryAfter: merged.respectRetryAfter ?? true,
  }
}

function refusalStatuses(raw: unknown): Set<number> {
  const statuses = new Set<number>()
  if (!Array.isArray(raw)) return statuses
  for (const item of raw) {
    if (!isObject(item)) continue
    const list = own(item, "statuses")
    if (!Array.isArray(list)) continue
    for (const status of list) if (typeof status === "number" && Number.isInteger(status)) statuses.add(status)
  }
  return statuses
}

function onConflictIssues(
  retry: PlanClientRetry,
  refusal: Set<number>,
  docPointer: string,
  stepPointer: string,
  stepOnRaw: unknown,
  docOnRaw: unknown,
  stepRetryProvided: boolean,
  issues: ClientIssue[],
): void {
  if (refusal.size === 0) return
  for (const [index, token] of retry.on.entries()) {
    if (!/^\d{3}$/u.test(token)) continue
    const status = Number(token)
    if (!refusal.has(status)) continue
    const pointer = Array.isArray(stepOnRaw)
      ? `${stepPointer}/on/${index}`
      : Array.isArray(docOnRaw)
        ? `${docPointer}/on/${index}`
        : stepRetryProvided
          ? stepPointer
          : docPointer
    issues.push({
      pointer,
      message: `retry.on condition "${token}" conflicts with businessRefusals for this step: a declared business refusal is not retried`,
    })
  }
}

export type ResolvedClientSettings = {
  readonly defaults: { readonly pause?: PlanClientPause; readonly retry?: PlanClientRetry }
  readonly steps: ReadonlyMap<string, PlanClient>
  readonly issues: readonly ClientIssue[]
}

export const clientStepKey = (workflowId: string, stepId: string): string => `${workflowId}\u0000${stepId}`

/**
 * Resolves client defaults and per-step overrides for a decoded Arazzo document. A step that calls a
 * workflow sends nothing and has none; `stream`/`websocket` steps reject step-level retry and do not inherit document
 * retry.
 */
export function resolveClientSettings(document: ArazzoDocument): ResolvedClientSettings {
  const issues: ClientIssue[] = []
  const steps = new Map<string, PlanClient>()
  const load = document[LOAD_KEY]
  const docClientRaw = load.client
  const docClientPointer = `/${LOAD_KEY}/client`

  let docPause: PlanClientPause | false | undefined
  let docRetryPartial: RetryPartial | false | undefined
  if (docClientRaw !== undefined) {
    if (!isObject(docClientRaw)) {
      issues.push({
        pointer: docClientPointer,
        message: "x-capacitylab-load.client must be an object with pause and/or retry",
      })
    } else {
      if (Object.keys(docClientRaw).length === 0) {
        issues.push({ pointer: docClientPointer, message: "x-capacitylab-load.client must declare pause and/or retry" })
      }
      for (const key of Object.keys(docClientRaw)) {
        if (key !== "pause" && key !== "retry") {
          issues.push({
            pointer: `${docClientPointer}/${key}`,
            message: `unknown client field "${key}": use pause or retry`,
          })
        }
      }
      if (own(docClientRaw, "pause") !== undefined) {
        docPause = parsePauseBlock(own(docClientRaw, "pause"), `${docClientPointer}/pause`, issues, false)
      }
      if (own(docClientRaw, "retry") !== undefined) {
        docRetryPartial = parseRetryBlock(own(docClientRaw, "retry"), `${docClientPointer}/retry`, issues, true, false)
      }
    }
  }
  const docRetry =
    docRetryPartial !== undefined && docRetryPartial !== false
      ? finalizeRetry(`${docClientPointer}/retry`, docRetryPartial, `${docClientPointer}/retry`, undefined, issues)
      : undefined

  const defaultsPause = docPause !== undefined && docPause !== false ? docPause : undefined
  const defaultsRetry = docRetryPartial === false ? undefined : docRetry
  const defaults: { pause?: PlanClientPause; retry?: PlanClientRetry } = {
    ...(defaultsPause !== undefined &&
    (defaultsPause.beforeMinMs !== undefined || defaultsPause.afterMinMs !== undefined)
      ? { pause: defaultsPause }
      : {}),
    ...(defaultsRetry !== undefined ? { retry: defaultsRetry } : {}),
  }

  for (const [workflowIndex, workflow] of document.workflows.entries()) {
    for (const [stepIndex, step] of workflow.steps.entries()) {
      const stepPointer = `/workflows/${workflowIndex}/steps/${stepIndex}/${STEP_KEY}`
      const isSession = step["x-capacitylab-stream"] !== undefined || step["x-capacitylab-websocket"] !== undefined
      const raw = step[STEP_KEY]
      let mergedPause: PlanClientPause | undefined = defaultsPause === undefined ? undefined : { ...defaultsPause }
      let stepPause: PlanClientPause | false | undefined
      let stepRetryPartial: RetryPartial | false | undefined
      let stepRetryProvided = false
      let stepOnRaw: unknown

      if (raw !== undefined) {
        if (!isObject(raw)) {
          issues.push({
            pointer: stepPointer,
            message: "x-capacitylab-client must be an object with pause and/or retry",
          })
        } else {
          if (Object.keys(raw).length === 0) {
            issues.push({ pointer: stepPointer, message: "x-capacitylab-client must declare pause and/or retry" })
          }
          for (const key of Object.keys(raw)) {
            if (key !== "pause" && key !== "retry") {
              issues.push({
                pointer: `${stepPointer}/${key}`,
                message: `unknown client field "${key}": use pause or retry`,
              })
            }
          }
          if (own(raw, "pause") !== undefined) {
            stepPause = parsePauseBlock(own(raw, "pause"), `${stepPointer}/pause`, issues)
          }
          if (own(raw, "retry") !== undefined) {
            stepRetryProvided = true
            if (isSession) {
              issues.push({
                pointer: `${stepPointer}/retry`,
                message:
                  "retry applies only to ordinary HTTP steps, not to x-capacitylab-stream or x-capacitylab-websocket",
              })
            } else {
              stepRetryPartial = parseRetryBlock(
                own(raw, "retry"),
                `${stepPointer}/retry`,
                issues,
                docRetryPartial === false || docRetryPartial === undefined || docRetryPartial.maxAttempts === undefined,
              )
              if (isObject(stepRetryPartial)) stepOnRaw = stepRetryPartial.rawOn
            }
          }
        }
      }

      if (stepPause === false) {
        mergedPause = undefined
      } else if (stepPause !== undefined) {
        // Сторона заменяется целиком: форма умолчания чужим границам не подходит.
        const { beforeShape, afterShape, ...inherited } = mergedPause ?? {}
        mergedPause = {
          ...inherited,
          ...(beforeShape === undefined || stepPause.beforeMinMs !== undefined ? {} : { beforeShape }),
          ...(afterShape === undefined || stepPause.afterMinMs !== undefined ? {} : { afterShape }),
          ...stepPause,
        }
      }
      if (mergedPause !== undefined && mergedPause.beforeMinMs === undefined && mergedPause.afterMinMs === undefined) {
        mergedPause = undefined
      }

      const retryDisabled = (docRetryPartial === false && !stepRetryProvided) || stepRetryPartial === false
      let mergedRetry: PlanClientRetry | undefined
      if (!isSession && !retryDisabled) {
        const docPartialForStep =
          docRetryPartial !== undefined && docRetryPartial !== false ? docRetryPartial : undefined
        const stepPartialForMerge =
          stepRetryPartial !== undefined && stepRetryPartial !== false ? stepRetryPartial : undefined
        if (docPartialForStep !== undefined || stepPartialForMerge !== undefined) {
          if (docRetry === undefined && stepPartialForMerge === undefined) {
            mergedRetry = undefined
          } else {
            mergedRetry = finalizeRetry(
              `${docClientPointer}/retry`,
              docPartialForStep,
              `${stepPointer}/retry`,
              stepPartialForMerge,
              issues,
            )
          }
        }
        if (mergedRetry !== undefined) {
          const byStep = isObject(load.businessRefusals) ? own(load.businessRefusals, workflow.workflowId) : undefined
          const refusalRaw = isObject(byStep) ? own(byStep, step.stepId) : undefined
          const docOnRaw =
            docRetryPartial !== undefined && docRetryPartial !== false ? docRetryPartial.rawOn : undefined
          onConflictIssues(
            mergedRetry,
            refusalStatuses(refusalRaw),
            `${docClientPointer}/retry`,
            `${stepPointer}/retry`,
            stepOnRaw,
            docOnRaw,
            stepRetryProvided,
            issues,
          )
        }
      }

      if (mergedPause !== undefined || mergedRetry !== undefined) {
        const client: PlanClient = {
          ...(mergedPause !== undefined ? { pause: mergedPause } : {}),
          ...(mergedRetry !== undefined ? { retry: mergedRetry } : {}),
        }
        steps.set(clientStepKey(workflow.workflowId, step.stepId), client)
      }
    }
  }
  return { defaults, steps, issues }
}

/** Check warning for plans with retry: conditional waits are not in the slot estimate. */
export function clientRetryWarning(steps: readonly { readonly client?: PlanClient }[]): string | undefined {
  const retries = steps.flatMap((step) => (step.client?.retry !== undefined ? [step.client.retry] : []))
  if (retries.length === 0) return undefined
  const maxAttempts = Math.max(...retries.map((retry) => retry.maxAttempts))
  return `this plan retries HTTP steps (up to ${maxAttempts} attempts): retry waits are not counted in the slot estimate, so unsent_slot/not_delivered may rise under a degrading target — raise --max-vus or review the retry policy. Price, machine size and engine_rate_over_limit intentionally count the worst-case maxAttempts even on a healthy target.`
}
