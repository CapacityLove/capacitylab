// Прогон на своей машине, отправленный в общую историю (`capacitylab-load upload`): что уходит и под какими именами.
import { Schema, SchemaAST } from "effect"
import type { ApiRun } from "./api"
import { REASON_HINTS_EN } from "./analysis/texts"
import { Summary } from "./analysis/summary"
import { StopConditions } from "./load-plan"
import { RunName, RunTag } from "./requests"
import { MAX_TAGS } from "./run-limits"
import { intBetween, text } from "./schema-fields"

/** Тело: сводка до SUMMARY_MAX_BYTES и сведения о прогоне рядом. */
export const LOCAL_RUN_FACTS_BYTES = 65_536

/** Конечное число бывает и 1e300: такой p95 испортил бы и графики, и сравнение. */
const LARGEST = 1e15
const sane = (value: unknown): boolean =>
  typeof value === "number"
    ? Math.abs(value) <= LARGEST
    : typeof value !== "object" || value === null || Object.values(value).every(sane)

const amount = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1e9 }))
const LocalTarget = Schema.Struct({
  origins: Schema.Array(text(2048)).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  digest: text(128),
  workflows: Schema.Array(
    Schema.Struct({
      id: text(120),
      name: text(300),
      steps: intBetween(0, 10_000),
      background: Schema.optionalKey(Schema.Literal(true)),
    }),
  ).check(Schema.isMaxLength(64)),
  rps: amount,
  duration_s: amount,
  planned_iterations: intBetween(0, 1e12),
  smoke: Schema.Boolean,
  closed: Schema.optionalKey(Schema.Struct({ users: amount, max_rate: Schema.optionalKey(amount) })),
  stop_conditions: Schema.optionalKey(StopConditions),
})

export const LocalRun = Schema.Struct({
  status: Schema.Literals(["done", "failed", "stopped"]),
  name: Schema.optionalKey(RunName),
  tags: Schema.optionalKey(Schema.Array(RunTag).check(Schema.isMaxLength(MAX_TAGS))),
  target: LocalTarget,
  summary: Summary,
}).check(Schema.makeFilter((run) => sane(run) || `A number is over ${LARGEST}.`))
export type LocalRun = typeof LocalRun.Type

/** Поля строк, где стоит код из словаря движка, а не имя из сценария. Прочие строки считаются именами. */
const CODES = new Set(
  "method phase cause fn metric stat purpose cut marks commit version cipher dns_select capabilities_used preview trace_id not_after what kind digest".split(
    " ",
  ),
)
/** Словари, чьи ключи — коды протокола. */
const CODE_KEYS = new Set("statuses finish closed sources endings encodings http_versions tls codes counts".split(" "))
const isReason = (value: string) =>
  value in REASON_HINTS_EN || /^(?:[1-5]\d\d|[1-5]xx|other|check|[A-Z]{5,20})$/u.test(value)
const isCode = (path: ReadonlyArray<string>, value: string, key: boolean) => {
  const field = path.at(-1) ?? ""
  if (key ? CODE_KEYS.has(field) : CODES.has(field)) return true
  // Причину вместо кода может назвать сценарий.
  return ["code", "reason", "reasons", "failed", "outcome"].includes(field) && isReason(value)
}

export type NameKind = "target" | "path" | "scenario" | "step" | "stage" | "name"
const KINDS: Readonly<Record<string, NameKind>> = {
  ...Object.fromEntries(
    "origins host url target proxy address addresses subject issuer names remote"
      .split(" ")
      .map((field) => [field, "target"]),
  ),
  path: "path",
  workflow: "scenario",
  workflows: "scenario",
  operation: "step",
  operations: "step",
  step: "step",
  of: "step",
  stage: "stage",
  stage_id: "stage",
  stages: "stage",
}
const kindOf = (path: ReadonlyArray<string>): NameKind =>
  KINDS[path.at(-1) ?? ""] ??
  (path.at(-1) === "id" || path.at(-1) === "name" ? KINDS[path.at(-2) ?? ""] : undefined) ??
  "name"

type Rename = (value: string, kind: NameKind) => string

/** Обойти значение по схеме: каждую строку, которая не код и не слово схемы, и каждый ключ словаря — через `rename`. */
function eachName(ast: SchemaAST.AST, value: unknown, path: ReadonlyArray<string>, rename: Rename): unknown {
  if (value === undefined || value === null) return value
  if (SchemaAST.isSuspend(ast)) return eachName(ast.thunk(), value, path, rename)
  if (SchemaAST.isUnion(ast)) {
    const own = ast.types.find((type) => Schema.is(Schema.make(type))(value)) ?? ast.types[0]
    return own === undefined ? value : eachName(own, value, path, rename)
  }
  if (SchemaAST.isString(ast) && typeof value === "string")
    return isCode(path, value, false) ? value : rename(value, kindOf(path))
  if (SchemaAST.isArrays(ast) && Array.isArray(value))
    return value.map((item, at) => {
      const type = ast.elements[at] ?? ast.rest[0]
      return type === undefined ? item : eachName(type, item, path, rename)
    })
  if (!SchemaAST.isObjects(ast) || typeof value !== "object") return value
  const known = new Map(ast.propertySignatures.map(({ name, type }) => [String(name), type]))
  const [rows] = ast.indexSignatures
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const type = known.get(key)
      if (type !== undefined) return [key, eachName(type, item, [...path, key], rename)]
      if (rows === undefined) return [key, item]
      return [isCode(path, key, true) ? key : rename(key, kindOf(path)), eachName(rows.type, item, path, rename)]
    }),
  )
}

