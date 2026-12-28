/** Настройки k6: исполнители, пороги и ключи `options` — из `k6 inspect`, `metadata.json` или литерала скрипта. */
import type { Capability, CapabilityId, CapabilityTable } from "./capabilities.js"
import { DocumentBlock } from "./document.js"
import { fieldsOf, get, isFields, listOf, numberOf, textOf, type Fields } from "./limits.js"
import {
  composeLoad,
  NO_LOAD,
  secondsOf,
  type ComposedLoad,
  type Schedule,
  type ScenarioLoad,
} from "./load-schedule.js"
import type { Origin, Plan } from "./model.js"
import type { Reporter } from "./report.js"

const STOP_CONDITIONS_MAX = 8
/** Самая долгая задержка остановки в LOAD/. */
const DELAY_MAX_SECONDS = 3600
const DEFAULT_REDIRECTS = 10
const PERCENTILES: Readonly<Record<string, "p50" | "p90" | "p95" | "p99">> = {
  "50": "p50",
  "90": "p90",
  "95": "p95",
  "99": "p99",
}
/** Метрики, которые k6 считает сам; остальные — свои у скрипта. */
const BUILT_IN =
  /^(?:http_|ws_|grpc_|browser_|data_|iterations?$|iteration_duration$|dropped_iterations$|vus|checks$|group_duration$)/u
/** Настройки вывода и окружения: на нагрузку они не влияют. */
const SILENT = new Set([
  "scenarios",
  "vus",
  "duration",
  "iterations",
  "stages",
  "thresholds",
  "summaryTrendStats",
  "summaryTimeUnit",
  "systemTags",
  "setupTimeout",
  "teardownTimeout",
  "discardResponseBodies",
  "throw",
  "cloud",
  "ext",
  "totalDuration",
  "maxVUs",
  "noUsageReport",
  "paused",
  "httpDebug",
  "tags",
  "userAgent",
  "insecureSkipTLSVerify",
  "maxRedirects",
  "executionSegment",
  "executionSegmentSequence",
  "linger",
  "minIterationDuration",
  "noCookiesReset",
])
const ROWS: Readonly<Record<string, CapabilityId>> = {
  tlsAuth: "mtls",
  rps: "request_rate_cap",
}

/** Наибольший `drain` профиля. */
const DRAIN_MAX_SECONDS = 3600

/** Паузы одной итерации в секундах и наибольшее число её запросов. */
export type Pass = Readonly<{ pauseSeconds: number; requests: number }>
/** `maxDuration` исполнителей с числом итераций, если скрипт его не назвал. */
const K6_BUDGET_SECONDS = 600

/** Сценарий k6: функция, которую он исполняет, и его переменные. */
export type K6Scenario = Readonly<{
  name: string
  exec: string
  env: Readonly<Record<string, string>>
  spec: Fields
  origin: Origin
}>

export class K6Options {
  readonly scenarios: readonly K6Scenario[]

  constructor(
    readonly options: Fields,
    private readonly origin: Origin,
    private readonly table: CapabilityTable,
    private readonly report: Reporter,
  ) {
    const named = Object.entries(fieldsOf(options["scenarios"]))
    this.scenarios =
      named.length > 0
        ? named.map(([name, spec]) => ({
            name,
            exec: textOf(get(spec, "exec")) ?? "default",
            env: Object.fromEntries(
              Object.entries(fieldsOf(get(spec, "env"))).map(([key, value]) => [key, textOf(value) ?? ""]),
            ),
            spec: fieldsOf(spec),
            origin: { ...origin, pointer: `${origin.pointer}/scenarios/${name}` },
          }))
        : [{ name: "default", exec: "default", env: {}, spec: shortcut(options), origin }]
  }

  /** Настройки прямо просят идти по 3xx; умолчание k6 — 10 переходов — потерей не называется. */
  get asksRedirects(): boolean {
    const most = numberOf(this.options["maxRedirects"])
    return most !== undefined && most > 0 && most !== DEFAULT_REDIRECTS
  }

