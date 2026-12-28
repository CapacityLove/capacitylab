import { Predicate, Result, Schema } from "effect"
import { parseResponseSelector, parseStepValue } from "./business-expressions"
import { jsonPointerSchema } from "./ids"
import { workflowConditionSchema } from "./workflow-conditions"

/** Имена полей и заголовков, которые движок скрывает в любом выводе сверх встроенного списка (`redact`). */
export const redactNamesSchema = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(50),
  Schema.isUnique(),
)

const CHECK_KINDS = {
  json_pointer_equals: {
    kind: Schema.Literal("json_pointer_equals"),
    pointer: jsonPointerSchema,
    expected: Schema.Json,
  },
  text_contains: {
    kind: Schema.Literal("text_contains"),
    expected: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  },
  body_bytes_equals: {
    kind: Schema.Literal("body_bytes_equals"),
    expected: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(16777216)),
  },
  body_sha256_equals: {
    kind: Schema.Literal("body_sha256_equals"),
    expected: Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)),
  },
} as const

/** Проверка операции (`responseChecks`): только вид и ожидаемое. */
export const responseCheckSchema = Schema.Union([
  Schema.Struct(CHECK_KINDS.json_pointer_equals),
  Schema.Struct(CHECK_KINDS.text_contains),
  Schema.Struct(CHECK_KINDS.body_bytes_equals),
  Schema.Struct(CHECK_KINDS.body_sha256_equals),
])

const EXPRESSION =
  /(?:^|\{)\$(?:(?:fn|user|inputs|steps|workflows|outputs|response|request|cookies|room|run|workflow|step)\.|(?:url|method|statusCode)(?:$|\}))/u
/** Ожидаемое, которое считает движок: ссылка, вставка или `$fn`. Прочий текст с `$` буквален. */
export const isCheckExpression = (value: unknown): value is string =>
  typeof value === "string" && EXPRESSION.test(value)

/** Выражение проверки: ответ, входы, прежние шаги и функции. */
export function checkExpressionIssue(text: string): string | undefined {
  if (Result.isSuccess(parseResponseSelector(text))) return undefined
  const value = parseStepValue(text)
  return Result.isSuccess(value) ? undefined : value.failure
}
const expressionSchema = Schema.String.check(
  Schema.isMaxLength(8192),
  Schema.makeFilter((text) =>
    isCheckExpression(text) ? (checkExpressionIssue(text) ?? true) : "Expected a value or an expression",
  ),
)
const staticOr = <S extends Schema.ConstraintDecoder<unknown> & Schema.Top>(literal: S) =>
  Schema.Union([literal, expressionSchema])

const sizeSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2 ** 40))
const schemaNameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))
/** Схемы ответов плана: JSON Schema, которую движок проверяет целиком (`cli/answer-schemas.ts`). */
export const answerSchemasSchema = Schema.Record(
  schemaNameSchema,
  Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Json)]),
).check(Schema.isMaxProperties(128))
/** Виды проверок шага: у прежних четырёх ожидаемое может быть выражением. */
const STEP_KINDS = {
  json_pointer_equals: {
    ...CHECK_KINDS.json_pointer_equals,
    expected: Schema.Json.check(
      Schema.makeFilter((value) => (isCheckExpression(value) ? (checkExpressionIssue(value) ?? true) : true)),
    ),
  },
  text_contains: {
    ...CHECK_KINDS.text_contains,
    expected: CHECK_KINDS.text_contains.expected.check(
      Schema.makeFilter((value) => (isCheckExpression(value) ? (checkExpressionIssue(value) ?? true) : true)),
    ),
  },
  body_bytes_equals: { ...CHECK_KINDS.body_bytes_equals, expected: staticOr(CHECK_KINDS.body_bytes_equals.expected) },
  body_sha256_equals: {
    ...CHECK_KINDS.body_sha256_equals,
    expected: staticOr(CHECK_KINDS.body_sha256_equals.expected),
  },
  text_matches: {
    kind: Schema.Literal("text_matches"),
    pattern: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(1024),
      Schema.makeFilter(
        (pattern) => !isCheckExpression(pattern) || "A pattern is constant: an expression in it is not evaluated",
      ),
    ),
    flags: Schema.optionalKey(
      Schema.String.check(
        Schema.isPattern(/^(?!.*(.).*\1)[ism]{1,3}$/u, { message: "Flags are i, s and m, each at most once" }),
      ),
    ),
    mode: Schema.optionalKey(Schema.Literals(["search", "full"])),
    on: Schema.optionalKey(expressionSchema),
  },
  duration: {
    kind: Schema.Literal("duration"),
    maxMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(600_000)),
    phase: Schema.optionalKey(Schema.Literals(["total", "first_byte"])),
  },
  body_size: {
    kind: Schema.Literal("body_size"),
    min: Schema.optionalKey(sizeSchema),
    max: Schema.optionalKey(sizeSchema),
    equals: Schema.optionalKey(sizeSchema),
    size: Schema.optionalKey(Schema.Literals(["decoded", "received"])),
  },
  content_type: {
    kind: Schema.Literal("content_type"),
    expected: Schema.String.check(
      Schema.isMaxLength(255),
      Schema.isPattern(/^(?:json|[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+)$/u, {
        message: "Expected `json` or `type/subtype` without parameters",
      }),
    ),
  },
  /** `schema` — имя в `schemas` плана; `responses` — схемы операции по статусу и типу, без `schema` описания тела нет. */
  json_schema: {
    kind: Schema.Literal("json_schema"),
    schema: Schema.optionalKey(schemaNameSchema),
    responses: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          status: Schema.String.check(Schema.isPattern(/^(?:[1-5]\d\d|[1-5]XX|default)$/u)),
          contentType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
          schema: Schema.optionalKey(schemaNameSchema),
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    ),
  },
  /** Без `xpath` — только разбор. Сущностей и DTD движок не читает. */
  xml: {
    kind: Schema.Literal("xml"),
    wellFormed: Schema.optionalKey(Schema.Literal(true)),
    xpath: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
    namespaces: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    expected: Schema.optionalKey(
      Schema.Union([
        Schema.Finite,
        Schema.Boolean,
        Schema.String.check(
          Schema.isMaxLength(4096),
          Schema.makeFilter((value) => (isCheckExpression(value) ? (checkExpressionIssue(value) ?? true) : true)),
        ),
      ]),
    ),
  },
  /** Без `offset` байты ищутся где угодно. */
  bytes: {
    kind: Schema.Literal("bytes"),
    hex: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2}){1,4096}$/u)),
    offset: Schema.optionalKey(sizeSchema),
  },
  hash: {
    kind: Schema.Literal("hash"),
    algorithm: Schema.Literals(["sha256", "sha1", "md5"]),
    expected: staticOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{32,64}$/u))),
    /** `wire` — байты до распаковки. */
    of: Schema.optionalKey(Schema.Literals(["decoded", "wire"])),
  },
  cache: { kind: Schema.Literal("cache"), expected: Schema.Literals(["hit", "miss"]) },
} as const

/** Имя — постоянная строка: из значения ответа получились бы тысячи строк отчёта. */
const checkNameSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.makeFilter(
    (name) => !/^\$|\{\$/u.test(name) || "A check name is a constant string: an expression in it is not evaluated",
  ),
)
const severitySchema = Schema.Literals(["fail", "warn"])
/** Поля любой проверки шага: `not` меняет местами «равно» и «не равно», `warn` считает, но запрос не проваливает. */
const ANY_BRANCH = { not: Schema.optionalKey(Schema.Boolean) }
const GROUP = {
  name: Schema.optionalKey(checkNameSchema),
  severity: Schema.optionalKey(severitySchema),
  /** Ложь — проверка пропускается (`skipped`). */
  when: Schema.optionalKey(Schema.Struct({ kind: Schema.Literal("expression"), tokens: workflowConditionSchema })),
}
const OWN = { ...ANY_BRANCH, ...GROUP }

const branchSchema = Schema.Union([
  Schema.Struct({ ...STEP_KINDS.json_pointer_equals, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.text_contains, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.body_bytes_equals, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.body_sha256_equals, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.text_matches, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.duration, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.body_size, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.content_type, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.cache, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.json_schema, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.xml, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.bytes, ...ANY_BRANCH }),
  Schema.Struct({ ...STEP_KINDS.hash, ...ANY_BRANCH }),
])
/** Проверка шага (`steps[].checks`): вид с именем, `not`, `severity` и `when` либо `any` — хватит одной. */
export const stepCheckSchema = Schema.Union([
  Schema.Struct({ ...STEP_KINDS.json_pointer_equals, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.text_contains, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.body_bytes_equals, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.body_sha256_equals, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.text_matches, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.duration, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.body_size, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.content_type, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.cache, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.xml, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.bytes, ...OWN }),
  Schema.Struct({ ...STEP_KINDS.hash, ...OWN }),
  Schema.Struct({
    ...STEP_KINDS.json_schema,
    ...OWN,
    /** Доля ответов, которые проверяются; остальные — `skipped`. */
    sample: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))),
  }),
  Schema.Struct({ any: Schema.Array(branchSchema).check(Schema.isMinLength(2), Schema.isMaxLength(10)), ...GROUP }),
])
export type StepCheck = typeof stepCheckSchema.Type
export type CheckBranch = typeof branchSchema.Type
/** Проверка или ветки её `any`. */
export const branchesOf = (check: StepCheck): readonly CheckBranch[] => ("any" in check ? check.any : [check])

