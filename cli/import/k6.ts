/** Импорт k6: скрипт, архив `k6 archive` или одни настройки (`k6 inspect`) с записью HAR вместо скрипта. */
import type { FormatInput, Format } from "./format.js"
import { harFormat } from "./har.js"
import { passOf } from "./jmx-load.js"
import { K6Options } from "./k6-options.js"
import { K6Script } from "./k6-script.js"
import { fieldsOf, get, isFields, parseJsonFile, refuse, textOf, type Fields } from "./limits.js"
import { emptyPlan, literal, mapRequests, requestsOf, type Node, type Plan, type Scenario } from "./model.js"
import { readTar } from "./tar.js"
import { headerOf } from "./url.js"

type Source = Readonly<{ script?: string; options?: Fields; optionsFile: string }>

/** `metadata.json` держит настройки в `options`; `k6 inspect` печатает их сами. Переменные среды не читаются. */
const optionsOf = (value: unknown): Fields => fieldsOf(isFields(get(value, "options")) ? get(value, "options") : value)

function sourceOf({ file, options }: FormatInput): Source {
  const named = options.k6Options
  const given =
    named === undefined ? {} : { options: optionsOf(parseJsonFile(named.text, named.name)), optionsFile: named.name }
  const { bytes, name, text } = file
  const isTar =
    new TextDecoder().decode(bytes.subarray(257, 262)) === "ustar" || (bytes[0] === 0x1f && bytes[1] === 0x8b)
  if (isTar) {
    const files = readTar(bytes, name, ["metadata.json", "data"])
    const script = files.get("data")
    const metadata = files.get("metadata.json")
    if (script === undefined || metadata === undefined)
      return refuse("bad_archive", `${name}: no metadata.json or no script inside: make it with \`k6 archive\``)
    const decode = (part: Uint8Array) => new TextDecoder().decode(part)
    return {
      script: decode(script),
      options: optionsOf(parseJsonFile(decode(metadata), `${name}/metadata.json`)),
      optionsFile: `${name}/metadata.json`,
      ...given,
    }
  }
  if (/^\s*\{/u.test(text)) return { options: optionsOf(parseJsonFile(text, name)), optionsFile: name, ...given }
  return { script: text, optionsFile: name, ...given }
}

export const k6Format: Format = (input) => {
  const source = sourceOf(input)
  const { file, report, table, options } = input
  if (options.requests !== undefined) return recorded(input, source)
  if (source.script === undefined)
    return refuse("k6_no_requests", `${file.name} holds only settings: add --requests <har> or give the script itself`)
  const script = new K6Script(source.script, input)
  const settings = new K6Options(
    source.options ?? fieldsOf(script.options),
    { file: source.optionsFile, pointer: "" },
    table,
    report,
  )
  script.followsRedirects = settings.asksRedirects
  const setup = script.run("setup", {})
  const names = settings.scenarios
  if (!names.some(({ exec }) => script.has(exec)))
    refuse(
      "k6_no_function",
      `${file.name}: no function ${names.map(({ exec }) => exec).join(", ")}; exported: ${script.functionNames.join(", ") || "none"}`,
    )
  const scenarios = names.map(({ name, exec, env, origin }): Scenario => {
    if (!script.has(exec)) report.row(table.script, origin, `${name}: the script exports no function ${exec}`)
    return {
      name,
      weight: 1,
      nodes: withAgent(script.run(exec, env, setup.result).nodes, settings),
      ...(settings.options["noCookiesReset"] === true ? { keepsCookies: true } : {}),
      origin: script.origin(exec),
    }
  })
  const teardown = script.run("teardown", {}, setup.result)
  const composed = settings.load((name) => {
    const index = names.findIndex((scenario) => scenario.name === name)
    const pass = passOf(scenarios[index]!.nodes)
    return { pauseSeconds: pass.pauseMs / 1000, requests: pass.most }
  }, false)
  const role = (name: string, nodes: readonly Node[]): Scenario => ({
    name,
    weight: 1,
    nodes,
    origin: script.origin(name),
  })
  settings.others()
  const requests = scenarios.flatMap(({ nodes }) => requestsOf(nodes)).map(({ name }) => name)
  return {
    ...emptyPlan(file.name.replace(/\.[^.]+$/u, "")),
    scenarios: scenarios.map((scenario, index) => {
      const weight = composed?.weights[index] ?? 1
      return weight > 0
        ? { ...scenario, weight }
        : { ...scenario, weight: 1, disabled: "its load has no counterpart here: read the import report" }
    }),
    ...(setup.nodes.length === 0 ? {} : { setup: role("setup", setup.nodes) }),
    ...(teardown.nodes.length === 0 ? {} : { teardown: role("teardown", teardown.nodes) }),
    tables: script.tables,
    files: script.files.files,
    ...(composed === undefined ? {} : { load: composed.load }),
    ...settings.limits(requests),
    document: settings.block.fields,
  }
}

/** Запросы из записи, нагрузка и пороги — из настроек. */
function recorded(input: FormatInput, source: Source): Plan {
  const { report, table, file } = input
  const plan = harFormat({ ...input, file: input.options.requests! })
  // Скрипт рядом с записью нужен только ради буквального `options`.
  const literalOptions = source.options === undefined ? new K6Script(source.script!, input).options : undefined
  const settings = new K6Options(
    source.options ?? fieldsOf(literalOptions),
    { file: source.optionsFile, pointer: "" },
    table,
    report,
  )
  const composed = settings.load(
    () => ({ pauseSeconds: 0, requests: passOf(plan.scenarios.flatMap(({ nodes }) => nodes)).most }),
    true,
  )
  settings.others()
  report.add({
    code: "single_path",
    level: "changed",
    origin: { file: input.options.requests!.name, pointer: "" },
    element: file.name,
    reason: "a recording is one pass: every condition of the script went one way, and its checks are not in it",
    action: "record the other ways too, or import the script itself to see its checks",
    ask: true,
  })
  return {
    ...plan,
    ...(composed === undefined ? {} : { load: composed.load }),
    ...settings.limits([]),
    document: settings.block.fields,
  }
}

function withAgent(nodes: readonly Node[], settings: K6Options): readonly Node[] {
  const agent = textOf(settings.options["userAgent"])
  if (agent === undefined || agent === "") return nodes
  return mapRequests(nodes, (request) =>
    headerOf(request.headers, "user-agent") === undefined
      ? { ...request, headers: [...request.headers, { name: "User-Agent", value: literal(agent) }] }
      : request,
  )
}
