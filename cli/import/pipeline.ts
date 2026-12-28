/** Импорт целиком, без диска: файлы исходника → папка LOAD/ и отчёт. Проходы общие для всех форматов. */
import { createHash } from "node:crypto"
import type { CapabilityTable } from "./capabilities.js"
import { cleanPlan } from "./clean.js"
import { DocumentBlock } from "./document.js"
import { boundedLinks, correlate, type Correlated, type Rule } from "./correlate.js"
import { folderFiles, mergedFiles, reservedNames, type ExistingFolder, type FolderFiles } from "./emit.js"
import { filterRequests, hostOf, type FilterOptions } from "./filter.js"
import type { Format, FormatName, FormatOptions, Neighbours, SourceFile } from "./format.js"
import { groupRecording, type GroupingOptions } from "./grouping.js"
import { importLimits, refuse } from "./limits.js"
import { lowerPlan, originKey, type Lowered } from "./lower.js"
import {
  allScenarios,
  mapPlanRequests,
  mapScenarios,
  requestsOf,
  type Node,
  type Origin,
  type Plan,
  type Table,
} from "./model.js"
import { idempotencyPass, literalRows, replacePass, type Replacement } from "./parametrize.js"
import { boundedItems, IMPORT_REPORT_SCHEMA, Reporter, type HostRow, type ImportReport } from "./report.js"
import { Secrets, secretsPass } from "./secrets.js"

export type ImportOptions = Readonly<{
  formats: Readonly<Record<FormatName, Format>>
  table: CapabilityTable
  format: FormatOptions
  filter: Omit<FilterOptions, "recording">
  keepUserAgent: boolean
  replacements: readonly Replacement[]
  /** Поиск связей «ответ → запрос»; `pair` — вторая запись того же пути. */
  correlation?: Readonly<{ off?: boolean; rules?: readonly Rule[]; pair?: ImportSource }>
  /** Папка, в которую импорт добавляется. */
  existing?: ExistingFolder
}>
export type ImportSource = Readonly<{ file: SourceFile; format: FormatName; neighbours: Neighbours }>
export type Imported = Readonly<{
  files: FolderFiles
  report: ImportReport
  secrets: ReadonlyMap<string, string>
  lowered: Lowered
}>

export function runImport(sources: readonly ImportSource[], options: ImportOptions): Imported {
  const report = new Reporter()
  const secrets = new Secrets()
  const source: ImportReport["source"] = {
    format: [...new Set(sources.map(({ format }) => format))].join("+"),
    files: sources.map(({ file }) => ({
      name: file.name,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
      bytes: file.bytes.length,
    })),
  }
  const read = ({ file, format, neighbours }: ImportSource, to: Reporter, hidden = secrets): Plan =>
    options.formats[format]({
      file,
      neighbours,
      report: to,
      secrets: hidden,
      table: options.table,
      options: options.format,
    })
  const plans = sources.map((one) => read(one, report))
  const { pair } = options.correlation ?? {}
  const recording = options.format.requests !== undefined || sources.every(({ format }) => format === "har")
  return finishPlan(joinPlans(plans), {
    ...options,
    grouping: options.format,
    recording,
    source,
    report,
    secrets,
    ...(pair === undefined ? {} : { pair: read(pair, new Reporter(), new Secrets()) }),
  })
}

type Finish = Pick<ImportOptions, "table" | "filter" | "keepUserAgent" | "replacements" | "existing" | "correlation"> &
  Readonly<{
    recording: boolean
    grouping: GroupingOptions
    source: ImportReport["source"]
    report: Reporter
    secrets: Secrets
    pair?: Plan
  }>

