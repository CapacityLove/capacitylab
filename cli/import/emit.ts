/** Запись LOAD/: сценарий, README и таблицы как тексты. Диск трогает только `write.ts`. */
import { isMap, parseDocument, stringify, type Document } from "yaml"
import { DISABLED_MIN_CLI, innerSteps } from "../arazzo/disabled.js"
import { loadFolderBounds } from "../contracts/load-folder.js"
import { sha256 } from "../contracts/canonical-json.js"
import { fieldsOf, get, isFields, listOf, refuse, textOf, type Fields } from "./limits.js"
import type { Lowered, Reserved } from "./lower.js"
import { NO_LOAD } from "./load-schedule.js"
import { cleanName } from "./names.js"
import type { Plan, Table } from "./model.js"
import type { ImportReport, Reporter } from "./report.js"

const LOAD = "x-capacitylab-load"
export const ARAZZO_FILE = "scenario.arazzo.yaml"
const LABEL_MAX = 40
/** Подсказки редактора с языковым сервером YAML. */
export const SCHEMA_LINE = "# yaml-language-server: $schema=https://capacitylab.dev/schemas/load-folder/1/arazzo.json\n"
/** Шаги workflow вместе с теми, что внутри блоков. */
const allSteps = (workflow: unknown): readonly unknown[] =>
  listOf(get(workflow, "steps")).flatMap((step) => [step, ...innerSteps(step)])

type Json = Record<string, unknown>
/** Файлы папки: путь внутри LOAD/ → содержимое. */
export type FolderFiles = Readonly<Record<string, string | Uint8Array>>

export const yamlText = (value: unknown): string =>
  stringify(value, { lineWidth: 0, aliasDuplicateObjects: false, schema: "core", version: "1.2" })

