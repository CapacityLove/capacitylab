/**
 * Корреляция готовой папки по двум одиночным проходам (6.14): значение запроса, которое прежний ответ каждый раз
 * отдаёт новым. Журнал уже замаскирован движком, поэтому скрытое значение узнаётся по имени поля, а не по тексту.
 */
import { Option, Schema } from "effect"
import { isMap, parseDocument, type Document } from "yaml"
import { innerSteps } from "../arazzo/disabled.js"
import { eachValue, formsOf, type Answer, type AnswerValue } from "./answer-values.js"
import { capabilityTable } from "./capabilities.js"
import { FAMILIAR, mayLink, randomPath, SURE_CHARS } from "./correlate.js"
import { fieldsOf, get, isFields, listOf, textOf } from "./limits.js"
import { outputExpression, SECRET_IN_ADDRESS } from "./lower.js"
import type { SourceExtract } from "./model.js"
import { cleanName } from "./names.js"
import type { Correlation } from "./report.js"

/** Ответы одного прохода: `workflow/шаг` → последний ответ шага. */
export type Answers = ReadonlyMap<string, Answer>
const Text = Schema.String
const entry = Schema.Union([
  Schema.Struct({ type: Schema.Literal("iteration_start"), iter: Schema.Finite, workflow: Text }),
  Schema.Struct({
    type: Schema.Literal("request"),
    iter: Schema.Finite,
    step: Text,
    received: Schema.Struct({
      headers: Schema.optionalKey(Schema.Array(Schema.Tuple([Text, Text]))),
      body: Schema.optionalKey(Schema.Struct({ text: Schema.optionalKey(Text) })),
    }),
  }),
])
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(entry))

export function answersOf(journal: string): Answers {
  const workflows = new Map<number, string>()
  const answers = new Map<string, Answer>()
  for (const line of journal.split("\n")) {
    const found = Option.getOrUndefined(decode(line))
    if (found === undefined) continue
    if (found.type === "iteration_start") {
      workflows.set(found.iter, found.workflow)
      continue
    }
    const headers = (found.received.headers ?? []).map(([name, value]) => ({ name, value }))
    const body = found.received.body?.text
    answers.set(`${workflows.get(found.iter)}/${found.step}`, {
      mimeType: headers.find(({ name }) => /^content-type$/iu.test(name))?.value ?? "",
      headers,
      ...(body === undefined ? {} : { body }),
    })
  }
  return answers
}

type YamlPath = readonly (string | number)[]
type Spot = Readonly<{
  step: string
  /** Имя поля и место для человека. */
  name: string
  label: string
  path: YamlPath
  /** Текст до ссылки: `Bearer `. */
  prefix: string
  /** Буквальный текст; у секрета его нет. */
  text?: string
}>
export type Suggestion = Correlation &
  Readonly<{
    /** Куда писать выход и ссылки, если связь применяется. */
    edit?: Readonly<{
      source: YamlPath
      expression: unknown
      to: readonly Readonly<{ path: YamlPath; value: string }>[]
    }>
  }>

const SECRET_INPUT = /^((?:Bearer|Token|JWT|ApiKey)\s+)?(?:\{\$inputs\.([\w-]+)\}|\$inputs\.([\w-]+))$/iu
const HIDDEN = /\[redacted:\d+\]/u
const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/^x-/u, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
const TOKEN = /^(?:access|id|auth|bearer|session)?(?:token|jwt)$/u
/** Одно ли это значение под двумя именами. */
function sameName(place: string, answer: string): boolean {
  const [left, right] = [plain(place), plain(answer)]
  if (/csrf|xsrf/u.test(left)) return /csrf|xsrf/u.test(right)
  return left === "authorization" ? TOKEN.test(right) : left === right && left !== ""
}

type Step = Readonly<{ id: string; path: YamlPath; value: unknown }>
/** Шаги workflow вместе с шагами блоков и их места в документе. */
function stepsOf(value: unknown, path: YamlPath): readonly Step[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => stepsOf(item, [...path, index]))
  if (!isFields(value)) return []
  const id = textOf(value["stepId"])
  const own = id === undefined || value["operationPath"] === undefined ? [] : [{ id, path, value }]
  if (id !== undefined && innerSteps(value).length === 0) return own
  return [...own, ...Object.entries(value).flatMap(([key, item]) => stepsOf(item, [...path, key]))]
}