/** Отбор, деление записи на действия и очистка. */
function prepare(plan: Plan, options: Finish, report: Reporter): Readonly<{ plan: Plan; rows: readonly HostRow[] }> {
  const { table } = options
  const requests = allScenarios(plan).flatMap(({ nodes }) => requestsOf(nodes))
  if (requests.length === 0) refuse("nothing_to_import", "The source has no HTTP requests that can be carried over")
  if (requests.length > importLimits.nodes) refuse("too_many_nodes", `More than ${importLimits.nodes} requests`)
  const { keep, rows } = filterRequests(requests, { ...options.filter, recording: options.recording })
  const filtered = dropEmpty(mapPlanRequests(plan, (request) => (keep(request) ? request : undefined)))
  if (filtered.scenarios.length === 0)
    refuse("nothing_left", "No request is left after --host, --include and --exclude")
  return { plan: cleanPlan(groupRecording(filtered, options.grouping, table, report), options, table, report), rows }
}

/** Связи ответов с запросами: до секретов, пока значения ещё на своих местах. */
function links(plan: Plan, options: Finish): Correlated {
  const { off, rules = [] } = options.correlation ?? {}
  if (off === true) return { plan, links: [], unsourced: [], asked: new Set() }
  // Имена шагов даёт понижение: правилу и вопросам хватает примерки.
  const { steps } = lowerPlan(plan, options.table, new Reporter(), new Secrets())
  return correlate(
    plan,
    {
      rules,
      stepOf: (origin) => steps.get(originKey(origin)),
      ...(options.pair === undefined ? {} : { pair: prepare(options.pair, options, new Reporter()).plan }),
      fixed: new Set(options.replacements.map(({ value }) => value)),
    },
    options.report,
  )
}

/** Исходник даёт пользователю строку навсегда, по кругу: здесь у каждого ровно одна своя. */
function rowPerUser(plan: Plan): Plan {
  const { model } = plan.load ?? {}
  if (model?.kind !== "closed") return plan
  const dealt = (table: Table): Table =>
    table.order === "user" && table.rows.length > 0
      ? { ...table, rows: Array.from({ length: model.users }, (_, at) => table.rows[at % table.rows.length]!) }
      : table
  return {
    ...plan,
    tables: Object.fromEntries(Object.entries(plan.tables).map(([name, table]) => [name, dealt(table)])),
  }
}

/** Общие проходы над готовым представлением. */
export function finishPlan(plan: Plan, options: Finish): Imported {
  const { table, report, secrets, source } = options
  const prepared = prepare(plan, options, report)
  const rows = prepared.rows
  const linked = links(idempotencyPass(prepared.plan), options)
  const hidden = secretsPass(linked.plan, secrets, report, linked.asked)
  const ready = rowPerUser(replacePass(hidden, options.replacements))
  if (ready.load === undefined) report.row(table.load_missing, ready.scenarios[0]!.origin, "load")

  const literals = literalRows(ready, options.replacements)
  let lowered: Lowered
  let files: FolderFiles
  if (options.existing === undefined) {
    lowered = lowerPlan(ready, table, report, secrets)
    files = folderFiles(ready, lowered, source, report)
  } else {
    // Имена workflow известны только после понижения: первое — примерка, второе обходит занятые имена шагов.
    const ids = new Set(lowerPlan(ready, table, new Reporter(), secrets).workflows.map(({ id }) => id))
    lowered = lowerPlan(ready, table, report, secrets, reservedNames(options.existing, ids))
    files = mergedFiles(options.existing, ready, lowered, source, report)
  }
  for (const [path, content] of Object.entries(files)) {
    const left = typeof content === "string" ? secrets.leftIn(content) : undefined
    if (left !== undefined)
      refuse(
        "secret_left",
        `The value of ${left} is left in ${path} (a key or a name of the source holds it): rename it there`,
      )
  }
  const used = new Set(lowered.secrets)
  return {
    files,
    lowered,
    secrets: new Map([...secrets.values].filter(([name]) => used.has(name))),
    report: finished(options, lowered, rows, literals, linked),
  }
}

