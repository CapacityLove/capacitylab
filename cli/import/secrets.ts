/**
 * Секреты чужих файлов: одна функция распознавания для импорта, `check` и `quick`. Значение получает имя и дальше
 * живёт только в `--secrets-out`; в LOAD/, отчёт, вывод и ошибки попадает имя.
 */
import { SECRET_LOOKING_HEADER } from "../../shared/program/business-expressions.js"
import { cleanName } from "./names.js"
import { isDate, isUuid } from "./path-template.js"
import {
  literal,
  literalText,
  mapPlanRequests,
  mapScenarios,
  mapValues,
  allScenarios,
  joined,
  providedBy,
  Template,
  type Origin,
  type Part,
  type Place,
  type Plan,
  type Value,
} from "./model.js"
import type { ImportReport, Reporter } from "./report.js"

/** Имя поля, значение которого — учётные данные. */
export const SECRET_FIELD =
  /pass(?:word|wd|phrase)|(?:^|[^a-z])pwd(?:$|[^a-z])|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|(?:^|[^a-z])(?:otp|cvv|cvc)(?:$|[^a-z])|card[-_]?(?:number|no)?$/iu
/** Поля, чьё имя похоже, но значение секретом не бывает. */
const NOT_SECRET_FIELD =
  /^(?:token_?type|grant_?type|tokenizer|card_?type|cookie_?consent|max_?tokens)$|_?(?:expires|expiry|ttl)(?:_?(?:in|at))?$/iu
/** Сеанс и защита от подделки запроса: в заголовке и куке это всегда учётные данные. */
const SESSION_FIELD = /(?:^|[^a-z])sid$|sess(?:ion)?[-_]?(?:id)?$|csrf|xsrf/iu
/** Вид значения: ключи известных сервисов, JWT, PEM. */
const SECRET_SHAPE =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|-----BEGIN [A-Z ]+-----|\bAKIA[0-9A-Z]{16}\b|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bsk_(?:live|test)_[A-Za-z0-9]{10,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abp]-[A-Za-z0-9-]{10,}|\bAIza[A-Za-z0-9_-]{30,}/u
const AUTH_SCHEME = /^(Bearer|Basic|Token|ApiKey)\s+(\S[\s\S]*)$/iu

const RANDOM_MIN_CHARS = 20
const RANDOM_MIN_ENTROPY = 3.5
/** Значения короче этого ищутся только там, где нашлись: «test» стоит где угодно. */
const EXACT_MIN_CHARS = 6
/** От стольких символов значение ищется и внутри строк. */
const INSIDE_MIN_CHARS = 8
/** Слово («password») или число встречается в чужом тексте само по себе. */
const isPlain = (value: string) => /^(?:[a-z]+|[A-Z][a-z]*|\d+)$/u.test(value)

function entropy(text: string): number {
  const counts = new Map<string, number>()
  for (const letter of text) counts.set(letter, (counts.get(letter) ?? 0) + 1)
  return [...counts.values()].reduce((sum, count) => sum - (count / text.length) * Math.log2(count / text.length), 0)
}

/** Случайная строка, а не слово, адрес или slug: в сплошном куске перемешаны буквы и цифры. */
function looksRandom(text: string): boolean {
  if (text.length < RANDOM_MIN_CHARS || !/^[A-Za-z0-9+/=_.-]+$/u.test(text) || isUuid(text) || isDate(text))
    return false
  const solid = text
    .split(/[-_./]/u)
    .some((run) => run.length >= 12 && /[A-Za-z]/u.test(run) && (run.match(/\d/gu)?.length ?? 0) >= 2)
  return solid && entropy(text) > RANDOM_MIN_ENTROPY
}