/** Выражения, которые проверка считает до сравнения, с местом внутри неё. */
export function checkExpressions(
  check: StepCheck,
): ReadonlyArray<Readonly<{ path: readonly PropertyKey[]; text: string }>> {
  return [
    ...(check.when?.tokens ?? []).flatMap((token) =>
      token.kind === "reference" ? [{ path: ["when"], text: token.expression }] : [],
    ),
    ...branchesOf(check).flatMap((branch, index) => {
      const at = "any" in check ? ["any", index] : []
      return [
        ...("expected" in branch && isCheckExpression(branch.expected)
          ? [{ path: [...at, "expected"], text: branch.expected }]
          : []),
        ...("on" in branch && branch.on !== undefined ? [{ path: [...at, "on"], text: branch.on }] : []),
      ]
    }),
  ]
}
/** Проверка, которой нужно тело ответа. */
export const readsBody = (check: StepCheck): boolean =>
  branchesOf(check).some((branch) => {
    switch (branch.kind) {
      case "duration":
      case "body_size":
      case "cache":
      case "hash":
        return false
      case "content_type":
        return branch.expected === "json"
      case "text_matches":
        return branch.on === undefined || branch.on.startsWith("$response.body")
      default:
        return true
    }
  }) || checkExpressions(check).some(({ text }) => /\$response\.body(?!Length|\.(?:sha256|sha1|md5)\b)/u.test(text))

/** Проверки шага: до 50, свои имена не повторяются. */
export const stepChecksSchema = Schema.Array(stepCheckSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(50),
  Schema.makeFilter((checks) => {
    const unbounded = checks
      .flatMap(branchesOf)
      .some(
        (check) =>
          check.kind === "body_size" && [check.min, check.max, check.equals].every((bound) => bound === undefined),
      )
    if (unbounded) return "A body_size check needs `min`, `max` or `equals`"
    const digits = { sha256: 64, sha1: 40, md5: 32 }
    const odd = checks
      .flatMap(branchesOf)
      .some(
        (check) =>
          check.kind === "hash" &&
          check.expected.length !== digits[check.algorithm] &&
          !isCheckExpression(check.expected),
      )
    if (odd) return "The hash has a wrong length: sha256 is 64 hex digits, sha1 40, md5 32"
    const vague = checks
      .flatMap(branchesOf)
      .some(
        (check) =>
          check.kind === "xml" &&
          ((check.wellFormed === undefined) === (check.xpath === undefined) ||
            (check.xpath === undefined && (check.expected ?? check.namespaces) !== undefined)),
      )
    if (vague) return "An xml check needs `wellFormed: true` or `xpath` with `equals`"
    const shapeless = checks
      .flatMap(branchesOf)
      .some((check) => check.kind === "json_schema" && (check.schema === undefined) === (check.responses === undefined))
    if (shapeless) return "A json_schema check needs `schema`: `openapi` or a file such as ./schemas/order.json"
    const names = checks.flatMap(({ name }) => (name === undefined ? [] : [name]))
    const repeated = names.find((name, index) => names.indexOf(name) !== index)
    return repeated === undefined || `Two checks of the step are named \`${repeated}\`: names are unique within a step`
  }),
)

const OLD_FIELDS = new Set(["kind", "pointer", "expected"])
/** Есть ли в списке проверок то, чего нет у `responseChecks`: тогда проверки идут в план у шага. */
export const usesStepChecks = (checks: unknown): boolean =>
  Array.isArray(checks) &&
  checks.some(
    (check: unknown) =>
      Predicate.isObject(check) &&
      (Object.keys(check).some((key) => !OLD_FIELDS.has(key)) ||
        !Object.hasOwn(CHECK_KINDS, String(Reflect.get(check, "kind"))) ||
        isCheckExpression(Reflect.get(check, "expected"))),
  )