function spotsOf({ id, path, value }: Step, isSecret: (input: string) => boolean): readonly Spot[] {
  const spots: Spot[] = []
  const add = (name: string, label: string, at: YamlPath, content: unknown) => {
    if (typeof content !== "string" && typeof content !== "number") return
    const text = String(content)
    const secret = SECRET_INPUT.exec(text)
    const common = { step: id, name, label, path: [...path, ...at] }
    if (secret !== null) {
      if (isSecret((secret[2] ?? secret[3])!)) spots.push({ ...common, prefix: secret[1] ?? "" })
    } else if (!/\$[a-z]/iu.test(text)) spots.push({ ...common, prefix: "", text })
  }
  listOf(get(value, "parameters")).forEach((item, index) => {
    const [name, where] = [textOf(get(item, "name")), textOf(get(item, "in"))]
    if (name !== undefined && where !== undefined && where !== "querystring")
      add(name, `${where} ${name}`, ["parameters", index, "value"], get(item, "value"))
  })
  const payload = get(value, "requestBody", "payload")
  const isForm = !/json/iu.test(textOf(get(value, "requestBody", "contentType")) ?? "")
  if (isForm)
    listOf(payload).forEach((item, index) => {
      const name = textOf(get(item, "name"))
      if (name !== undefined) add(name, `form ${name}`, ["requestBody", "payload", index, "value"], get(item, "value"))
    })
  const walk = (node: unknown, at: readonly (string | number)[], name: string): void => {
    if (Array.isArray(node)) return node.forEach((item, index) => walk(item, [...at, index], name))
    if (isFields(node)) return Object.entries(node).forEach(([key, item]) => walk(item, [...at, key], key))
    add(name, `json /${at.join("/")}`, ["requestBody", "payload", ...at], node)
  }
  if (!isForm) walk(payload, [], "")
  return spots
}

const pathOf = ({ item }: AnswerValue) => (item === undefined ? undefined : randomPath(item))
/** Элементы одного списка — один способ достать: случайный из них. */
function selectorOf(value: AnswerValue): string {
  const path = pathOf(value)
  return path === undefined ? value.selector : `${path}, a random one`
}

type Candidate = Readonly<{
  step: Step
  value: AnswerValue
  transform: AnswerValue["transform"]
  isFresh: boolean | undefined
}>

/** Связи папки: уверенные — с готовой правкой, остальные — вопросом. */
export function relink(document: unknown, [first, second]: readonly [Answers, Answers]): readonly Suggestion[] {
  const links = new Map<string, Suggestion>()
  listOf(get(document, "workflows")).forEach((workflow, at) => {
    const id = textOf(get(workflow, "workflowId")) ?? ""
    const inputs = fieldsOf(get(document, "x-capacitylab-load", "inputs", id))
    const steps = stepsOf(get(workflow, "steps"), ["workflows", at, "steps"])
    const taken = new Map(steps.map((step) => [step.id, new Set(Object.keys(fieldsOf(get(step.value, "outputs"))))]))
    const known: Candidate[] = []
    for (const step of steps) {
      for (const spot of spotsOf(step, (input) => get(inputs[input], "kind") === "secret")) {
        const fits = known.filter(
          ({ value, transform, isFresh }) =>
            isFresh !== false &&
            (sameName(spot.name, value.name) ||
              (spot.text !== undefined &&
                mayLink(spot.text) &&
                formsOf(value).some((form) => form.text === spot.text && form.transform.join() === transform.join()))),
        )
        // То же имя точнее родственного: заголовку X-XSRF-TOKEN нужна кука XSRF-TOKEN, а не поле csrf.
        const exact = fits.filter(({ value }) => plain(value.name) === plain(spot.name))
        const close = exact.length > 0 ? exact : fits
        const nearest = close.at(-1)?.step
        const found = close.filter((candidate) => candidate.step === nearest)
        const ways = new Set(found.map(({ value }) => selectorOf(value))).size
        const named = found.filter(({ value }) => FAMILIAR.test(value.name))
        const ranked = named.length > 0 ? named : found
        const best = ranked[0]
        if (best === undefined || nearest === undefined) continue
        const { value } = best
        // Скрипт страницы шлёт куку раскодированной, а журнал её значение скрыл.
        const transform = value.selector.startsWith("cookie ") ? ["url_decode"] : best.transform
        const isFamiliar = FAMILIAR.test(value.name) || FAMILIAR.test(spot.name)
        const isLong = HIDDEN.test(value.text) || value.text.length >= SURE_CHARS
        // Записан другой текст, а имя обычное (`id`): это может быть постоянное значение, решает человек.
        const isOther =
          !isFamiliar && spot.text !== undefined && !formsOf(value).some((form) => form.text === spot.text)
        const isSure = best.isFresh === true && !isOther && (isFamiliar || (isLong && ways === 1))
        const key = `${id} ${nearest.id} ${selectorOf(value)}`
        const known_ = links.get(key)
        const name = known_?.name ?? freeName(cleanName(value.name, "value", 60), taken.get(nearest.id)!)
        const path = pathOf(value)
        const extract: Omit<SourceExtract, "name" | "origin" | "element"> = {
          from: path === undefined ? value.from : { kind: "other", capability: "extract_jsonpath", detail: { path } },
          ...(path === undefined ? {} : { match: "random" as const }),
          ...(transform.length === 0 ? {} : { transform }),
        }
        const reference = `$steps.${nearest.id}.outputs.${name}`
        const target = { path: spot.path, value: spot.prefix === "" ? reference : `${spot.prefix}{${reference}}` }
        links.set(key, {
          name,
          from: { step: nearest.id, selector: selectorOf(value) },
          to: [...(known_?.to ?? []), { step: step.id, place: spot.label }],
          confidence: isSure && known_?.confidence !== "ask" ? "sure" : "ask",
          why:
            best.isFresh === undefined
              ? "the second pass did not reach this answer"
              : isSure
                ? "the answer has a new value on every pass"
                : ways > 1
                  ? "several values of the answer fit"
                  : "a short value or an ordinary name may be equal by chance",
          edit: {
            source: nearest.path,
            expression: outputExpression(extract, capabilityTable).expression,
            to: [...(known_?.edit?.to ?? []), target],
          },
        })
      }
      const [answer, again] = [first.get(`${id}/${step.id}`), second.get(`${id}/${step.id}`)]
      if (answer === undefined) continue
      const later = new Map<string, string>()
      if (again !== undefined)
        eachValue(
          again,
          () => true,
          ({ selector, text }) => later.set(selector, text),
        )
      eachValue(
        answer,
        () => true,
        (value) => {
          const other = later.get(value.selector)
          const isFresh = HIDDEN.test(value.text) || (other === undefined ? undefined : other !== value.text)
          for (const { transform } of formsOf(value)) known.push({ step, value, transform, isFresh })
        },
      )
    }
  })
  return [...links.values()]
}

