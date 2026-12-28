/** Советы по качеству сценария: по файлу на правило. Совет не ошибка, код выхода меняет только `check --strict`. */
import type { ParsedLoadFolder } from "../folder.js"
import { cachedUrl } from "./cached-url.js"
import { LINT_CODES, type LintCode } from "./codes.js"
import { constantBody } from "./constant-body.js"
import { graphqlUnnamed } from "./graphql-unnamed.js"
import { fewRows } from "./few-rows.js"
import { fewSamples } from "./few-samples.js"
import { foreignHost } from "./foreign-host.js"
import { literalToken } from "./literal-token.js"
import { noSlo } from "./no-slo.js"
import { noPauses } from "./no-pauses.js"
import {
  openapiDeprecated,
  openapiMissingParameter,
  openapiUnexpectedStatus,
  openapiUnknownField,
  openapiUnknownMethod,
  openapiUnknownPath,
} from "./openapi.js"
import type { Rule } from "./rule.js"
import { singleLogin } from "./single-login.js"
import { statusOnly } from "./status-only.js"
import { telemetryRuleUnused } from "./telemetry-rule-unused.js"

/** Мест одного правила в выводе для человека; в JSON — все. */
const PLACES_SHOWN = 3

const RULES: Readonly<Record<LintCode, Rule>> = {
  cached_url: cachedUrl,
  few_samples: fewSamples,
  status_only: statusOnly,
  no_pauses: noPauses,
  few_rows: fewRows,
  single_login: singleLogin,
  literal_token: literalToken,
  foreign_host: foreignHost,
  constant_body: constantBody,
  graphql_unnamed: graphqlUnnamed,
  openapi_unknown_path: openapiUnknownPath,
  openapi_unknown_method: openapiUnknownMethod,
  openapi_missing_parameter: openapiMissingParameter,
  openapi_unexpected_status: openapiUnexpectedStatus,
  openapi_unknown_field: openapiUnknownField,
  openapi_deprecated: openapiDeprecated,
  no_slo: noSlo,
  telemetry_rule_unused: telemetryRuleUnused,
}

export type Advice = Readonly<{ code: LintCode; place: string; message: string }>

export const adviceOf = (folder: ParsedLoadFolder): readonly Advice[] =>
  LINT_CODES.filter((code) => folder.lint?.[code] === undefined).flatMap((code) =>
    RULES[code](folder).map((found) => ({ code, ...found })),
  )

export const adviceLines = (advice: readonly Advice[]): readonly string[] =>
  [...Map.groupBy(advice, ({ code }) => code)].flatMap(([code, places]) => [
    ...places.slice(0, PLACES_SHOWN).map(({ place, message }) => `advice [${code}] ${place}: ${message}`),
    ...(places.length > PLACES_SHOWN ? [`advice [${code}] and ${places.length - PLACES_SHOWN} more`] : []),
  ])