/** Ячейка CSV: кавычки только там, где без них нельзя. */
export const csvCell = (text: string): string =>
  /[",\r\n]|^\s|\s$/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text

function tableText(name: string, table: Table): string {
  const { columns, rows, numeric } = table
  if (columns.length > loadFolderBounds.dataColumns)
    refuse("table_too_wide", `The table ${name} has ${columns.length} columns, at most ${loadFolderBounds.dataColumns}`)
  if (rows.length > loadFolderBounds.dataRows)
    refuse("table_too_long", `The table ${name} has ${rows.length} rows, at most ${loadFolderBounds.dataRows}`)
  if (numeric === undefined || numeric.size === 0)
    return [columns, ...rows].map((row) => `${row.map(csvCell).join(",")}\n`).join("")
  const typed = rows.map((row) =>
    Object.fromEntries(columns.map((column, index) => [column, numeric.has(column) ? Number(row[index]) : row[index]])),
  )
  return `${JSON.stringify(typed, null, 2)}\n`
}

const tablePath = (name: string, table: Table) =>
  `data/${cleanName(name, "table")}.${table.numeric !== undefined && table.numeric.size > 0 ? "json" : "csv"}`

const label = (text: string) => [...text].slice(0, LABEL_MAX).join("").trim() || "iteration"

function sloOf({ slo }: Plan): Json | undefined {
  if (slo === undefined || (slo.latency === undefined && slo.errorRatio === undefined)) return undefined
  return { aggregate: { ...slo } }
}

/** Условие остановки, которое ни к чему не отнести: прогон по нему не остановится, и об этом надо сказать. */
const lostStop = (plan: Plan, report: Reporter) => (condition: string) =>
  void report.add({
    code: "stop_condition_lost",
    level: "lost",
    origin: plan.scenarios[0]!.origin,
    element: `stop condition ${condition}`,
    reason: "it names a scenario or a request that is switched off or not carried over",
    action: "add the condition to `stop` by hand if the run has to end on it",
  })

/** Условия остановки называют сценарии и запросы именами исходника; условие о выключенном уходит вместе с ним. */
function namedStop(stop: Json, lowered: Lowered, lose: (condition: string) => void): Json {
  const enabled = lowered.workflows.filter(({ disabled }) => disabled === undefined)
  const workflows = new Map<string, readonly string[]>()
  for (const { id, workflow, source } of enabled)
    for (const name of new Set([textOf(workflow["summary"]) ?? id, source ?? id]))
      workflows.set(name, [...(workflows.get(name) ?? []), id])
  const operations = new Map(
    enabled.flatMap(({ workflow }) =>
      allSteps(workflow).flatMap((step) => {
        const id = textOf(get(step, "stepId")) ?? ""
        return get(step, LOAD, "disabled") === undefined && get(step, "operationPath") !== undefined
          ? [[textOf(get(step, "description")) ?? id, [id]] as const]
          : []
      }),
    ),
  )
  const when = listOf(stop["when"]).flatMap((condition) => {
    const own = fieldsOf(condition)
    const known = (key: string, names: ReadonlyMap<string, readonly string[]>) =>
      listOf(own[key]).flatMap((name): ReadonlyArray<string | undefined> => names.get(String(name)) ?? [undefined])
    const [flows, steps] = [known("workflows", workflows), known("operations", operations)]
    if ([...flows, ...steps].includes(undefined)) {
      lose(textOf(own["label"]) ?? [...listOf(own["workflows"]), ...listOf(own["operations"])].join(", "))
      return []
    }
    return [
      {
        ...own,
        ...(flows.length === 0 ? {} : { workflows: flows }),
        ...(steps.length === 0 ? {} : { operations: steps }),
      },
    ]
  })
  return when.length === 0 ? {} : { stop: { ...stop, when } }
}

/** `hosts`, `dns`, `allowHosts` и `environments` исходника, приведённые к именам сценария. */
function documentFields(plan: Plan, lowered: Lowered, runs: readonly string[]): Json {
  const own = new Set(lowered.sources.map(({ server }) => server.replace(/^[a-z]+:\/\//iu, "")))
  const { allowHosts, ...rest } = plan.document ?? {}
  const foreign = listOf(allowHosts).filter((host) => !own.has(String(host)))
  const environments = Object.fromEntries(
    Object.entries(plan.environments ?? {}).flatMap(([name, { servers, profile, secrets = {} }]) => {
      const targets = Object.fromEntries(
        lowered.sources.flatMap((source) =>
          servers[source.server] === undefined ? [] : [[source.name, servers[source.server]] as const],
        ),
      )
      const used = Object.fromEntries(Object.entries(secrets).filter(([secret]) => lowered.secrets.includes(secret)))
      return Object.keys(targets).length === 0
        ? []
        : [
            [
              name,
              {
                targets,
                ...(profile === undefined || !runs.includes(profile) ? {} : { profile }),
                ...(Object.keys(used).length === 0 ? {} : { secrets: used }),
              },
            ],
          ]
    }),
  )
  return {
    ...rest,
    ...(foreign.length === 0 ? {} : { allowHosts: foreign }),
    ...(Object.keys(environments).length === 0 ? {} : { environments }),
  }
}

/** Блок `x-capacitylab-load` документа. */
function loadBlock(plan: Plan, lowered: Lowered, lose: (condition: string) => void): Json {
  const load = plan.load ?? NO_LOAD
  // Подготовка и уборка вне смеси; выключенная подготовкой быть не может и остаётся в смеси.
  const mixed = lowered.workflows.filter(({ id }) => id !== lowered.setup && id !== lowered.teardown)
  const named = <A>(of: (workflow: Lowered["workflows"][number]) => A, keep: (value: A) => boolean) =>
    Object.fromEntries(
      lowered.workflows.map((workflow) => [workflow.id, of(workflow)] as const).filter(([, value]) => keep(value)),
    )
  const inputs = named(
    ({ inputs }) => inputs,
    (value) => Object.keys(value).length > 0,
  )
  const checks = named(
    ({ checks }) => checks,
    (value) => Object.keys(value).length > 0,
  )
  const slo = sloOf(plan)
  const limits = Object.fromEntries(
    lowered.workflows.flatMap(({ id, maxSeconds }) =>
      maxSeconds === undefined ? [] : [[id, { maxDurationSeconds: maxSeconds }]],
    ),
  )
  return {
    schema: "capacitylab.workload-arazzo/1",
    model: load.model,
    mix: Object.fromEntries(mixed.map(({ id, weight }) => [id, weight])),
    ...(lowered.setup === undefined ? {} : { setup: lowered.setup }),
    ...(lowered.teardown === undefined ? {} : { teardown: lowered.teardown }),
    objective: { kind: "none" },
    units: Object.fromEntries(mixed.map(({ id }) => [id, { one: label(id), many: label(id) }])),
    correlation: {
      loadRunIdHeader: "x-capacitylab-load-run-id",
      profile: "capacitylab_target_telemetry",
      traceContext: "w3c",
    },
    ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
    ...(lowered.secrets.length === 0 ? {} : { secrets: lowered.secrets }),
    ...(Object.keys(checks).length === 0 ? {} : { checks }),
    ...(slo === undefined ? {} : { slo }),
    ...(Object.keys(limits).length === 0 ? {} : { execution: { limits } }),
    ...(plan.stop === undefined ? {} : namedStop(plan.stop, lowered, lose)),
    ...documentFields(plan, lowered, Object.keys(load.runs)),
    ...(Object.keys(load.runs).length === 0 ? {} : { runs: load.runs }),
  }
}

/** Источник без адреса называется файлом описания, как в `init`. */
const arazzoDocument = (plan: Plan, lowered: Lowered, lose: (condition: string) => void): Json => ({
  arazzo: "1.1.0",
  info: { title: [...plan.title].slice(0, 240).join("") || "imported scenario", version: "1" },
  sourceDescriptions: lowered.sources.map(({ name, server }) => ({
    name,
    url: server === "" ? "./openapi.yaml" : server,
    type: "openapi",
  })),
  workflows: lowered.workflows.map(({ workflow }) => workflow),
  [LOAD]: loadBlock(plan, lowered, lose),
})

const workflowDigest = (workflow: unknown) => sha256(workflow).replace("sha256:", "").slice(0, 16)
/** Строка README о workflow: по ней повторный импорт узнаёт ручные правки. */
const IMPORT_MARK = /^<!-- imported ([A-Za-z0-9_-]+) ([0-9a-f]{16}) -->$/gmu

const sourceLine = (source: ImportReport["source"]) =>
  source.files.map(({ name, sha256: hash }) => `\`${name.replaceAll("`", "'")}\` (sha256 ${hash})`).join(", ")

function readmeText(front: Json, prose: string): string {
  return `---\n${yamlText(front)}---\n${prose}`
}

const dataFiles = (plan: Plan) => ({
  manifest: {
    ...Object.fromEntries(Object.entries(plan.tables).map(([name, table]) => [name, tablePath(name, table)])),
    ...Object.fromEntries(
      Object.entries(plan.files)
        .filter(([, { schema }]) => schema?.imported !== true)
        .map(([name, { filename, contentType, schema }]) => [
          name,
          schema?.path ?? { path: `data/${binaryPath(name, filename)}`, filename, contentType },
        ]),
    ),
  },
  contents: {
    ...Object.fromEntries(
      Object.entries(plan.tables).map(([name, table]) => [tablePath(name, table), tableText(name, table)]),
    ),
    ...Object.fromEntries(
      Object.entries(plan.files).map(([name, { filename, bytes, schema }]) => [
        schema?.path ?? `data/${binaryPath(name, filename)}`,
        bytes,
      ]),
    ),
  } as FolderFiles,
})

/** Расширение двоичного файла сохраняется, но таблицей файл стать не должен. */
function binaryPath(name: string, filename: string): string {
  const extension = /\.([A-Za-z0-9]{1,10})$/u.exec(filename)?.[1]?.toLowerCase() ?? "bin"
  return `${name}.${extension}`
}

function checkDataCount(count: number): void {
  if (count > loadFolderBounds.dataFiles)
    refuse("too_many_tables", `${count} data files, at most ${loadFolderBounds.dataFiles}: choose fewer scenarios`)
}

/** Новая папка. Даты в README нет: повторный импорт того же файла даёт ту же папку побайтно. */
export function folderFiles(
  plan: Plan,
  lowered: Lowered,
  source: ImportReport["source"],
  report: Reporter,
): FolderFiles {
  const { manifest, contents } = dataFiles(plan)
  checkDataCount(Object.keys(manifest).length)
  const host = lowered.sources[0]?.server.replace(/^[a-z]+:\/\//iu, "")
  const document = arazzoDocument(plan, lowered, lostStop(plan, report))
  const text = `${SCHEMA_LINE}${yamlText(document)}`
  if (text.length > loadFolderBounds.arazzoCharacters)
    refuse(
      "scenario_too_large",
      `The scenario takes ${text.length} characters, at most ${loadFolderBounds.arazzoCharacters}: import less`,
    )
  const front = {
    capacitylab: "load-folder/1",
    application: (host || plan.title || "imported").replace(/[\r\n]+/gu, " ").slice(0, 253),
    arazzo: ARAZZO_FILE,
    openapi: plan.description === undefined ? { kind: "none" } : { kind: "path", path: plan.description },
    data: manifest,
    secrets: lowered.secrets,
    ...(lowered.hasDisabled ? { minCli: DISABLED_MIN_CLI } : {}),
  }
  return {
    "README.md": readmeText(front, `\n${importNote(lowered, source)}`),
    [ARAZZO_FILE]: text,
    ...contents,
  }
}

const sourceNote = (source: ImportReport["source"]) =>
  `Imported by \`capacitylab-load import\` (${source.format}) from ${sourceLine(source)}.
Expected statuses, pauses, weights and data are those of the source: read the import report before the first run.
`
const importNote = (lowered: Lowered, source: ImportReport["source"]) =>
  `${sourceNote(source)}
${lowered.workflows.map(({ id, workflow }) => `<!-- imported ${id} ${workflowDigest(workflow)} -->\n`).join("")}`

// ---- Добавление в существующую папку ----

export type ExistingFolder = Readonly<{ readme: string; arazzoFile: string; arazzo: string }>

const parseExisting = (text: string, file: string): Document => {
  const document = parseDocument(text, { prettyErrors: false })
  if (document.errors.length > 0 || !isMap(document.contents))
    refuse("merge_unreadable", `${file} of the existing folder is not valid YAML: fix it or use --force`)
  return document
}

/** Разбор README существующей папки: шапка и текст. */
export function splitExisting(readme: string): Readonly<{ front: string; prose: string }> {
  const match = /^---\r?\n([\s\S]*?)\n---\r?\n([\s\S]*)$/u.exec(readme)
  if (match === null) refuse("merge_unreadable", "README.md of the existing folder has no front matter")
  return { front: match![1]!, prose: match![2]! }
}

/** Имена, занятые в папке, кроме тех workflow, которые импорт заменяет. */
export function reservedNames(existing: ExistingFolder, replaced: ReadonlySet<string>): Reserved {
  const document: unknown = parseExisting(existing.arazzo, existing.arazzoFile).toJS({ maxAliasCount: 0 })
  const steps = listOf(get(document, "workflows"))
    .filter((workflow) => !replaced.has(textOf(get(workflow, "workflowId")) ?? ""))
    .flatMap(allSteps)
  const texts = (key: string) => steps.flatMap((step) => textOf(get(step, key)) ?? [])
  return {
    steps: texts("stepId"),
    // Без описания операцию называет имя шага.
    titles: steps.flatMap((step) => textOf(get(step, "description")) ?? textOf(get(step, "stepId")) ?? []),
    sources: listOf(get(document, "sourceDescriptions")).flatMap((source) => {
      const name = textOf(get(source, "name"))
      return name === undefined ? [] : [{ name, server: textOf(get(source, "url")) ?? "" }]
    }),
  }
}

/** Папка с добавленными workflow: чужие части, комментарии и профили остаются. */
export function mergedFiles(
  existing: ExistingFolder,
  plan: Plan,
  lowered: Lowered,
  source: ImportReport["source"],
  report: Reporter,
): FolderFiles {
  const { front, prose } = splitExisting(existing.readme)
  const readme = parseExisting(front, "README.md")
  const document = parseExisting(existing.arazzo, existing.arazzoFile)
  const added = arazzoDocument(plan, lowered, lostStop(plan, report))
  const before = fieldsOf(document.toJS({ maxAliasCount: 0 }))
  const marks = new Map([...prose.matchAll(IMPORT_MARK)].map((match) => [match[1]!, match[2]!]))
  const set = (path: readonly (string | number)[], value: unknown) =>
    document.setIn(path, document.createNode(value, { aliasDuplicateObjects: false }))

  const names = new Set(listOf(before["sourceDescriptions"]).map((item) => textOf(get(item, "name"))))
  for (const item of added["sourceDescriptions"] as Json[])
    if (!names.has(item["name"] as string))
      set(["sourceDescriptions", names.size], (names.add(item["name"] as string), item))

  const ids = listOf(before["workflows"]).map((workflow) => textOf(get(workflow, "workflowId")) ?? "")
  let next = ids.length
  for (const { id, workflow } of lowered.workflows) {
    const at = ids.indexOf(id)
    if (at === -1) {
      set(["workflows", next++], workflow)
      continue
    }
    const current = get(before, "workflows", at)
    if (marks.get(id) !== workflowDigest(current) && workflowDigest(current) !== workflowDigest(workflow))
      report.add({
        code: "merged_over_edit",
        level: "changed",
        origin: { file: source.files[0]!.name, pointer: "" },
        element: `workflow ${id}`,
        reason: "the workflow in LOAD/ was edited after the import, and the edit is replaced",
        action: "compare with the previous version in git and put the edits back",
        ask: true,
      })
    set(["workflows", at], workflow)
  }

  const block = fieldsOf(added[LOAD])
  const old = fieldsOf(before[LOAD])
  const drop = (key: string, id: string) => document.hasIn([LOAD, key, id]) && document.deleteIn([LOAD, key, id])
  for (const role of ["setup", "teardown"] as const) {
    const id = textOf(block[role])
    if (id === undefined) continue
    if (old[role] !== undefined && old[role] !== id)
      refuse(
        "merge_conflict",
        `The folder already has a ${role} workflow (${textOf(old[role])}): import into another folder`,
      )
    set([LOAD, role], id)
  }
  for (const key of ["mix", "units", "inputs", "checks"]) {
    for (const { id } of lowered.workflows) drop(key, id)
    for (const [id, value] of Object.entries(fieldsOf(block[key]))) {
      if (!document.hasIn([LOAD, key])) set([LOAD, key], {})
      set([LOAD, key, id], value)
    }
  }
  for (const { id } of lowered.workflows) {
    const path = [LOAD, "execution", "limits", id]
    const value = get(block, "execution", "limits", id)
    if (value === undefined) document.hasIn(path) && document.deleteIn(path)
    else set(path, value)
  }
  // Поля документа, которых в папке ещё нет; своё значение пользователя остаётся.
  for (const [key, value] of Object.entries(documentFields(plan, lowered, Object.keys(plan.load?.runs ?? {})))) {
    if (Array.isArray(value)) set([LOAD, key], [...new Set([...listOf(old[key]), ...value])])
    else
      for (const [name, item] of Object.entries(fieldsOf(value)))
        if (get(old, key, name) === undefined) {
          if (!document.hasIn([LOAD, key])) set([LOAD, key], {})
          set([LOAD, key, name], item)
        }
  }
  // Профили пользователя сильнее исходника: добавляются только новые имена, и только если нагрузка в нём была.
  if (plan.load !== undefined)
    for (const [name, profile] of Object.entries(plan.load.runs))
      if (get(old, "runs", name) === undefined) {
        if (!document.hasIn([LOAD, "runs"])) set([LOAD, "runs"], {})
        set([LOAD, "runs", name], profile)
      }
  const merged = document.toJS({ maxAliasCount: 0 }) as Fields
  const secrets = [...new Set(secretNames(get(merged, LOAD, "inputs")))].sort()
  if (secrets.length === 0) document.deleteIn([LOAD, "secrets"])
  else set([LOAD, "secrets"], secrets)

  const { manifest, contents } = dataFiles(plan)
  const manifestNow = fieldsOf(fieldsOf(readme.toJS({ maxAliasCount: 0 }))["data"])
  checkDataCount(new Set([...Object.keys(manifestNow), ...Object.keys(manifest)]).size)
  for (const [name, reference] of Object.entries(manifest)) {
    if (!readme.hasIn(["data"])) readme.setIn(["data"], readme.createNode({}))
    readme.setIn(["data", name], readme.createNode(reference))
  }
  // Секрет телеметрии стоит только в README: чужие имена остаются.
  const wereBound = new Set(secretNames(old["inputs"]))
  const kept = listOf(fieldsOf(readme.toJS({ maxAliasCount: 0 }))["secrets"]).flatMap((name) => textOf(name) ?? [])
  readme.setIn(
    ["secrets"],
    readme.createNode([...new Set([...kept.filter((name) => !wereBound.has(name)), ...secrets])].sort()),
  )
  if (lowered.hasDisabled && !readme.hasIn(["minCli"])) readme.setIn(["minCli"], DISABLED_MIN_CLI)
  const fresh = new Set(lowered.workflows.map(({ id }) => id))
  const keptProse = prose
    .replace(sourceNote(source), "")
    .replace(IMPORT_MARK, (line, id: string) => (fresh.has(id) ? "" : line))
    .replace(/\n{3,}/gu, "\n\n")
  const options = { lineWidth: 0 }
  return {
    "README.md": `---\n${readme.toString(options)}---\n${keptProse.replace(/\s*$/u, "\n")}\n${importNote(lowered, source)}`,
    [existing.arazzoFile]: document.toString(options),
    ...contents,
  }
}

function secretNames(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(secretNames)
  if (!isFields(value)) return []
  if (value["kind"] === "secret" && typeof value["name"] === "string") return [value["name"]]
  return Object.values(value).flatMap(secretNames)
}