  private get paceSeconds(): number | undefined {
    const seconds = secondsOf(this.options["minIterationDuration"], "ms")
    return seconds === undefined || seconds <= 0 ? undefined : seconds
  }

  /**
   * Нагрузка всех сценариев; `pass` — паузы и запросы одной итерации сценария, `whole` — все сценарии ходят одним
   * workflow. Веса — по порядку `scenarios`.
   */
  load(pass: (name: string) => Pass, whole: boolean): ComposedLoad | undefined {
    const parts: ScenarioLoad[] = []
    let budget = false
    const drains: number[] = []
    for (const { name, spec, origin } of this.scenarios) {
      const schedule = this.schedule(name, spec, pass(name), origin)
      if (schedule === "budget") budget = true
      else if (schedule !== undefined)
        parts.push({
          name,
          schedule:
            schedule.kind === "closed" && this.paceSeconds !== undefined
              ? { ...schedule, paceSeconds: this.paceSeconds }
              : schedule,
          origin,
          startSeconds: secondsOf(spec["startTime"], "ms") ?? 0,
        })
      const stop = secondsOf(spec["gracefulStop"], "ms")
      const down = secondsOf(spec["gracefulRampDown"], "ms")
      if (stop !== undefined && stop !== 30) drains.push(Math.min(DRAIN_MAX_SECONDS, Math.ceil(stop)))
      if (down !== undefined && down !== 30)
        this.report.row(this.table.graceful_stop, origin, `${name}: gracefulRampDown ${down}s`)
      if (this.paceSeconds !== undefined && typeof schedule === "object" && schedule.kind === "open")
        this.report.row(this.table.pacing, origin, `${name}: minIterationDuration`)
    }
    const composed = composeLoad(parts, "k6", this.table, this.report, whole)
    if (composed === undefined) return budget ? { load: NO_LOAD, weights: this.scenarios.map(() => 1) } : undefined
    // Веса — по всем сценариям; без расписания вес нулевой.
    const weights = this.scenarios.map(({ name }) => {
      const index = parts.findIndex((part) => part.name === name)
      return index === -1 ? 0 : composed.weights[index]!
    })
    // Срок у прогона один: берётся наибольший из названных.
    const drain = (this.table.graceful_stop as Capability).write?.({ seconds: Math.max(...drains) })
    const { load } = composed
    const ended =
      drains.length === 0 || drain === undefined
        ? load
        : {
            ...load,
            runs: Object.fromEntries(Object.entries(load.runs).map(([name, run]) => [name, { ...run, ...drain }])),
          }
    return { load: this.tagged(ended), weights }
  }

  private tagged(load: ComposedLoad["load"]): ComposedLoad["load"] {
    const all = Object.entries(fieldsOf(this.options["tags"])).map(([key, value]) =>
      `${key}:${textOf(value) ?? ""}`.replace(/[^A-Za-z0-9._:=/+-]/gu, "_").slice(0, 64),
    )
    const tags = all.slice(0, 10)
    if (all.length > tags.length)
      this.report.add({
        code: "too_many_tags",
        level: "lost",
        origin: this.origin,
        element: `tags: ${all.slice(10).join(", ")}`,
        reason: "a run carries at most 10 tags",
        action: "leave the tags you search the runs by",
      })
    if (tags.length === 0) return load
    return {
      ...load,
      runs: Object.fromEntries(Object.entries(load.runs).map(([name, run]) => [name, { ...run, tags }])),
    }
  }

  // ---- Исполнители ----