const localAst = SchemaAST.toType(LocalRun.ast)

/** Имена тела по видам: всё, что в нём есть, кроме чисел и кодов. */
export function namesIn(run: LocalRun): Partial<Record<NameKind, string[]>> {
  const found: Partial<Record<NameKind, Set<string>>> = {}
  eachName(localAst, run, [], (value, kind) => {
    ;(found[kind] ??= new Set()).add(value)
    return value
  })
  return Object.fromEntries(Object.entries(found).map(([kind, values]) => [kind, [...values]]))
}

/**
 * Имена → `target-1`, `step-3`. Номер — место в плане: у движка есть строка каждой операции плана, поэтому у прогонов
 * одного сценария имена совпадают.
 */
function withoutNames(run: LocalRun): LocalRun {
  const aliases = new Map<string, string>()
  const count: Partial<Record<NameKind, number>> = {}
  const rename: Rename = (value, kind) => {
    const known = aliases.get(value)
    if (known !== undefined) return known
    count[kind] = (count[kind] ?? 0) + 1
    const alias = `${kind}-${count[kind]}`
    aliases.set(value, alias)
    return alias
  }
  for (const origin of run.target.origins) rename(origin, "target")
  for (const { id } of run.target.workflows) rename(id, "scenario")
  for (const { operation } of run.summary.operations ?? []) rename(operation, "step")
  for (const { path } of run.summary.operations ?? []) rename(path, "path")
  for (const { id } of run.summary.stages ?? []) rename(id, "stage")
  const { name: _name, tags: _tags, ...rest } = run
  const target = { ...run.target, workflows: run.target.workflows.map((row) => ({ ...row, name: row.id })) }
  // Обход меняет только строки: форма прежняя.
  return eachName(localAst, { ...rest, target }, [], rename) as LocalRun
}

/** Сводка без того, что ставит сервис, и без строк данных. */
const measuredOnly = ({
  variables: _variables,
  previous: _previous,
  noise: _noise,
  part: _part,
  seed: _seed,
  started_at: _started,
  ended_at: _ended,
  ...summary
}: Summary): Summary => summary

/** Сводка без примеров: текстов ошибок, запросов и итераций. Счёт по причинам остаётся. */
function withoutExamples({ exemplars: _exemplars, iterations: _iterations, captured: _captured, ...summary }: Summary) {
  const { generator_abort, generator_errors, failures, captures, otlp, otlp_by_receiver } = summary
  const quiet = <T extends { readonly last_error?: string }>({ last_error: _error, ...row }: T) => row
  return {
    ...summary,
    ...(generator_abort === undefined ? {} : { generator_abort: { exit_code: generator_abort.exit_code } }),
    ...(generator_errors === undefined
      ? {}
      : { generator_errors: generator_errors.map(({ sample: _sample, ...row }) => row) }),
    ...(captures === undefined ? {} : { captures: captures.map(({ error: _error, ...row }) => row) }),
    ...(otlp === undefined ? {} : { otlp: quiet(otlp) }),
    ...(otlp_by_receiver === undefined ? {} : { otlp_by_receiver: otlp_by_receiver.map(quiet) }),
    ...(failures === undefined
      ? {}
      : {
          failures: failures.map(({ texts: _texts, texts_other: _other, transport, ...row }) => ({
            ...row,
            ...(transport === undefined
              ? {}
              : { transport: transport.map(({ sample: _sample, certificate: _certificate, ...cause }) => cause) }),
          })),
        }),
  } satisfies Summary
}

type Finished = Pick<ApiRun, "status" | "tags" | "target"> & { readonly summary: Summary }

/** Что уйдёт в сервис: ничего, кроме этого тела. */
export function localRunOf(
  { status, tags, target = {}, summary }: Finished,
  options: { readonly name?: string | undefined; readonly source: boolean; readonly errors: boolean },
): LocalRun {
  const measured = measuredOnly(summary)
  const { exemplars, iterations: _iterations, ...rest } = measured
  const errors = exemplars?.filter(({ kind }) => kind === "error")
  const run: LocalRun = {
    status: status === "failed" || status === "stopped" ? status : "done",
    ...(tags === undefined || tags.length === 0 ? {} : { tags }),
    target: {
      origins: target.origins ?? [target.origin ?? "unknown"],
      digest: target.digest ?? "",
      workflows: target.workflows ?? [],
      rps: target.rps ?? summary.rps_actual,
      duration_s: target.duration_s ?? summary.duration_s,
      planned_iterations: target.planned_iterations ?? summary.planned ?? 0,
      smoke: target.smoke === true,
      ...(target.closed === undefined ? {} : { closed: target.closed }),
      ...(target.stop_conditions === undefined ? {} : { stop_conditions: target.stop_conditions }),
    },
    summary: options.errors
      ? { ...rest, ...(errors === undefined ? {} : { exemplars: errors }) }
      : withoutExamples(measured),
  }
  // Имя прогона человек написал для этой отправки сам: оно уходит и без имён сценария.
  const named = options.source ? run : withoutNames(run)
  return options.name === undefined ? named : { ...named, name: options.name }
}