function finished(
  { report, secrets, source }: Finish,
  lowered: Lowered,
  rows: readonly HostRow[],
  literals: ImportReport["literals"],
  { links: found, unsourced }: Correlated,
): ImportReport {
  const step = (origin: Origin) => lowered.steps.get(originKey(origin)) ?? origin.pointer
  const names = new Map(lowered.sources.map(({ name, server }) => [hostOf(server), name]))
  const full: ImportReport = {
    schema: IMPORT_REPORT_SCHEMA,
    source,
    totals: { moved: lowered.moved, changed: report.count("changed"), lost: report.count("lost") },
    ...boundedItems(report.items),
    secrets: secrets.rows.filter(({ name }) => lowered.secrets.includes(name)),
    hosts: rows.map((row) => {
      const name = row.decision === "kept" ? names.get(row.host) : undefined
      return name === undefined ? row : { ...row, source: name }
    }),
    correlations: boundedLinks(found).map(({ from, to, ...link }) => ({
      ...link,
      from: { step: step(from.origin), selector: from.selector },
      to: to.map(({ origin, place }) => ({ step: step(origin), place })),
    })),
    ...(unsourced.length === 0
      ? {}
      : { unsourced: unsourced.map(({ place, origins }) => ({ place, steps: new Set(origins.map(step)).size })) }),
    literals,
  }
  // Чужой текст в отчёте — после вычистки: строка скрипта бывает с паролем.
  return scrubbed(full, secrets) as ImportReport
}

function scrubbed(value: unknown, secrets: Secrets): unknown {
  if (typeof value === "string") return secrets.scrub(value)
  if (Array.isArray(value)) return value.map((item) => scrubbed(item, secrets))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubbed(item, secrets)]))
}

const hasWork = (nodes: readonly Node[]): boolean =>
  requestsOf(nodes).length > 0 || JSON.stringify(nodes).includes('"_tag":"Unsupported"')

/** Сценарии, от которых отбор ничего не оставил, уходят. */
function dropEmpty(plan: Plan): Plan {
  const { setup, teardown, ...rest } = plan
  return {
    ...rest,
    scenarios: plan.scenarios.filter(({ nodes }) => hasWork(nodes)),
    ...(setup !== undefined && hasWork(setup.nodes) ? { setup } : {}),
    ...(teardown !== undefined && hasWork(teardown.nodes) ? { teardown } : {}),
  }
}

/** Несколько исходников — один сценарий: workflow складываются, общие имена обязаны значить одно и то же. */
function joinPlans(plans: readonly Plan[]): Plan {
  const [first] = plans
  if (plans.length === 1) return first!
  const together = <A>(records: readonly Readonly<Record<string, A>>[], what: string): Record<string, A> => {
    const out: Record<string, A> = {}
    for (const record of records)
      for (const [name, value] of Object.entries(record)) {
        const meaning = (item: A) =>
          JSON.stringify(item, (key, inner: unknown) => (key === "origin" ? undefined : inner))
        if (Object.hasOwn(out, name) && meaning(out[name]!) !== meaning(value))
          refuse("sources_conflict", `Two sources name different ${what} ${name}: import them one by one with --merge`)
        out[name] = value
      }
    return out
  }
  const only = <K extends "setup" | "teardown" | "load" | "slo" | "stop">(key: K): Pick<Plan, K> | object => {
    const named = plans.filter((plan) => plan[key] !== undefined)
    if (named.length > 1) refuse("sources_conflict", `Several sources have ${key}: import them one by one with --merge`)
    return named[0] === undefined ? {} : { [key]: named[0][key] }
  }
  const block = new DocumentBlock()
  for (const { document = {} } of plans)
    if (!block.add(document))
      refuse("sources_conflict", "Two sources set `hosts` or `dns` differently: import them one by one with --merge")
  return mapScenarios(
    {
      title: first!.title,
      document: block.fields,
      environments: together(
        plans.map(({ environments = {} }) => environments),
        "environments",
      ),
      scenarios: plans.flatMap(({ scenarios }) => scenarios),
      tables: together(
        plans.map(({ tables }) => tables),
        "tables",
      ),
      files: together(
        plans.map(({ files }) => files),
        "files",
      ),
      variables: together(
        plans.map(({ variables }) => variables),
        "variables",
      ),
      ...only("setup"),
      ...only("teardown"),
      ...only("load"),
      ...only("slo"),
      ...only("stop"),
    },
    (scenario) => scenario,
  )
}
