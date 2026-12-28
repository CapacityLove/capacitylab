/**
 * Корреляция (6.14): значение, которое запрос взял из прежнего ответа, становится выходом того шага. Сами значения
 * живут только здесь: в отчёт идут имена, места и способ достать.
 */
import { Result, Schema } from "effect"
import { businessOperationBounds } from "../../shared/program/business-expressions.js"
import { jsonPathIssues } from "../../shared/program/json-selection.js"
import {
  atPointer,
  eachValue,
  formsOf,
  hasElement,
  isJson,
  jsonOf,
  placeForms,
  type AnswerValue,
} from "./answer-values.js"
import { importLimits, parseYamlFile, refuse } from "./limits.js"
import {
  joined,
  literal,
  literalText,
  mapScenarios,
  mapRequests,
  mapValues,
  requestsOf,
  Template,
  variable,
  type Extract,
  type Node,
  type Origin,
  type Place,
  type Plan,
  type Request,
  type SourceExtract,
  type Value,
} from "./model.js"
import { cleanName, Names } from "./names.js"
import { isDate, isIdSegment, isUuid } from "./path-template.js"
import type { Reporter } from "./report.js"
import { secretKind } from "./secrets.js"

const VALUE_MIN_CHARS = 6
const INTEGER_MIN = 10_000
/** С такой длины совпадение случайным не бывает. */
export const SURE_CHARS = 16
/** Имена, под которыми ходят только значения сеанса. */
export const FAMILIAR = /csrf|xsrf|^(?:state|nonce|code|id_token|access_token|__viewstate|__eventvalidation)$/iu
/** Заголовки запроса, которые ставит браузер. */
const BROWSER_HEADER = /^(?:accept|accept-language|content-type|origin|range|user-agent|x-requested-with)$/iu

const NAME = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const TEXT = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))
const ruleSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,60}$/u)),
  from: Schema.Struct({
    step: Schema.optionalKey(NAME),
    pointer: Schema.optionalKey(TEXT),
    header: Schema.optionalKey(NAME),
    css: Schema.optionalKey(TEXT),
    regex: Schema.optionalKey(TEXT),
  }),
  to: Schema.Struct({
    header: Schema.optionalKey(NAME),
    query: Schema.optionalKey(NAME),
    field: Schema.optionalKey(TEXT),
    path: Schema.optionalKey(TEXT),
  }),
})
type RawRule = typeof ruleSchema.Type
export type Rule = Readonly<{ name: string; step?: string; from: Extract; selector: string; to: RawRule["to"] }>