  private schedule(name: string, spec: Fields, pass: Pass, origin: Origin): Schedule | "budget" | undefined {
    const executor = textOf(spec["executor"]) ?? ""
    const duration = secondsOf(spec["duration"], "ms") ?? 0
    const unit = secondsOf(spec["timeUnit"], "ms") ?? 1
    const stages = listOf(spec["stages"]).map((stage) => ({
      seconds: secondsOf(get(stage, "duration"), "ms") ?? 0,
      target: numberOf(get(stage, "target")) ?? 0,
    }))
    const maxVUs = numberOf(spec["maxVUs"]) ?? numberOf(spec["preAllocatedVUs"])
    const cap = maxVUs === undefined || maxVUs <= 0 ? {} : { maxVUs }
    const lost = (row: CapabilityId, element: string) => {
      this.report.row(this.table[row], origin, `${name}: ${element}`)
      return undefined
    }
    switch (executor) {
      case "constant-arrival-rate": {
        const rate = (numberOf(spec["rate"]) ?? 0) / unit
        return { kind: "open", ramps: [{ seconds: duration, from: rate, to: rate }], ...cap }
      }
      case "ramping-arrival-rate": {
        const start = (numberOf(spec["startRate"]) ?? 0) / unit
        return {
          kind: "open",
          ramps: stages.map(({ seconds, target }, index) => ({
            seconds,
            to: target / unit,
            ...(index === 0 ? { from: start } : {}),
          })),
          ...cap,
        }
      }
      case "constant-vus":
        return {
          kind: "closed",
          users: numberOf(spec["vus"]) ?? 1,
          rampUpSeconds: 0,
          holdSeconds: duration,
          ...pass,
        }
      case "ramping-vus":
        return this.ramping(name, numberOf(spec["startVUs"]) ?? 1, stages, pass, origin)
      case "shared-iterations":
      case "per-vu-iterations":
        return this.budget(name, spec, executor, pass, origin)
      case "externally-controlled":
        return lost("live_control", executor)
      default:
        return executor === "" ? undefined : lost("unsupported_element", `executor ${executor}`)
    }
  }

  /** Число итераций вместо срока: общее или у каждого пользователя. */
  private budget(name: string, spec: Fields, executor: string, pass: Pass, origin: Origin): Schedule | "budget" {
    const [users, iterations] = [numberOf(spec["vus"]) ?? 1, numberOf(spec["iterations"]) ?? 1]
    const row: Capability = this.table.iteration_budget
    if (row.write === undefined || users <= 0 || iterations <= 0) {
      this.report.row(row, origin, `${name}: ${executor}, ${iterations} iterations`)
      return "budget"
    }
    const own = executor === "per-vu-iterations" ? { perUser: iterations } : { total: Math.max(users, iterations) }
    const budget = { ...own, maxSeconds: secondsOf(spec["maxDuration"], "ms") ?? K6_BUDGET_SECONDS }
    return { kind: "closed", users, rampUpSeconds: 0, holdSeconds: 0, ...pass, budget }
  }

  /** Подъём от нуля и одна полка переносятся; остальное — наибольшая полка. */
  private ramping(
    name: string,
    start: number,
    stages: readonly Readonly<{ seconds: number; target: number }>[],
    pass: Pass,
    origin: Origin,
  ): Schedule | undefined {
    const users = Math.max(start, ...stages.map(({ target }) => target))
    if (users <= 0) return undefined
    const total = stages.reduce((sum, { seconds }) => sum + seconds, 0)
    const reached = stages.findIndex(({ target }) => target === users)
    const rampUpSeconds =
      start === users ? 0 : stages.slice(0, reached + 1).reduce((sum, { seconds }) => sum + seconds, 0)
    const after = stages.slice(start === users ? 0 : reached + 1)
    const isShelf = after.every(({ target }, index) => target === users || (target === 0 && index === after.length - 1))
    const isSimple = (start === users || (start <= 1 && reached === 0)) && isShelf
    const steps = stages.map(({ seconds, target }) => ({ seconds, to: target }))
    if (isSimple && after.at(-1)?.target === 0)
      this.report.add({
        code: "ramp_down",
        level: "changed",
        origin,
        element: name,
        reason: "users do not leave one by one: the last ramp to 0 became part of the hold",
        action: "nothing: the length of the run is the same",
      })
    return {
      kind: "closed",
      users,
      rampUpSeconds,
      holdSeconds: Math.max(1, total - rampUpSeconds),
      ...pass,
      ...(isSimple ? {} : { stages: { start, steps } }),
    }
  }

  // ---- Пороги и прочие ключи ----

