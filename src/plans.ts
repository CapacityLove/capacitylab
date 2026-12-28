// Предпросмотр плана (scenario-funnel, «Предпросмотр»): модель вида для страниц и, если можно, полный
// запрос для постановки из расписания. Оба — в R2 под ключом: `plans/<key_id>/<digest>{.json,.request.json}`.
import { targetUrls } from "../shared/target-urls"
import { Predicate } from "effect"
import type { LoadPlan } from "../shared/load-plan"
import type { RunRequest } from "../shared/requests"
import { scenarioPlanOf, type ScenarioPlan } from "../shared/views/scenario"
import { operationsOf, scheduleOf, type RunOperation, type RunSchedule } from "./runs"

/** Сколько хранится предпросмотр: правило жизненного цикла R2 на префикс `plans/` (деплой). */
export const PLAN_TTL_DAYS = 30
const DAY_MS = 86_400_000

/** Digest плана, как его пишет компилятор (`sha256:<hex>`): допустим в ключе R2 и в адресе страницы. */
export const PLAN_DIGEST = /^[A-Za-z0-9_:-]{1,128}$/

export const planModelKey = (keyId: string, digest: string) => `plans/${keyId}/${digest}.json`
export const planRequestKey = (keyId: string, digest: string) => `plans/${keyId}/${digest}.request.json`

/** Модель вида: граф без тел, заголовков и выражений, расписание, цена. Её читают страницы. */
export type PlanModel = {
  readonly digest: string
  readonly title?: string
  readonly targets: ReadonlyArray<string>
  readonly operations: ReadonlyArray<RunOperation>
  readonly schedule: RunSchedule
  /** Скелет плана для графа (`scenarioPlanOf`): без параметров, тел, заголовков и выражений. */
  readonly graph: ScenarioPlan
  readonly price: number
  readonly created_at: number
  /** Хранится ли полный запрос: без него расписание просит агента прислать план. */
  readonly request_kept: boolean
}

export function planModelOf(plan: LoadPlan, price: number, now: number, requestKept: boolean): PlanModel {
  return {
    digest: plan.loadPlanDigest,
    ...(plan.title === undefined ? {} : { title: plan.title }),
    targets: [...new Set(targetUrls(plan))],
    // Модель плана — без путей и методов: ручки нужны только ходу прогона (спека прогона).
    operations: operationsOf(plan).map(({ method: _method, path: _path, ...op }) => op),
    schedule: scheduleOf(plan),
    graph: scenarioPlanOf(plan),
    price,
    created_at: now,
    request_kept: requestKept,
  }
}

export const planExpiresAt = (now: number): number => now + PLAN_TTL_DAYS * DAY_MS

/** Имя поля, значение которого считается учётными данными. */
const CREDENTIAL_NAME = /key|token|secret|password|passwd|session/i
/** Заголовки, любое значение которых — учётные данные. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"])
/** Ссылка на секрет в выражении плана. */
const SECRET_REFERENCE = /\$secrets\b|\$inputs\.[A-Za-z0-9_-]*secret|\{\$?secret/i

/** Буквальное значение: непустая строка, а не выражение плана (`$…`, `{$…}`). */
const literal = (value: unknown): boolean =>
  typeof value === "string" && value.trim() !== "" && !/^\s*\$/.test(value) && !/^\s*\{\$/.test(value)

/** Есть ли в значении на любой глубине поле с именем учётных данных и буквальным значением. */
function hasCredentialField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCredentialField)
  if (!Predicate.isObject(value)) return false
  // Пара «имя — значение» (параметры, поля формы): имя учётных данных и буквальное значение.
  if (
    typeof value.name === "string" &&
    "value" in value &&
    (CREDENTIAL_NAME.test(value.name) || CREDENTIAL_HEADERS.has(value.name.toLowerCase())) &&
    literal(value.value)
  )
    return true
  return Object.entries(value).some(
    ([name, inner]) =>
      ((CREDENTIAL_NAME.test(name) || CREDENTIAL_HEADERS.has(name.toLowerCase())) && literal(inner)) ||
      hasCredentialField(inner),
  )
}

/**
 * Можно ли хранить полный запрос плана: нет ссылок на секреты и нет буквальных учётных данных в
 * заголовках, параметрах и полях тела JSON или формы; тело другого вида не разобрать — нельзя.
 */
export function requestStorable(wire: RunRequest): boolean {
  const plan = wire.spec
  if (plan.requiredSecretEnv.length > 0) return false
  if (plan.inputSecretEnvironment !== undefined && Object.keys(plan.inputSecretEnvironment).length > 0) return false
  if (
    Predicate.isObject(plan.secrets)
      ? Object.keys(plan.secrets).length > 0
      : Array.isArray(plan.secrets)
        ? plan.secrets.length > 0
        : plan.secrets != null
  )
    return false
  if (SECRET_REFERENCE.test(JSON.stringify(wire))) return false
  for (const operation of plan.operations) {
    for (const [name, value] of Object.entries(operation.headers ?? {})) {
      if (CREDENTIAL_HEADERS.has(name.toLowerCase()) || (CREDENTIAL_NAME.test(name) && literal(value))) return false
    }
    const body = operation["body"]
    if (body !== undefined) {
      if (!Predicate.isObject(body) || (body.kind !== "json" && body.kind !== "urlencoded")) return false
      if (hasCredentialField(body.value)) return false
    }
  }
  // Параметры, подстановки и прочие поля программ: любое поле учётных данных с буквальным значением.
  return (
    !hasCredentialField(plan.workflows) &&
    !hasCredentialField(plan.setup) &&
    !hasCredentialField(plan.teardown) &&
    !hasCredentialField(plan.setups) &&
    !hasCredentialField(plan.teardowns) &&
    !hasCredentialField(plan.data)
  )
}
