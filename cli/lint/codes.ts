/** Коды советов `check` и ключ `x-capacitylab-load.lint`, который их выключает: код → причина. */
import { Predicate, Result } from "effect"
import { REPORT_RULES } from "../../shared/analysis/notes.js"
import { nearestName } from "../../shared/analysis/suggest.js"

export const LINT_CODES = [
  "cached_url",
  "few_samples",
  "status_only",
  "no_pauses",
  "few_rows",
  "single_login",
  "literal_token",
  "foreign_host",
  "constant_body",
  "graphql_unnamed",
  "openapi_unknown_path",
  "openapi_unknown_method",
  "openapi_missing_parameter",
  "openapi_unexpected_status",
  "openapi_unknown_field",
  "openapi_deprecated",
  "no_slo",
  "telemetry_rule_unused",
] as const
export type LintCode = (typeof LINT_CODES)[number]
/** Выключить можно и замечание отчёта. */
const CODES = [...new Set([...LINT_CODES, ...REPORT_RULES])]
type OffCode = (typeof CODES)[number]
export type LintOff = Readonly<Partial<Record<OffCode, string>>>

const REASON_MAX_CHARS = 200
const isLintCode = (code: string): code is OffCode => CODES.some((known) => known === code)

type LintFailure = Readonly<{ at: string; message: string }>

/** Незнакомый код — ошибка: опечатка выключила бы не то. */
export function parseLint(raw: unknown): Result.Result<LintOff, LintFailure> {
  if (!Predicate.isObject(raw))
    return Result.fail({ at: "", message: 'lint maps a code of advice to a reason, such as {no_pauses: "a robot"}' })
  const off: Partial<Record<OffCode, string>> = {}
  for (const [code, reason] of Object.entries(raw)) {
    if (!isLintCode(code)) {
      const near = nearestName(code, CODES)
      return Result.fail({
        at: `/${code}`,
        message: `Unknown code "${code}"${near === undefined ? "" : `; did you mean ${near}?`} Codes: ${CODES.join(", ")}`,
      })
    }
    if (typeof reason !== "string" || reason.trim() === "" || reason.length > REASON_MAX_CHARS)
      return Result.fail({
        at: `/${code}`,
        message: `Say why the advice is off, in 1 to ${REASON_MAX_CHARS} characters`,
      })
    off[code] = reason
  }
  return Result.succeed(off)
}