export type SecretKind = "field" | "shape" | "random"
/** Секрет ли значение поля: по имени, по виду или по случайности; `at` — путь, там hex-хеши обычны. */
export function secretKind(name: string, text: string, at: Place["in"]): SecretKind | undefined {
  if (text === "" || text.length > 65_536) return undefined
  // LOAD/ не примет литерал в заголовке и куке с таким именем, какой бы он ни был.
  if ((at === "header" || at === "cookie") && (SECRET_LOOKING_HEADER.test(name) || SESSION_FIELD.test(name)))
    return "field"
  if (
    at !== "path" &&
    at !== "text" &&
    SECRET_FIELD.test(name) &&
    !NOT_SECRET_FIELD.test(name) &&
    !/^(?:true|false|null)$/iu.test(text)
  )
    return "field"
  if (SECRET_SHAPE.test(text) || (at === "header" && AUTH_SCHEME.test(text))) return "shape"
  if (at === "path" && /^[0-9a-f]+$/iu.test(text)) return undefined
  return looksRandom(text) ? "random" : undefined
}

/** Чем заменяется в отчёте значение без имени. */
const HIDDEN = "SECRET"

type Known = { name: string; kind: string; origins: Origin[] }

/** Найденные секреты: одно значение — одно имя во всех местах. */
export class Secrets {
  private readonly byValue = new Map<string, Known>()
  private readonly names = new Set<string>()
  private readonly hidden = new Set<string>()
  /** Имена без значения: переменная среды, пустой секрет Postman. */
  private readonly declared = new Map<string, Known>()

  private known(name: string): Known | undefined {
    return this.declared.get(name) ?? [...this.byValue.values()].find((entry) => entry.name === name)
  }

  private freeName(wanted: string): string {
    const base = envName(wanted)
    for (let index = 1; ; index++) {
      const name = index === 1 ? base : `${base}_${index}`
      if (!this.names.has(name)) return name
    }
  }

  /** Имя секрета с этим значением; `wanted` — откуда взять новое. */
  claim(value: string, wanted: string, kind: string, origin: Origin): string {
    const known = this.byValue.get(value)
    if (known !== undefined) {
      if (known.origins.length < 20) known.origins.push(origin)
      return known.name
    }
    const name = this.freeName(wanted)
    this.names.add(name)
    this.byValue.set(value, { name, kind, origins: [origin] })
    return name
  }

  /** Значение, у которого нет имени (столбец разных паролей): вычищается, но секретом не становится. */
  hide(value: string): void {
    if (value !== "" && !this.byValue.has(value)) this.hidden.add(value)
  }

  /** Секрет, значения которого в файле нет: имя из исходника как есть. */
  declare(wanted: string, origin: Origin): string {
    const name = envName(wanted)
    const known = this.known(name)
    if (known === undefined) {
      this.names.add(name)
      this.declared.set(name, { name, kind: "declared", origins: [origin] })
    }
    return name
  }

  /** Значения для `--secrets-out`; у объявленных без значения — пусто. */
  get values(): ReadonlyMap<string, string> {
    return new Map([
      ...[...this.byValue].map(([value, { name }]) => [name, value] as const),
      ...[...this.declared.keys()].map((name) => [name, ""] as const),
    ])
  }

  get rows(): ImportReport["secrets"] {
    return [...this.byValue.values(), ...this.declared.values()].map(({ name, kind, origins }) => ({
      name,
      kind,
      origin: origins,
    }))
  }

  /** Текст без значений: каждое заменено именем, в том числе закодированное для адреса. */
  scrub(text: string): string {
    let out = text
    for (const [value, { name }] of this.ordered())
      for (const form of new Set([value, encodeURIComponent(value.toWellFormed()), JSON.stringify(value).slice(1, -1)]))
        out = out.replaceAll(form, `<${name}>`)
    return out
  }