function freeName(wanted: string, taken: Set<string>): string {
  for (let index = 1; ; index++) {
    const name = index === 1 ? wanted : `${wanted}_${index}`
    if (taken.has(name)) continue
    taken.add(name)
    return name
  }
}

/** Шаг, который импорт выключил из-за секрета в адресе, включается, когда секрета там не осталось. */
function enable(document: Document, step: YamlPath): void {
  const reason = [...step, "x-capacitylab-load", "disabled"]
  if (!SECRET_IN_ADDRESS.test(String(document.getIn(reason) ?? ""))) return
  const { parameters } = fieldsOf((document.getIn(step) as { toJSON: () => unknown }).toJSON())
  if (/\$inputs\./u.test(JSON.stringify(listOf(parameters).filter((item) => get(item, "in") !== "header")))) return
  document.deleteIn(reason)
  const settings = document.getIn([...step, "x-capacitylab-load"])
  if (isMap(settings) && settings.items.length === 0) document.deleteIn([...step, "x-capacitylab-load"])
}

/** Секреты, которых ни один шаг больше не читает. */
export function unreadSecrets(document: unknown): readonly string[] {
  const names = new Map<string, boolean>()
  for (const workflow of listOf(get(document, "workflows"))) {
    const text = JSON.stringify([get(workflow, "steps"), get(workflow, "parameters")])
    const inputs = fieldsOf(get(document, "x-capacitylab-load", "inputs", textOf(get(workflow, "workflowId")) ?? ""))
    for (const [input, value] of Object.entries(inputs)) {
      const name = textOf(get(value, "name"))
      if (get(value, "kind") !== "secret" || name === undefined) continue
      const isRead = new RegExp(`\\$inputs\\.${input}(?![\\w-])`, "u").test(text)
      names.set(name, isRead || (names.get(name) ?? false))
    }
  }
  return [...names].filter(([, isRead]) => !isRead).map(([name]) => name)
}

/** Документ, в который вписаны уверенные связи; комментарии и порядок остаются. */
export function withLinks(text: string, links: readonly Suggestion[]): string {
  const document = parseDocument(text)
  for (const { name, confidence, edit } of links) {
    if (confidence !== "sure" || edit === undefined) continue
    document.setIn([...edit.source, "outputs", name], document.createNode(edit.expression))
    for (const { path, value } of edit.to) {
      document.setIn(path, value)
      const step = path.slice(0, Math.max(path.lastIndexOf("parameters"), path.lastIndexOf("requestBody")))
      enable(document, step)
    }
  }
  return document.toString({ lineWidth: 0 })
}