  limits(requests: readonly string[]): Pick<Plan, "slo" | "stop"> {
    const latencies: Readonly<{ percentile: "p50" | "p90" | "p95" | "p99"; maxMs: number }>[] = []
    let errorRatio: number | undefined
    let delay = 0
    const when: Record<string, unknown>[] = []
    for (const [metric, list] of Object.entries(fieldsOf(this.options["thresholds"]))) {
      const [, name = metric, filter] = /^([^{]+)(?:\{(.*)\})?$/u.exec(metric) ?? []
      for (const item of Array.isArray(list) ? list : [list]) {
        const text = (textOf(item) ?? textOf(get(item, "threshold")) ?? "").trim()
        const element = `${metric}: ${text}`
        const lost = (row: CapabilityId) => this.report.row(this.table[row], this.origin, element)
        const match =
          /^(p\((\d+(?:\.\d+)?)\)|avg|min|med|max|rate|count|value)\s*(<=?|>=?|={2,3}|!=)\s*(\d+(?:\.\d+)?)$/u.exec(
            text,
          )
        const percentile = match?.[1] === "med" ? "p50" : PERCENTILES[match?.[2] ?? ""]
        const isUpper = match?.[3]?.startsWith("<") === true
        const limit = Number(match?.[4])
        const latency = name === "http_req_duration" && percentile !== undefined && isUpper && limit > 0
        const errors = name === "http_req_failed" && match?.[1] === "rate" && isUpper && limit > 0 && limit < 1
        if (!latency && !errors) {
          lost(
            name === "checks"
              ? "slo_checks"
              : name === "iteration_duration"
                ? "slo_iteration_duration"
                : BUILT_IN.test(name)
                  ? "slo_metric"
                  : "slo_custom_metric",
          )
          continue
        }
        const scope = this.scopeOf(filter, requests)
        const aborts = get(item, "abortOnFail") === true
        // Область условия есть только у остановки; порог с меткой без остановки пока негде записать.
        if (scope === undefined || (filter !== undefined && !aborts)) {
          lost("slo_tag_filter")
          continue
        }
        if (errors) this.report.rowOnce(this.table.failure_definition, this.origin, "http_req_failed")
        if (aborts && when.length >= STOP_CONDITIONS_MAX)
          this.report.add({
            code: "too_many_stop_conditions",
            level: "lost",
            origin: this.origin,
            element,
            reason: `a run stops on at most ${STOP_CONDITIONS_MAX} conditions`,
            action: "keep the thresholds that matter most and drop the rest from the script",
          })
        else if (aborts) {
          when.push({ ...(latency ? { [percentile!]: `${limit}ms` } : { errors: limit }), ...scope })
          const seconds = secondsOf(get(item, "delayAbortEval"), "ms")
          // Задержка у остановки одна: самая долгая.
          if (seconds !== undefined && seconds >= 1 && seconds <= DELAY_MAX_SECONDS)
            delay = Math.max(delay, Math.ceil(seconds))
          else if (get(item, "delayAbortEval") !== undefined)
            this.report.row(
              this.table.stop_delay,
              this.origin,
              `${element}, delayAbortEval ${textOf(get(item, "delayAbortEval")) ?? ""}`,
            )
        }
        if (filter !== undefined) continue
        if (errors) errorRatio = Math.min(errorRatio ?? 1, limit)
        else latencies.push({ percentile: percentile!, maxMs: Math.max(1, Math.round(limit)) })
      }
    }
    // Цель по времени одна: p95, если он есть; прочие названы в отчёте.
    const latency = latencies.find(({ percentile }) => percentile === "p95") ?? latencies[0]
    for (const other of latencies)
      if (other !== latency)
        this.report.row(
          this.table.slo_metric,
          this.origin,
          `http_req_duration: ${other.percentile} < ${other.maxMs}ms beside ${latency!.percentile}`,
        )
    return {
      ...(latency === undefined && errorRatio === undefined
        ? {}
        : {
            slo: { ...(latency === undefined ? {} : { latency }), ...(errorRatio === undefined ? {} : { errorRatio }) },
          }),
      ...(when.length === 0
        ? {}
        : {
            stop: {
              when,
              ...(delay === 0 ? {} : ((this.table.stop_delay as Capability).write!({ seconds: delay }) as object)),
            },
          }),
    }
  }

  /** `{scenario:buy}` и `{name:…}` — область; прочие метки и имена, которые значат не один запрос, — undefined. */
  private scopeOf(filter: string | undefined, requests: readonly string[]): Record<string, unknown> | undefined {
    if (filter === undefined) return {}
    const out: Record<string, string[]> = {}
    for (const pair of filter.split(",")) {
      const at = pair.indexOf(":")
      const [key, value] = [pair.slice(0, at).trim(), pair.slice(at + 1).trim()]
      if (key === "scenario" && this.scenarios.some(({ name }) => name === value)) out["workflows"] = [value]
      else if (key === "name" && requests.filter((name) => name === value).length === 1) out["operations"] = [value]
      else return undefined
    }
    return out
  }

  /** Поля блока документа: `hosts` и `dns`. */
  readonly block = new DocumentBlock()

  /** `hosts` и `dns` скрипта; маска k6 накрывает имена любой глубины, маска LOAD/ — одной. */
  private network(): void {
    const { hosts, dns } = this.options
    const lost = (row: Capability, element: string) => this.report.row(row, this.origin, element)
    for (const [name, place] of Object.entries(fieldsOf(hosts))) {
      const rule = { hosts: { [name.toLowerCase()]: place } }
      if (name.includes("*") || !this.block.carry(this.table.host_aliases, rule))
        lost(this.table.host_aliases, `hosts: ${name}`)
    }
    if (!isFields(dns) || Object.keys(dns).length === 0) return
    const { ttl, select, policy } = dns
    const seconds = secondsOf(ttl, "ms")
    const family = { any: "auto", preferIPv4: "prefer4", preferIPv6: "prefer6", onlyIPv4: "only4", onlyIPv6: "only6" }[
      textOf(policy) ?? ""
    ]
    const written = {
      ...(ttl === undefined ? {} : { ttl: ttl === "inf" ? ttl : seconds === 0 ? 0 : `${seconds}s` }),
      ...(select === undefined ? {} : { select }),
      ...(policy === undefined ? {} : { family: family ?? policy }),
    }
    if (!this.block.carry(this.table.ip_family, { dns: written })) lost(this.table.ip_family, "dns")
  }

  /** Ключи, у которых нет своего места в LOAD/. */
  others(): void {
    this.network()
    if (this.options["insecureSkipTLSVerify"] === true)
      this.report.add({
        code: "run_flag",
        level: "changed",
        origin: this.origin,
        element: "insecureSkipTLSVerify",
        reason: "certificates are a choice of a run, not of the scenario",
        action: "pass --insecure to `run` if the stand needs it",
      })
    for (const [key, value] of Object.entries(this.options)) {
      if (
        key === "hosts" ||
        key === "dns" ||
        SILENT.has(key) ||
        value === null ||
        value === false ||
        value === 0 ||
        value === ""
      )
        continue
      if ((Array.isArray(value) && value.length === 0) || (isFields(value) && Object.keys(value).length === 0)) continue
      if (key === "rps" && this.block.carry(this.table.request_rate_cap, { rps: value })) continue
      const row: Capability = this.table[ROWS[key] ?? "unsupported_element"]
      this.report.row(row, this.origin, key)
    }
  }
}

/** Короткая запись без `scenarios`: те же правила старшинства, что у k6. */
function shortcut(options: Fields): Fields {
  const { vus, duration, iterations, stages } = options as Record<string, unknown>
  if (iterations !== undefined && iterations !== null) return { executor: "shared-iterations", iterations, vus }
  if (listOf(stages).length > 0) return { executor: "ramping-vus", startVUs: vus ?? 1, stages }
  if (duration !== undefined && duration !== null) return { executor: "constant-vus", vus: vus ?? 1, duration }
  return {}
}