  /** Имя первого секрета, значение которого осталось в тексте: последняя сверка перед записью. */
  leftIn(text: string): string | undefined {
    return this.ordered().find(
      ([value]) => text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1)),
    )?.[1].name
  }

  /** Самые длинные значения первыми: короткое бывает частью длинного. */
  private ordered(): readonly (readonly [string, { name: string }])[] {
    return [...this.byValue, ...[...this.hidden].map((value) => [value, { name: HIDDEN }] as const)]
      .filter(([value]) => value.length >= INSIDE_MIN_CHARS && !isPlain(value))
      .sort(([a], [b]) => b.length - a.length)
  }

  /** Литерал, в котором найденные значения стали именами. */
  split(text: string): Value {
    const exact = this.byValue.get(text)
    if (exact !== undefined && text.length >= EXACT_MIN_CHARS && !isPlain(text))
      return [{ _tag: "Secret", name: exact.name }]
    for (const [value, { name }] of this.ordered()) {
      const at = text.indexOf(value)
      if (at === -1 || name === HIDDEN) continue
      return joined([
        ...this.split(text.slice(0, at)),
        { _tag: "Secret", name },
        ...this.split(text.slice(at + value.length)),
      ])
    }
    return literal(text)
  }
}

/** Имя секрета в форме LOAD/: `[A-Z][A-Z0-9_]*`, до 50 символов, не из `CAPACITYLAB_`. */
export function envName(text: string): string {
  const name = cleanName(text.replace(/([a-z0-9])([A-Z])/gu, "$1_$2"), "secret", 46)
    .toUpperCase()
    .replaceAll("-", "_")
  return /^[A-Z]/u.test(name) && !name.startsWith("CAPACITYLAB_") ? name : `S_${name}`
}