const CSS = /^(input|meta)((?:\[[A-Za-z][\w-]*=(?:"[^"\]]*"|'[^'\]]*')\])+)$/iu

function ruleExtract({ from }: RawRule, where: string): Pick<Rule, "from" | "selector"> {
  if (from.pointer !== undefined) {
    if (!from.pointer.startsWith("/")) refuse("correlate_rules", `${where}/from/pointer: a JSON Pointer starts with /`)
    return { from: { kind: "json", pointer: from.pointer }, selector: from.pointer }
  }
  if (from.header !== undefined)
    return { from: { kind: "header", name: from.header }, selector: `header ${from.header.toLowerCase()}` }
  if (from.regex !== undefined) {
    const detail = { pattern: from.regex, context: "$response.body" }
    try {
      new RegExp(from.regex, "u")
    } catch {
      refuse("correlate_rules", `${where}/from/regex: not a regular expression`)
    }
    return { from: { kind: "other", capability: "extract_regex", detail }, selector: "a regular expression" }
  }
  const [, tag, attributes] = CSS.exec(from.css!) ?? []
  if (tag === undefined)
    return refuse("correlate_rules", `${where}/from/css: write input[name="…"] or meta[name="…"], or use regex`)
  const selector = `//${tag.toLowerCase()}${attributes!.replaceAll("[", "[@")}/@${/^input$/iu.test(tag) ? "value" : "content"}`
  return { from: { kind: "xpath", selector }, selector }
}

/** Файл `--correlate`. Ошибка называет место, а не содержимое. */
export function parseRules(text: string, file: string): readonly Rule[] {
  const decoded = Schema.decodeUnknownResult(Schema.Array(ruleSchema).check(Schema.isMaxLength(100)))(
    parseYamlFile(text, file),
    { onExcessProperty: "error" },
  )
  if (Result.isFailure(decoded))
    return refuse(
      "correlate_rules",
      `${file}: a list of {name, from: {step?, pointer | header | css | regex}, to: {header | query | field | path}}`,
    )
  return decoded.success.map((rule, index) => {
    const where = `${file}#/${index}`
    const { step, ...ways } = rule.from
    if (Object.keys(ways).length !== 1 || Object.keys(rule.to).length !== 1)
      refuse("correlate_rules", `${where}: exactly one way in \`from\` and one place in \`to\``)
    if (rule.to.path !== undefined && rule.to.path.split("/").filter((part) => /^\{.*\}$/u.test(part)).length !== 1)
      refuse("correlate_rules", `${where}/to/path: mark one segment, e.g. /orders/{id}; * is any other segment`)
    return { name: rule.name, ...ruleExtract(rule, where), to: rule.to, ...(step === undefined ? {} : { step }) }
  })
}

// ---- Места запроса ----

type Spot = Readonly<{ key: string; label: string; place: Place; text: string; raw: boolean }>
/** Сегмент пути — отдельное место с раскодированным текстом. */
const segmentText = (segment: string) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}
const labelOf = (place: Place) => `${place.in} ${place.pointer ?? place.name}`.trim()

/** Запрос, в котором `change` заменил целые буквальные значения; места с одним именем различает номер. */
function mapSpots(request: Request, change: (spot: Spot) => Value | undefined): Request {
  const seen = new Map<string, number>()
  const spot = (label: string, place: Place, text: string, raw: boolean): Value | undefined => {
    const count = (seen.get(label) ?? 0) + 1
    seen.set(label, count)
    return change({ key: `${label} ${count}`, label, place, text, raw })
  }
  return mapValues(
    request,
    (value, place) => {
      const text = literalText(value)
      if (text === undefined || text === "" || place.in === "text") return value
      if (place.in !== "path") return spot(labelOf(place), place, text, false) ?? value
      return joined(
        text.split(/(\/)/u).flatMap((segment, index): Value => {
          if (segment === "" || segment === "/") return literal(segment)
          const own = spot(`path segment ${index / 2}`, place, segmentText(segment), false)
          return own ?? literal(segment)
        }),
      )
    },
    (scalar, place) => {
      if (typeof scalar === "boolean") return scalar
      const own = spot(labelOf(place), place, String(scalar), true)
      return own === undefined ? scalar : new Template(own, true)
    },
  )
}
function spotsOf(request: Request): readonly Spot[] {
  const spots: Spot[] = []
  mapSpots(request, (spot) => {
    spots.push(spot)
    return undefined
  })
  return spots
}

/** Бывает ли такое значение связью: не слово, не малое число, не дата. */
export function mayLink(text: string): boolean {
  if (text.length < VALUE_MIN_CHARS || /^(?:true|false|null|undefined)$/iu.test(text) || isDate(text)) return false
  return !/^-?\d+(?:\.\d+)?$/u.test(text) || (/^\d+$/u.test(text) && (text.length > 15 || Number(text) >= INTEGER_MIN))
}

// ---- Проход ----

type Use = Readonly<{ request: Request; spot: Spot; prefix: Value }>
type Link = {
  name: string
  source: Request
  selector: string
  extract: Pick<SourceExtract, "from" | "match" | "transform">
  /** Для выбора элемента списка: где он лежал. */
  value?: AnswerValue
  confidence: "sure" | "ask"
  why: string
  needs?: string
  uses: Use[]
}
export type Correlated = Readonly<{
  plan: Plan
  links: readonly Readonly<{
    name: string
    from: Readonly<{ origin: Origin; selector: string }>
    to: readonly Readonly<{ origin: Origin; place: string }>[]
    confidence: "sure" | "ask"
    why: string
    needs?: string
  }>[]
  /** Места со случайным на вид значением, которого не было ни в одном ответе. */
  unsourced: readonly Readonly<{ place: string; origins: readonly Origin[] }>[]
  /** Значения, о которых отчёт уже спросил. */
  asked: ReadonlySet<string>
}>
export type CorrelateOptions = Readonly<{
  rules: readonly Rule[]
  /** Имя шага по месту запроса: по нему правило находит источник. */
  stepOf: (origin: Origin) => string | undefined
  /** Вторая запись того же пути. */
  pair?: Plan
  /** Значения `--replace`: их место уже решил человек. */
  fixed: ReadonlySet<string>
}>

type Batch = readonly Request[]
/** Запросы по порядку; одновременные — одной пачкой: ответов друг друга они не видят. */
const batchesOf = (nodes: readonly Node[]): readonly Batch[] =>
  nodes.flatMap((node): readonly Batch[] => {
    if (node._tag === "Request") return [[node]]
    if (node._tag === "Parallel") return [requestsOf([node])]
    return "children" in node ? batchesOf(node.children) : requestsOf([node]).map((one) => [one])
  })

/** Запросы второй записи на своих местах: тот же метод, адрес и вид пути, по порядку появления. */
function pairing(first: Plan, second: Plan | undefined): (request: Request) => Request | undefined {
  if (second === undefined) return () => undefined
  const shape = (request: Request) =>
    `${request.method} ${request.server} ${(literalText(request.path) ?? "")
      .split("/")
      .map((segment) => (isIdSegment(segment) || secretKind("", segment, "query") !== undefined ? "*" : segment))
      .join("/")}`
  const queues = new Map<string, Request[]>()
  for (const request of second.scenarios.flatMap(({ nodes }) => requestsOf(nodes)))
    queues.set(shape(request), [...(queues.get(shape(request)) ?? []), request])
  const pairs = new Map<Request, Request | undefined>()
  for (const request of first.scenarios.flatMap(({ nodes }) => requestsOf(nodes)))
    pairs.set(request, queues.get(shape(request))?.shift())
  return (request) => pairs.get(request)
}

const listed = (names: readonly string[]) =>
  `${names.slice(0, 3).join(", ")}${names.length > 3 ? `, +${names.length - 3}` : ""}`

/** Находит связи и записывает уверенные в план. */
export function correlate(plan: Plan, options: CorrelateOptions, report: Reporter): Correlated {
  const names = new Names(60)
  for (const name of Object.keys(plan.variables)) names.claim(name)
  const links: Link[] = []
  const unsourced = new Map<string, Origin[]>()
  const asked = new Set<string>()
  const partner = pairing(plan, options.pair)
  /** Место второй записи с тем же именем: равно, разное или неизвестно. */
  const others = new Map<Request, ReadonlyMap<string, string>>()
  const inPair = ({ request, spot }: Pick<Use, "request" | "spot">): "same" | "differs" | undefined => {
    const other = partner(request)
    if (other === undefined) return undefined
    let found = others.get(request)
    if (found === undefined) {
      found = new Map(spotsOf(other).map(({ key, text }) => [key, text]))
      others.set(request, found)
    }
    const text = found.get(spot.key)
    return text === undefined ? undefined : text === spot.text ? "same" : "differs"
  }
  const usedRules = new Set<Rule>()

  const scenario = (nodes: readonly Node[]): readonly Node[] => {
    const batches = batchesOf(nodes)
    const requests = batches.flat()
    if (!requests.some(({ recorded }) => recorded !== undefined) && options.rules.length === 0) return nodes
    const spots = new Map(
      requests.map((request) => [
        request,
        spotsOf(request).filter(
          ({ place, text }) => !options.fixed.has(text) && !(place.in === "header" && BROWSER_HEADER.test(place.name)),
        ),
      ]),
    )
    const own: Link[] = []
    const taken = new Map<Request, Set<string>>(requests.map((request) => [request, new Set<string>()]))
    for (const rule of options.rules) own.push(...byRule(rule, batches, spots, taken))

    // Что вообще посылали: у ответов остаётся искать только это.
    const isSent = new Set<string>()
    const fieldNames = new Set<string>()
    for (const list of spots.values())
      for (const { place, text } of list) {
        fieldNames.add(place.name.toLowerCase())
        for (const form of placeForms(text, place.in === "header")) if (mayLink(form.text)) isSent.add(form.text)
      }

    const typed = new Set<string>()
    const answers = new Map<string, Readonly<{ request: Request; found: Found[] }>>()
    const linked = new Map<string, Link>()
    /** Уже посланные значения: источник закреплён первой посылкой. */
    const settled = new Set<string>()
    const without: Use[] = []
    const missing: Request[] = []
    for (const batch of batches) {
      for (const request of batch)
        for (const spot of spots.get(request)!) {
          if (taken.get(request)!.has(spot.key)) continue
          const forms = placeForms(spot.text, spot.place.in === "header")
          const form = forms.find(({ text }) => answers.has(text) && !fieldNames.has(text.toLowerCase()))
          const use = { request, spot, prefix: form?.prefix ?? [] }
          if (form === undefined) {
            for (const { text } of forms) typed.add(text)
            const kind = secretKind(spot.place.name, spot.text, spot.place.in)
            if (kind !== undefined && (kind !== "field" || spot.place.in === "header")) without.push(use)
            else if (inPair(use) === "differs") without.push(use)
            continue
          }
          const key = `${form.text}\n${form.transform.join()}`
          let link = linked.get(key)
          if (link === undefined) {
            link = linkOf(answers.get(form.text)!, form.transform)
            linked.set(key, link)
            own.push(link)
          }
          link.uses.push(use)
          settled.add(form.text)
        }
      for (const request of batch) {
        const { recorded } = request
        if (recorded === undefined || request.disabled !== undefined) continue
        if (
          recorded.body === undefined &&
          !/^(?:204|3\d\d)$/u.test(String(recorded.status)) &&
          hasText(recorded.mimeType)
        )
          missing.push(request)
        const found = new Map<string, Found[]>()
        eachValue(
          recorded,
          (text) => isSent.has(text),
          (value) => {
            for (const { text, transform } of formsOf(value))
              if (isSent.has(text) && !typed.has(text)) {
                const list = found.get(text) ?? []
                if (list.length === 0) found.set(text, list)
                if (list.length < 10 && !list.some(({ value: other }) => other.selector === value.selector))
                  list.push({ value, transform })
              }
          },
        )
        for (const [text, list] of found) if (!settled.has(text)) answers.set(text, { request, found: list })
      }
    }
    judge(own)
    for (const use of without) {
      const place = use.spot.label
      unsourced.set(place, [...(unsourced.get(place) ?? []), use.request.origin])
      if (inPair(use) === "differs" && !isUuid(use.spot.text) && !isDate(use.spot.text)) differs(use)
    }
    if (missing.length > 0 && without.length > 0)
      report.add({
        code: "response_body_missing",
        level: "changed",
        origin: missing[0]!.origin,
        element: `${missing.length} answer${missing.length === 1 ? "" : "s"} without a body`,
        reason: `the recording has no text of these answers, so the source of ${listed([...new Set(without.map(({ spot }) => spot.label))])} may be there`,
        action:
          "record again with the bodies kept (DevTools: Save all as HAR with content), or write the rule in --correlate",
        ask: true,
      })
    links.push(...own)
    const applied = own.filter(
      ({ confidence, needs, uses }) => confidence === "sure" && needs === undefined && uses.length > 0,
    )
    return applied.length === 0 ? nodes : written(nodes, applied)
  }

  /** Связи одного правила: у каждого места — ближайший прежний ответ, где значение нашлось. */
  function byRule(
    rule: Rule,
    batches: readonly Batch[],
    spots: ReadonlyMap<Request, readonly Spot[]>,
    taken: ReadonlyMap<Request, Set<string>>,
  ): readonly Link[] {
    const found: Link[] = []
    let current: Link | undefined
    for (const batch of batches) {
      if (current !== undefined)
        for (const request of batch)
          for (const spot of spots.get(request)!) {
            if (taken.get(request)!.has(spot.key) || !fits(rule.to, spot, request)) continue
            taken.get(request)!.add(spot.key)
            usedRules.add(rule)
            const isHeader = spot.place.in === "header"
            if (current.uses.length === 0) found.push(current)
            current.uses.push({ request, spot, prefix: placeForms(spot.text, isHeader)[0]!.prefix })
          }
      for (const request of batch) {
        if (request.disabled !== undefined) continue
        const isNamed = rule.step !== undefined && options.stepOf(request.origin) === rule.step
        if (rule.step !== undefined ? !isNamed : !answers(rule.from, request)) continue
        current = {
          name: rule.name,
          source: request,
          selector: rule.selector,
          extract: { from: rule.from },
          confidence: "sure",
          why: "a rule of --correlate",
          uses: [],
        }
      }
    }
    return found
  }

  /** Уверенность, выбор элемента и препятствия — когда известны все места связи. */
  function judge(own: readonly Link[]): void {
    const elements = new Map<string, number>()
    const elementOf = ({ source, value }: Link) =>
      value?.item === undefined ? undefined : `${source.origin.pointer} ${value.item.array}/${value.item.index}`
    for (const link of own) {
      const element = elementOf(link)
      if (element !== undefined) elements.set(element, (elements.get(element) ?? 0) + 1)
    }
    const outputs = new Map<Request, number>()
    for (const link of own) {
      const { value, uses, source } = link
      if (value !== undefined) {
        const verdicts = new Set(uses.map(inPair))
        const familiar = [value.name, ...uses.map(({ spot }) => spot.place.name)].some((name) => FAMILIAR.test(name))
        if (verdicts.size === 1 && verdicts.has("same")) {
          link.uses = []
          continue
        }
        if (verdicts.has("differs"))
          Object.assign(link, { confidence: "sure", why: "it differs between the two recordings" })
        else if (familiar) Object.assign(link, { confidence: "sure", why: "a name that only session values have" })
        const { item } = value
        const path = item === undefined ? undefined : randomPath(item)
        if (path !== undefined && elements.get(elementOf(link)!) === 1) {
          link.selector = `${path}, a random one`
          link.extract = {
            ...link.extract,
            from: { kind: "other", capability: "extract_jsonpath", detail: { path } },
            match: "random",
          }
        }
      }
      link.name = names.claim(cleanName(link.name, "value", 60))
      const size = Buffer.byteLength(uses[0]?.spot.text ?? "")
      if (size > businessOperationBounds.extractedValueBytes) link.needs = "data.output-size"
      if (link.confidence === "sure" && link.needs === undefined) {
        const count = (outputs.get(source) ?? source.extracts.length) + 1
        if (count > businessOperationBounds.outputsPerStep)
          Object.assign(link, {
            confidence: "ask",
            why: `the step already keeps ${businessOperationBounds.outputsPerStep} values`,
          })
        else outputs.set(source, count)
      }
      if (link.confidence === "ask" || link.needs !== undefined) question(link)
    }
  }

  function question(link: Link): void {
    const [first] = link.uses
    if (first === undefined) return
    for (const { spot } of link.uses) asked.add(spot.text)
    const from = options.stepOf(link.source.origin) ?? link.source.name
    report.add({
      code: link.needs === undefined ? "correlation_unsure" : "correlation_too_long",
      level: "changed",
      origin: first.request.origin,
      element: first.spot.label,
      reason:
        link.needs === undefined
          ? `the same value came earlier in the answer of ${from}, ${link.selector}: ${link.why}`
          : `it comes from the answer of ${from}, ${link.selector}, and is over ${businessOperationBounds.extractedValueBytes} bytes: an output cannot hold it`,
      action:
        link.needs === undefined
          ? "if it is new in every session, confirm it with a rule: --correlate rules.yaml (see /docs/import.md)"
          : "ask the page for a smaller value, or leave this step out of the load",
      ...(link.needs === undefined ? {} : { needs: link.needs }),
      ask: true,
    })
  }

  function differs({ request, spot }: Use): void {
    asked.add(spot.text)
    const isTime = /^1\d{9}(?:\d{3})?$/u.test(spot.text)
    report.add({
      code: "value_differs",
      level: "changed",
      origin: request.origin,
      element: spot.label,
      reason: "the two recordings send different values here, and no answer holds this one",
      action: isTime
        ? `the time of the request: the input generator \`date\` with \`format: ${spot.text.length > 10 ? "unix_ms" : "unix"}\``
        : "say where the client takes it: a generator, a table of data or a script",
      ask: true,
    })
  }

  const scenarios = mapScenarios(plan, (one) => ({ ...one, nodes: scenario(one.nodes) }))
  for (const rule of options.rules)
    if (!usedRules.has(rule))
      report.add({
        code: "correlation_rule_unused",
        level: "changed",
        origin: { file: "--correlate", pointer: `/${options.rules.indexOf(rule)}` },
        element: rule.name,
        reason: "no request after such an answer has this place",
        action: "check the step, the selector and the place of the rule",
        ask: true,
      })
  return {
    plan: scenarios,
    links: links
      .filter(({ uses }) => uses.length > 0)
      .map(({ name, source, selector, uses, confidence, why, needs }) => ({
        name,
        from: { origin: source.origin, selector },
        to: uses.map(({ request, spot }) => ({ origin: request.origin, place: spot.label })),
        confidence,
        why,
        ...(needs === undefined ? {} : { needs }),
      })),
    unsourced: [...unsourced].map(([place, origins]) => ({ place, origins })),
    asked,
  }
}

type Found = Readonly<{ value: AnswerValue; transform: AnswerValue["transform"] }>

function linkOf(
  { request, found }: Readonly<{ request: Request; found: readonly Found[] }>,
  place: AnswerValue["transform"],
): Link {
  const best = found.find(({ value }) => FAMILIAR.test(value.name)) ?? found[0]!
  const { value } = best
  // Кука повторяет значение из тела: местом она не считается.
  const others = found.filter((item) => item === best || !item.value.selector.startsWith("cookie "))
  const transform = [...best.transform, ...place]
  const isLong = value.text.length >= SURE_CHARS
  return {
    name: value.name,
    source: request,
    selector: value.selector,
    extract: { from: value.from, ...(transform.length === 0 ? {} : { transform }) },
    value,
    confidence: isLong && others.length === 1 ? "sure" : "ask",
    why: !isLong
      ? `a value shorter than ${SURE_CHARS} characters may be equal by chance`
      : others.length > 1
        ? `the answer has it in ${others.length === 10 ? "10 or more" : others.length} places`
        : "a long value from one place of the answer",
    uses: [],
  }
}

const hasText = (mimeType: string) => mimeType === "" || /json|html|xml|text\/plain/iu.test(mimeType)

/** Значение каждого элемента списка: `$.items[*].id`. */
export function randomPath({ array, rest }: NonNullable<AnswerValue["item"]>): string | undefined {
  const step = (key: string) => {
    const name = key.replaceAll("~1", "/").replaceAll("~0", "~")
    if (/^\d+$/u.test(name)) return `[${name}]`
    return /^[A-Za-z_]\w*$/u.test(name) ? `.${name}` : `['${name.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}']`
  }
  const steps = (pointer: string) => pointer.split("/").slice(1).map(step).join("")
  const path = `$${steps(array)}[*]${steps(rest)}`
  return jsonPathIssues(path).length === 0 ? path : undefined
}

/** Есть ли в записанном ответе то, что ищет правило. */
function answers(from: Extract, { recorded }: Request): boolean {
  if (recorded === undefined) return false
  switch (from.kind) {
    case "json": {
      const value = isJson(recorded) ? atPointer(jsonOf(recorded), from.pointer) : undefined
      return typeof value === "string" || typeof value === "number"
    }
    case "header":
      return recorded.headers.some(({ name }) => name.toLowerCase() === from.name.toLowerCase())
    case "other":
      return new RegExp(String(from.detail["pattern"]), "u").test(recorded.body ?? "")
    case "xpath":
      return hasElement(recorded.body ?? "", from.selector)
    case "status":
      return true
  }
}

function fits(to: Rule["to"], { label, place, text }: Spot, { path }: Request): boolean {
  if (to.header !== undefined) return place.in === "header" && place.name.toLowerCase() === to.header.toLowerCase()
  if (to.query !== undefined) return place.in === "query" && place.name === to.query
  if (to.field !== undefined)
    return to.field.startsWith("/")
      ? place.pointer === to.field
      : ["form", "part", "json"].includes(place.in) && place.name === to.field
  if (place.in !== "path" || text === "") return false
  const mask = to.path!.split("/")
  const segments = (literalText(path) ?? "").split("/")
  const at = mask.findIndex((part) => /^\{.*\}$/u.test(part))
  return (
    label === `path segment ${at}` &&
    segments.length === mask.length &&
    mask.every((part, index) => index === at || part === "*" || part === segments[index])
  )
}

function written(nodes: readonly Node[], links: readonly Link[]): readonly Node[] {
  const extracts = new Map<Request, SourceExtract[]>()
  const values = new Map<Request, Map<string, Value>>()
  for (const { name, source, selector, extract, uses } of links) {
    const own = { name, ...extract, origin: source.origin, element: selector }
    extracts.set(source, [...(extracts.get(source) ?? []), own])
    for (const { request, spot, prefix } of uses)
      values.set(request, (values.get(request) ?? new Map()).set(spot.key, [...prefix, ...variable(name)]))
  }
  return mapRequests(nodes, (request) => {
    const [added, own] = [extracts.get(request), values.get(request)]
    if (added === undefined && own === undefined) return request
    const changed = own === undefined ? request : mapSpots(request, ({ key }) => own.get(key))
    return added === undefined ? changed : { ...changed, extracts: [...changed.extracts, ...added] }
  })
}

/** Больше записей, чем в отчёте, связей не бывает. */
export const boundedLinks = <A>(links: readonly A[]): readonly A[] => links.slice(0, importLimits.items)