/** Имя источника для имени секрета: `https://api.shop.example.com` → `shop`, адрес из цифр — ничего. */
function serviceOf(server: string): string {
  const labels = server
    .replace(/^[a-z]+:\/\//iu, "")
    .replace(/:\d+$/u, "")
    .split(".")
  if (labels.every((label) => /^\d*$/u.test(label)) || labels[0] === "localhost") return ""
  const own = labels.filter((label) => !/^(?:www|api|app|auth|staging|stage|dev|test)$/iu.test(label))
  return own.length > 1 ? own[0]! : ""
}

/** Переменные исходника: опасное имя, вид значения или секретное место, куда её подставляют. */
function secretVariables(plan: Plan, secrets: Secrets): Plan {
  const sent = new Set<string>()
  // Имена, которые достают запросы: их значения — выходы шагов, а не секреты файла.
  const taken = new Set<string>()
  const notice = (value: Value, place: Place) => {
    const [first, second] = value
    const only = value.length === 1 ? first : value.length === 2 && first?._tag === "Literal" ? second : undefined
    if (only?._tag === "Variable" && secretKind(place.name, "x", place.in) === "field") sent.add(only.name)
    return value
  }
  mapPlanRequests(plan, (request) => {
    for (const { name } of request.extracts) taken.add(name)
    return mapValues(request, notice)
  })
  for (const scenario of allScenarios(plan)) for (const name of providedBy(scenario.nodes)) taken.add(name)
  // Секрет, собранный из других переменных (`Basic {{pair}}`), прячет и их.
  for (const name of sent)
    for (const part of plan.variables[name]?.value ?? []) if (part._tag === "Variable") sent.add(part.name)
  const unnamed = [...sent].filter((name) => !taken.has(name) && plan.variables[name] === undefined)
  const origin = plan.scenarios[0]?.origin ?? { file: "", pointer: "" }
  return {
    ...plan,
    variables: Object.fromEntries([
      // Значения в файле нет, но место секретное: `X-Api-Key: $KEY`.
      ...unnamed.map(
        (name) => [name, { value: [{ _tag: "Secret", name: secrets.declare(name, origin) }], origin }] as const,
      ),
      ...Object.entries(plan.variables).map(([name, variable]) => {
        const text = variable.value === undefined ? undefined : literalText(variable.value)
        if (text === undefined || text === "") return [name, variable] as const
        const kind = sent.has(name) ? "field" : secretKind(name, text, "json")
        if (kind === undefined) return [name, variable] as const
        const scheme = AUTH_SCHEME.exec(text)
        const value: Value =
          scheme === null
            ? [{ _tag: "Secret", name: secrets.claim(text, name, kind, variable.origin) }]
            : [
                { _tag: "Literal", text: `${scheme[1]} ` },
                { _tag: "Secret", name: secrets.claim(scheme[2]!, name, kind, variable.origin) },
              ]
        return [name, { ...variable, value }] as const
      }),
    ]),
  }
}

/** Столбцы с учётными данными: одно значение на всю таблицу — секрет, разные в таблице стоять не могут. */
function secretColumns(plan: Plan, secrets: Secrets): Plan {
  const parts = new Map<string, Part>()
  const variables = { ...plan.variables }
  const origin = plan.scenarios[0]?.origin ?? { file: "", pointer: "" }
  const tables = Object.fromEntries(
    Object.entries(plan.tables).flatMap(([name, table]) => {
      const hidden = new Set(
        table.columns.flatMap((column, index) => {
          const sample = table.rows.find((row) => row[index] !== "")?.[index] ?? ""
          const kind = secretKind(column, sample, "json")
          return kind === "field" || kind === "shape" ? [index] : []
        }),
      )
      if (hidden.size === 0) return [[name, table] as const]
      for (const index of hidden) {
        const column = table.columns[index]!
        const values = new Set(table.rows.map((row) => row[index] ?? ""))
        const [only = ""] = values
        const key = `${name}.${column}`
        if (values.size === 1 && only !== "")
          parts.set(key, { _tag: "Secret", name: secrets.claim(only, column, "field", origin) })
        else {
          // Значения запоминаются, чтобы вычистить их из остального текста.
          for (const value of [...values].slice(0, 1000)) secrets.hide(value)
          variables[key] = { broken: "secret_table", origin }
          parts.set(key, { _tag: "Variable", name: key })
        }
      }
      const stays = <A>(row: readonly A[]) => row.filter((_, index) => !hidden.has(index))
      const columns = stays(table.columns)
      return columns.length === 0 ? [] : [[name, { ...table, columns, rows: table.rows.map(stays) }] as const]
    }),
  )
  if (parts.size === 0) return plan
  const swap = (value: Value): Value =>
    value.map((part) => (part._tag === "Column" ? (parts.get(`${part.table}.${part.column}`) ?? part) : part))
  return mapPlanRequests(
    {
      ...plan,
      tables,
      variables: Object.fromEntries(
        Object.entries(variables).map(([name, variable]) => [
          name,
          variable.value === undefined ? variable : { ...variable, value: swap(variable.value) },
        ]),
      ),
    },
    (request) => mapValues(request, swap),
  )
}

/** Находит секреты всего плана и ставит на их место имена. */
/** `asked` — значения, о которых уже спросила корреляция. */
export function secretsPass(
  source: Plan,
  secrets: Secrets,
  report: Reporter,
  asked: ReadonlySet<string> = new Set(),
): Plan {
  const plan = secretColumns(secretVariables(source, secrets), secrets)
  const doubted = new Set<string>()
  const linked = new Set<string>()
  const name = (server: string, place: Place) => {
    const service = serviceOf(server)
    const field = place.name === "" ? "secret" : place.name
    return service === "" ? field : `${service}_${field}`
  }
  /** Ответы записи по сценариям: значение из ответа — не секрет, а связь между шагами. */
  const answers = new Map<object, string[]>()
  const found = mapPlanRequests(plan, (request, scenario) => {
    const before = answers.get(scenario) ?? []
    const claim = (text: string, place: Place, kind: string, wanted = name(request.server, place)): Part => {
      const secret = secrets.claim(text, wanted, kind, request.origin)
      if (
        text.length >= INSIDE_MIN_CHARS &&
        !linked.has(secret) &&
        !asked.has(text) &&
        before.some((body) => body.includes(text))
      ) {
        linked.add(secret)
        report.add({
          code: "value_from_response",
          level: "changed",
          origin: request.origin,
          element: `${place.in} ${place.name === "" ? "value" : place.name}`,
          reason: "an earlier answer of the recording holds this value, so it is different in every session",
          action: `it became the secret ${secret}: take it as an output of that step instead (load-format 3.6)`,
          needs: "authoring.correlation",
          ask: true,
        })
      }
      return { _tag: "Secret", name: secret }
    }
    const doubt = (secret: Part, place: Place) => {
      const key = (secret as { name: string }).name
      if (doubted.has(key)) return
      doubted.add(key)
      report.add({
        code: "looks_like_secret",
        level: "changed",
        origin: request.origin,
        element: `${place.in} ${place.name === "" ? "value" : place.name}`,
        reason: "a random-looking value: it is kept out of the folder in case it is a credential",
        action: `it became the secret ${key}; if it is ordinary data, write it back into the step`,
        ask: true,
      })
    }
    const whole = (text: string, place: Place): Value => {
      // В пути секрет — один сегмент, а не весь путь.
      if (place.in === "path")
        return joined(
          text.split(/(\/)/u).flatMap((segment): Value => {
            const own = segment === "/" ? undefined : secretKind("", segment, "path")
            if (own === undefined) return literal(segment)
            const secret = claim(segment, { ...place, name: "path" }, own)
            if (own === "random") doubt(secret, place)
            return [secret]
          }),
        )
      const kind = secretKind(place.name, text, place.in)
      if (kind === undefined) return literal(text)
      if (place.in === "header") {
        const scheme = AUTH_SCHEME.exec(text)
        if (scheme !== null) {
          const wanted = /^basic$/iu.test(scheme[1]!)
            ? "basic_credentials"
            : name(request.server, { ...place, name: "token" })
          return [{ _tag: "Literal", text: `${scheme[1]} ` }, claim(scheme[2]!, place, "shape", wanted)]
        }
      }
      if (kind === "shape" && (place.in === "text" || text.length > 200) && !SECRET_FIELD.test(place.name)) {
        const match = SECRET_SHAPE.exec(text)!
        return joined([
          ...literal(text.slice(0, match.index)),
          claim(match[0], { ...place, name: place.name || "token" }, kind),
          ...whole(text.slice(match.index + match[0].length), place),
        ])
      }
      const secret = claim(text, place, kind)
      if (kind === "random") doubt(secret, place)
      return [secret]
    }
    const changed = mapValues(
      request,
      (value, place) => {
        const text = literalText(value)
        if (text !== undefined) return whole(text, place)
        // Значение со вставками: буквальные куски проверяются только по виду (`Bearer {{token}}` — не секрет).
        return joined(
          value.flatMap(
            (part): Value =>
              part._tag === "Literal" && SECRET_SHAPE.test(part.text)
                ? whole(part.text, { ...place, in: "text" })
                : [part],
          ),
        )
      },
      (scalar, place) =>
        typeof scalar === "number" &&
        scalar > 999 &&
        SECRET_FIELD.test(place.name) &&
        !NOT_SECRET_FIELD.test(place.name)
          ? new Template([claim(String(scalar), place, "field")])
          : scalar,
    )
    const { recorded } = request
    if (recorded !== undefined)
      answers.set(scenario, [...before, recorded.body ?? "", ...recorded.headers.map((header) => header.value)])
    return changed
  })
  // Второй проход: то же значение в месте, которое секретом не выглядело, в именах и в проверках.
  const split = (value: Value) =>
    joined(value.flatMap((part): Value => (part._tag === "Literal" ? secrets.split(part.text) : [part])))
  const scrubbed = mapPlanRequests(found, (request) => ({
    ...mapValues(request, split),
    name: secrets.scrub(request.name),
    ...(request.stepId === undefined ? {} : { stepId: secrets.scrub(request.stepId) }),
    checks: request.checks.filter(({ check, origin, element }) => {
      const name = secrets.leftIn(JSON.stringify(check))
      if (name === undefined) return true
      report.add({
        code: "secret_in_check",
        level: "lost",
        origin,
        element,
        reason: `the check compares the answer with the secret ${name}`,
        action: "check another field of the answer",
      })
      return false
    }),
  }))
  return {
    ...mapScenarios(scrubbed, (scenario) => ({ ...scenario, name: secrets.scrub(scenario.name) })),
    title: secrets.scrub(scrubbed.title),
    variables: Object.fromEntries(
      Object.entries(scrubbed.variables).map(([name, variable]) => [
        name,
        variable.value === undefined ? variable : { ...variable, value: split(variable.value) },
      ]),
    ),
  }
}
