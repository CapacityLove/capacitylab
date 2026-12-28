import { type FolderApdex, folderApdex } from "./apdex.js"
import type { Samples } from "../shared/program/samples.js"
import { canonicalJson } from "./contracts/canonical-json.js"
import { type MergedArazzo, mergeArazzo } from "./arazzo/merge.js"
import {
  type FolderInputs,
  type ResolvedVariable,
  type VariableSource,
  didYouMean,
  resolveVariables,
  substituteVariables,
  variablesSchema,
} from "./variables.js"
import {
  type DataTableFields,
  type TableRow,
  compressionOf,
  decodeTable,
  externalIssue,
  tableFormat,
} from "./contracts/data-table.js"
import type { PlanDataFile } from "../shared/program/data-file.js"
import { pointerKey } from "../shared/program/ids.js"
import { readExternalTable } from "./external-table.js"
import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { basename, join, posix, relative, resolve } from "node:path"
import { Buffer } from "node:buffer"
import { Predicate, Result, Schema } from "effect"
import { isNode, LineCounter, parse as parseYaml, parseDocument } from "yaml"
import {
  LOAD_FOLDER_DIRECTORY,
  LOAD_FOLDER_README,
  LOAD_FOLDER_RESULTS_PREFIX,
  binaryByteLength,
  canonicalLoadFolderData,
  canonicalTable,
  binaryFilename,
  beforeCommandSchema,
  type FolderCommand,
  folderCommand,
  decodeSitemap,
  isCommandTable,
  isSitemap,
  sitemapCommand,
  fileSetPaths,
  type FileSetReference,
  isBinaryReference,
  isFileSet,
  decodeStrictResult,
  decodeWorkloadInput,
  loadFolderBounds,
  loadFolderDataPath,
  secretColumns,
  loadFolderDigest,
  loadFolderManifestSchema,
  roleWorkflows,
  schemaRefusalIssues,
  workloadSecretNames,
  type LoadFolderFile,
  type LoadFolderManifest,
  type LoadFolderRefusal,
  type WorkloadDataFile,
  type WorkloadDigest,
  type WorkloadInput,
} from "./contracts/index.js"
import { commandKey } from "./prepare-command.js"
import { typeOfFile } from "./import/url.js"
import { CODE_DOCS, docsOf, type Issue } from "./errors.js"
import { arazzoForm, importArazzo, issuesInDocument } from "./arazzo/arazzo-import.js"
import { openApiLink, withOperationPaths, type OpenApiLink } from "./arazzo/openapi-link.js"
import { DISABLED_MIN_CLI, withoutDisabled, type DisabledPart } from "./arazzo/disabled.js"
import { CLI_VERSION, compareVersions, UPDATE_COMMAND } from "./version.js"
import type { PlanSettings } from "./arazzo/load-settings.js"
import {
  PROTO_DIRECTORY,
  isSchemaPath,
  protoFileBounds,
  readProtoSchema,
  schemaTooLarge,
  type ProtoSchema,
  type ProtobufTypes,
} from "./protobuf-schema.js"
import { inlineQueries } from "./arazzo/query-files.js"
import { isGraphqlPath, writeGraphqlBodies } from "./arazzo/graphql-step.js"
import { writeSocketioSteps } from "./arazzo/socketio-step.js"
import { writeSoapBodies } from "./arazzo/soap-step.js"
import { awsStep, pubsubStep } from "./arazzo/aws-step.js"
import { writeCloudSteps } from "./arazzo/cloud-text.js"
import { mcpToolsNames, mcpWarnings, writeMcpSteps } from "./arazzo/mcp-step.js"
import { readMcpTools } from "./mcp/tools-file.js"
import { s3Step } from "./arazzo/s3-step.js"
import { certificateFiles, embedCertificates } from "./certificates.js"
import { openApiSource, schemaReferences, type AnswerSchemaSources } from "./answer-schemas.js"
import { parseStopBlock, stopScopeOf, type StopConditions } from "./stop.js"
import { parseRunProfiles, type RunProfile } from "./profiles.js"
import { searchFromRefusal } from "./search.js"
import { searchShareRefusal, searchStopConditions, streamTimeoutSecondsFor } from "./spec.js"
import {
  MACHINES_AND_REGIONS,
  parseMachines,
  parseMachineSize,
  parseRegion,
  parseRegions,
  REGION_AND_REGIONS,
  type RegionWeights,
} from "./region.js"
import { parseServerMetrics, type ServerMetricsSpec } from "./server-metrics.js"
import { parseTelemetry, type TelemetrySpec } from "./telemetry.js"
import { get, listOf, textOf } from "./import/limits.js"
import { ERROR_SNIPPET_CHARS } from "./errors.js"
import { type Environment, parseEnvironments, pickEnvironment } from "./environments.js"
import { DEMO_ORIGIN } from "../shared/demo.js"
import { parsePreview } from "./preview.js"
import { parseLint, type LintOff } from "./lint/codes.js"
import { ReportLinks } from "../shared/analysis/links.js"

export type BinaryFixture = Readonly<{
  format: "binary"
  filename: string
  contentType: string
  content: string
  bytes: number
}>

/** `chosen`: the folder did not ask, the table is too large for the plan. */
export type ExternalData = Readonly<{ file: string; plan: PlanDataFile; chosen: boolean }>

export type ParsedLoadFolder = Readonly<{
  /** `$vars` with their values and where each came from. */
  variables: readonly ResolvedVariable[]
  dir: string
  manifest: LoadFolderManifest
  prose: string
  arazzoPath: string
  sourceNames: readonly string[]
  /** Sources whose url is the training shop: they need no --target. */
  demoSources: readonly string[]
  /** What `check` says of the steps of MCP. */
  mcpWarnings: readonly string[]
  /** The environment `--env` picked; the names of all of them. */
  environment?: Environment
  environmentNames: readonly string[]
  workload: WorkloadInput
  parsedData: Readonly<Record<string, readonly TableRow[]>>
  /** Tables outside the plan: the file on this machine and what the plan says of it. */
  externalData: Readonly<Record<string, ExternalData>>
  binaryFiles: Readonly<Record<string, BinaryFixture>>
  secretNames: readonly string[]
  digest: WorkloadDigest
  /** `x-capacitylab-load.stop`, resolved against the document's workflows and operations. */
  stop?: StopConditions
  /** `x-capacitylab-load.runs`: named run profiles (`run --profile <name>`). */
  profiles?: Readonly<Record<string, RunProfile>>
  /** `x-capacitylab-load.region`: where a cloud run's load comes from. */
  region?: string
  /** `x-capacitylab-load.regions`: several regions with weights instead of one. */
  regions?: RegionWeights
  /** `x-capacitylab-load.machines`: how many machines of one region share the load. */
  machines?: number
  /** `x-capacitylab-load.machineSize`: CPUs of a generator machine. */
  machineSize?: 1 | 2 | 4
  /** `x-capacitylab-load.allowOverlap`: explicitly allow overlapping another active run on the same host. */
  allowOverlap?: boolean
  /** `x-capacitylab-load.detail`: a local run also writes the file of details. */
  detail?: boolean
  /** `x-capacitylab-load.samples`: a local run also writes every request to a file. */
  samples?: Samples
  /** `x-capacitylab-load.apdex` of the document and its steps. */
  apdex?: FolderApdex
  /** `x-capacitylab-load.telemetry`: live OTLP export of a run to the client's receiver. */
  telemetry?: TelemetrySpec
  /** `x-capacitylab-load.serverMetrics`: queries to the client's Prometheus over the time of the run. */
  serverMetrics?: ServerMetricsSpec
  /** The OpenAPI description README.md names; read when the scenario or `check` needs it. */
  openapi?: OpenApiLink
  /** `x-capacitylab-load.preview`: capabilities whose changing format the author agrees to. */
  preview: readonly string[]
  /** `x-capacitylab-load.lint`: advice of `check` turned off, code → reason. */
  lint?: LintOff
  /** `x-capacitylab-load.links`: templates of the report's links. */
  links?: ReportLinks
  /** The `url` of every source, in the order of the document. */
  sourceUrls: readonly string[]
  /** `x-capacitylab-load` settings of the document, sources and workflows as plan fields; steps carry their own. */
  settings: PlanSettings
  /** Protobuf types the steps use, by the name of the schema in `data`. */
  protobuf?: Readonly<Record<string, ProtobufTypes>>
  /** Выключенные шаги и workflow (`x-capacitylab-load.disabled`): в `workload` их нет. */
  disabled: readonly DisabledPart[]
  /** What the import computed, for `check` to print. */
  notes: readonly string[]
  /** Programs of the tables and of the chosen profile, as written. */
  commands: readonly FolderCommand[]
  /** Names of environment variables with secrets, which those programs do not get. */
  commandSecrets: readonly string[]
}>

/** Описание API в репозитории: читается целиком, в план идут только нужные ответы. */
const MAX_OPENAPI_BYTES = 32 * 2 ** 20

const refuse = (code: LoadFolderRefusal["code"], pointer: string, message: string): LoadFolderRefusal =>
  ({ code, issues: [{ pointer, message }] }) as LoadFolderRefusal

const workloadInvalid = (pointer: string, message: string): LoadFolderRefusal =>
  refuse("workload_invalid", pointer, message)

/** `measure` that leaves nothing to report, or levels that disagree: the engine keeps the numbers by operation. */
function measureRefusals(workload: ParsedLoadFolder["workload"], at: string) {
  const roles = roleWorkflows(workload)
  const steps = workload.businessOperations.filter(({ id }) => !roles.has(id)).flatMap(({ steps }) => steps)
  if (steps.length > 0 && steps.every(({ measure }) => measure === "off"))
    return [
      {
        pointer: `${at}/workflows`,
        message: "Every step has measure: off or asks a helper: leave at least one step to measure",
      },
    ]
  return [...Map.groupBy(steps, ({ operationId }) => operationId)].flatMap(([operation, uses]) => {
    const levels = [...new Set(uses.map(({ measure }) => measure ?? "default").filter((level) => level !== "off"))]
    return levels.length < 2
      ? []
      : [
          {
            pointer: `${at}/workflows`,
            message: `Steps of the operation "${operation}" have measure ${levels.join(" and ")}: an operation has one set of numbers. Give the steps the same level or different names`,
          },
        ]
  })
}

function invalidIssues(issues: readonly { readonly pointer: string; readonly message: string }[]): LoadFolderRefusal {
  const [first, ...rest] = issues
  return first === undefined
    ? workloadInvalid("/LOAD", "The folder is invalid")
    : ({ code: "workload_invalid", issues: [first, ...rest] } as LoadFolderRefusal)
}

// Библиотека `yaml`, а не effect/encoding Yaml: тот разворачивает алиасы (YAML-бомба из девяти строк даёт
// структуру на миллиард элементов), а здесь алиасы запрещены (`maxAliasCount: 0`). Проверено 2026-12-11, effect 4.2.0.
function parseYamlStrict(text: string): Result.Result<unknown, string> {
  try {
    return Result.succeed(
      parseYaml(text, {
        schema: "core",
        uniqueKeys: true,
        maxAliasCount: 0,
        prettyErrors: false,
      }),
    )
  } catch (error) {
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : ""
    return Result.fail(`Not valid YAML/JSON: ${message.slice(0, ERROR_SNIPPET_CHARS)}`)
  }
}

function splitReadme(text: string): Result.Result<Readonly<{ front: string; prose: string }>, string> {
  const normalized = text.replaceAll("\r\n", "\n")
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(normalized)
  return match === null
    ? Result.fail("README.md must start with YAML front matter between --- lines")
    : Result.succeed({ front: match[1] ?? "", prose: match[2] ?? "" })
}

function walkFiles(rootDir: string, currentDir = rootDir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      const rel = relative(rootDir, full).replaceAll("\\", "/")
      if (rel === "results" || rel.startsWith("results/")) continue
      out.push(...walkFiles(rootDir, full))
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out.sort()
}

/** Чем папку прочитать и откуда она порождена — не сценарий: `minCli` и `generatedFrom` в digest не входят. */
const withoutMinCli = (front: string) =>
  front
    .replace(/^generatedFrom:.*(?:\n[ \t]+.*)*\n?/mu, "")
    .split("\n")
    .filter((line) => !line.startsWith("minCli:"))
    .join("\n")

/** Read and validate a LOAD/ folder from disk using the canonical Arazzo & data contracts. */
export function readLoadFolder(
  dirPath: string,
  inputs?: FolderInputs,
): Result.Result<ParsedLoadFolder, LoadFolderRefusal> {
  return Result.mapError(
    readOwnFiles(dirPath, inputs),
    (refusal) =>
      ("issues" in refusal
        ? { ...refusal, issues: refusal.issues.map((issue) => withLine(dirPath, issue)) }
        : refusal) as LoadFolderRefusal,
  )
}

/** A field that is not there has no place of its own: the line is of the object that lacks it. */
function withLine<Issue extends Readonly<{ pointer: string; message: string }>>(dirPath: string, issue: Issue): Issue {
  const place = /^\/LOAD\/(.+?\.ya?ml)(\/.*)$/u.exec(issue.pointer)
  if (place === null) return issue
  const text = Result.try(() => readFileSync(join(dirPath, place[1]!), "utf8"))
  if (Result.isFailure(text)) return issue
  const lines = new LineCounter()
  const document = parseDocument(text.success, { lineCounter: lines })
  let line: number | undefined
  for (let path = place[2]!.slice(1).split("/").map(pointerKey); path.length > 0; path = path.slice(0, -1)) {
    const node = document.getIn(path, true)
    if (!isNode(node)) continue
    if (node.range) line ??= lines.linePos(node.range[0]).line
    // Папка из кода: место шага и сценария в нём стоит комментарием.
    const code = /^ (\S+:\d+)$/u.exec(node.commentBefore ?? "")?.[1]
    if (code !== undefined) return { ...issue, message: `${issue.message} (${code})` }
  }
  if (line !== undefined && issue.message.startsWith("Missing key"))
    return { ...issue, message: `${issue.message} (line ${line})` }
  return issue
}

/** A refusal of a scenario in several files names its own file. */
function readOwnFiles(
  dirPath: string,
  inputs: FolderInputs | undefined,
): Result.Result<ParsedLoadFolder, LoadFolderRefusal> {
  let merged: MergedArazzo | undefined
  const read = readFolder(dirPath, inputs, (value) => (merged = value))
  if (merged === undefined || Result.isSuccess(read) || !("issues" in read.failure)) return read
  // Ошибка склеенного документа — в своём файле.
  const { main, origin } = merged
  const whole = `/${LOAD_FOLDER_DIRECTORY}/${main}`
  const own = (pointer: string) => {
    const [, mark, rest] = pointer.startsWith(whole) ? (/^(#?)(\/.*)$/su.exec(pointer.slice(whole.length)) ?? []) : []
    if (rest === undefined) return pointer
    const place = origin(rest)
    return `/${LOAD_FOLDER_DIRECTORY}/${place.path}${mark}${place.pointer}`
  }
  return Result.fail({
    ...read.failure,
    issues: read.failure.issues.map((issue) => ({ ...issue, pointer: own(issue.pointer) })),
  } as unknown as LoadFolderRefusal)
}

function readFolder(
  dirPath: string,
  inputs: FolderInputs | undefined,
  onMerged: (merged: MergedArazzo) => void,
): Result.Result<ParsedLoadFolder, LoadFolderRefusal> {
  const resolvedDir = resolve(dirPath)
  let stats
  try {
    stats = statSync(resolvedDir)
  } catch {
    return Result.fail(refuse("load_folder_file_missing", "/LOAD", `Directory does not exist: ${resolvedDir}`))
  }
  if (!stats.isDirectory()) {
    return Result.fail(refuse("load_folder_file_missing", "/LOAD", `Not a directory: ${resolvedDir}`))
  }

  const allFiles = walkFiles(resolvedDir)
  const isProto = (full: string) => isSchemaPath(relative(resolvedDir, full))
  const protoFiles = allFiles.filter(isProto)
  const diskFiles = allFiles.filter((full) => !isProto(full))
  // Файлы наборов считаются отдельно, когда манифест назовёт их маски.
  if (diskFiles.length > loadFolderBounds.files + loadFolderBounds.setFiles) {
    return Result.fail(
      workloadInvalid("/LOAD", `Folder has ${diskFiles.length} files; limit is ${loadFolderBounds.files}`),
    )
  }
  if (
    protoFiles.length > protoFileBounds.files ||
    protoFiles.reduce((total, full) => total + statSync(full).size, 0) > protoFileBounds.totalBytes
  )
    return Result.fail(
      workloadInvalid(
        "/LOAD/data",
        `Protobuf schemas are at most ${protoFileBounds.files} files and ${protoFileBounds.totalBytes / 2 ** 20} MiB together`,
      ),
    )

  const rawByPath = new Map<string, Buffer>()
  const largeFiles = new Map<string, string>()
  for (const full of allFiles) {
    const rel = relative(resolvedDir, full).replaceAll("\\", "/")
    const folderPath = `${LOAD_FOLDER_DIRECTORY}/${rel}`
    if (folderPath.startsWith(LOAD_FOLDER_RESULTS_PREFIX)) continue
    // A table outside the plan may take a gigabyte: `readExternalTable` reads it in pieces.
    if (
      folderPath.startsWith(`${LOAD_FOLDER_DIRECTORY}/data/`) &&
      statSync(full).size > loadFolderBounds.binaryTotalBytes
    )
      largeFiles.set(folderPath, full)
    else rawByPath.set(folderPath, readFileSync(full))
  }

  // 1. Parse LOAD/README.md manifest
  const readmeBuf = rawByPath.get(LOAD_FOLDER_README)
  if (readmeBuf === undefined) {
    return Result.fail(refuse("load_folder_file_missing", "/LOAD/README.md", "The folder has no README.md"))
  }
  const split = splitReadme(readmeBuf.toString("utf8"))
  if (Result.isFailure(split)) {
    return Result.fail(workloadInvalid("/LOAD/README.md", split.failure))
  }
  if (split.success.prose.length > loadFolderBounds.readmeCharacters) {
    return Result.fail(
      workloadInvalid("/LOAD/README.md", `README prose exceeds ${loadFolderBounds.readmeCharacters} characters`),
    )
  }
  const frontParsed = parseYamlStrict(split.success.front)
  if (Result.isFailure(frontParsed)) {
    return Result.fail(workloadInvalid("/LOAD/README.md#front-matter", frontParsed.failure))
  }
  const declared = decodeStrictResult(
    variablesSchema,
    (Predicate.isObject(frontParsed.success) ? frontParsed.success["variables"] : undefined) ?? {},
  )
  if (Result.isFailure(declared))
    return Result.fail(
      invalidIssues(
        schemaRefusalIssues(declared.failure).map(({ pointer, message }) => ({
          pointer: `/LOAD/README.md#front-matter/variables${pointer}`,
          message,
        })),
      ),
    )
  const parameterised = Object.keys(declared.success).length > 0
  /** Документ, где есть `runs`: единственный файл или главный из списка. */
  const documentOf = (paths: unknown) =>
    (Array.isArray(paths) ? paths : [paths])
      .flatMap((path) => {
        const bytes = typeof path === "string" ? rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${path}`) : undefined
        return bytes === undefined ? [] : [Result.getOrUndefined(parseYamlStrict(bytes.toString("utf8")))]
      })
      .toSorted((left, right) => Number(hasRuns(right)) - Number(hasRuns(left)))[0]
  const frontOf = (key: string) =>
    Predicate.isObject(frontParsed.success) ? (frontParsed.success as Record<string, unknown>)[key] : undefined
  const environments = environmentsOf(documentOf(frontOf("arazzo")), {
    data: Predicate.isObject(frontOf("data")) ? (frontOf("data") as Record<string, unknown>) : {},
    variables: Object.keys(declared.success),
    secrets: Array.isArray(frontOf("secrets")) ? (frontOf("secrets") as unknown[]).map(String) : [],
  })
  const environmentsAt = `/${LOAD_FOLDER_DIRECTORY}/${String([frontOf("arazzo")].flat()[0])}/x-capacitylab-load/environments`
  if (Result.isFailure(environments))
    return Result.fail(
      invalidIssues(environments.failure.map((issue) => ({ ...issue, pointer: `${environmentsAt}${issue.pointer}` }))),
    )
  const picked = inputs?.env === undefined ? undefined : pickEnvironment(inputs.env, environments.success)
  if (picked !== undefined && Result.isFailure(picked))
    return Result.fail(invalidIssues([{ pointer: environmentsAt, message: picked.failure }]))
  const environment = picked?.success
  const profileName = inputs?.profile ?? environment?.profile
  const tables = {
    ...Object.fromEntries(
      Object.entries(environment?.data ?? {}).map(([name, path]) => [name, join(resolvedDir, path)]),
    ),
    ...inputs?.tables,
  }
  const asked = commandsOf(
    frontParsed.success,
    documentOf(frontOf("arazzo")),
    profileName,
    new Set(Object.keys(tables)),
  )
  if (Result.isFailure(asked)) return Result.fail(invalidIssues(asked.failure))
  const { commands } = asked.success
  const notAllowed = () =>
    Result.fail({
      code: "commands_not_allowed" as const,
      issues: commands.map(({ kind, name }) => ({
        pointer:
          kind === "data"
            ? `/LOAD/README.md#front-matter/data/${name}`
            : `/LOAD/x-capacitylab-load/runs/${name}/${kind}`,
        message: "is made by a program, and this command does not start programs",
      })),
      application: String(frontOf("application")),
      commands,
      secrets: commandSecrets,
    })
  // Имена, под которыми значения секретов лежат в окружении: команде они не нужны.
  const commandSecrets = [
    ...listOf(frontOf("secrets")).map(String),
    ...environments.success.flatMap((one) => Object.values(one.secrets)),
  ]
  if (commands.some(({ vars }) => vars === true) && inputs?.prepared?.vars === undefined) return notAllowed()
  const variables = resolveVariables(declared.success, [
    ...(inputs?.flags ?? []),
    ...(inputs?.prepared?.vars === undefined ? [] : [{ source: "before", values: inputs.prepared.vars }]),
    ...(profileName === undefined || !parameterised
      ? []
      : [profileVariables(documentOf((frontParsed.success as Record<string, unknown>)["arazzo"]), profileName)]),
    ...(environment === undefined ? [] : [{ source: `environment ${environment.name}`, values: environment.vars }]),
    ...(inputs === undefined ? [] : [inputs.environment]),
  ])
  if (Result.isFailure(variables))
    return Result.fail(
      invalidIssues(
        variables.failure.map((message) => ({ pointer: "/LOAD/README.md#front-matter/variables", message })),
      ),
    )
  const front = parameterised
    ? substituteVariables(frontParsed.success, variables.success, (pointer) =>
        pointer === "/variables"
          ? "keep"
          : // The text of a command is asked about before anything is known: nothing is put into it.
            pointer === "/arazzo" || pointer === "/secrets" || /^\/data\/[^/]+\/command$/u.test(pointer)
            ? "refuse"
            : undefined,
      )
    : { tree: frontParsed.success, issues: [] }
  if (front.issues.length > 0)
    return Result.fail(
      invalidIssues(
        front.issues.map((issue) => ({ ...issue, pointer: `/LOAD/README.md#front-matter${issue.pointer}` })),
      ),
    )
  const manifestDecoded = decodeStrictResult(loadFolderManifestSchema, front.tree)
  if (Result.isFailure(manifestDecoded)) {
    return Result.fail(
      refuse(
        "workload_invalid",
        "/LOAD/README.md#front-matter",
        schemaRefusalIssues(manifestDecoded.failure)
          .map((issue) => `${issue.pointer} ${issue.message}`)
          .join("; "),
      ),
    )
  }
  let manifest = manifestDecoded.success
  if (manifest.minCli !== undefined && compareVersions(CLI_VERSION, manifest.minCli)! < 0)
    return Result.fail(
      workloadInvalid(
        "/LOAD/README.md#front-matter/minCli",
        `This folder needs capacitylab-load ${manifest.minCli} or newer, and this is ${CLI_VERSION}. Update: ${UPDATE_COMMAND}`,
      ),
    )

  // 2. Check for unnamed extra files
  const scenario = scenarioOf(manifest.arazzo, rawByPath)
  if (Result.isFailure(scenario)) return Result.fail(scenario.failure)
  const { arazzoPath, document: arazzoDocument, merged } = scenario.success
  if (merged !== undefined) onMerged(merged)
  const namedPaths = new Set<string>([
    LOAD_FOLDER_README,
    ...[manifest.arazzo].flat().map((path) => `${LOAD_FOLDER_DIRECTORY}/${path}`),
    ...Object.values(manifest.data).flatMap((reference) =>
      isCommandTable(reference) || isSitemap(reference)
        ? []
        : [`${LOAD_FOLDER_DIRECTORY}/${loadFolderDataPath(reference)}`],
    ),
  ])
  const setFiles = new Map(
    Object.entries(manifest.data).flatMap(([name, reference]) =>
      isFileSet(reference)
        ? [[name, fileSetPaths(reference.files, [...rawByPath.keys(), ...largeFiles.keys()])] as const]
        : [],
    ),
  )
  for (const [name, paths] of setFiles) {
    for (const path of paths) namedPaths.add(path)
    if (paths.length === 0)
      return Result.fail(
        workloadInvalid(
          `/LOAD/README.md#front-matter/data/${name}/files`,
          `No file matches ${(manifest.data[name] as FileSetReference).files}`,
        ),
      )
  }
  const inSets = new Set([...setFiles.values()].flat()).size
  if (inSets > loadFolderBounds.setFiles || diskFiles.length - inSets > loadFolderBounds.files)
    return Result.fail(
      workloadInvalid(
        "/LOAD",
        `Folder has ${diskFiles.length - inSets} files and ${inSets} in sets; the limits are ${loadFolderBounds.files} and ${loadFolderBounds.setFiles}`,
      ),
    )
  // `data/{$vars.tenant}.csv`: the tables of the other values stay in the folder, and all of them are the scenario.
  const families = tableFamilies(frontParsed.success)
  const extra = [...rawByPath.keys(), ...largeFiles.keys()].filter((path) => !namedPaths.has(path))
  // Файлы схем называют сами проверки документа.
  if (extra.length > 0) {
    for (const file of schemaReferences(arazzoDocument).files) namedPaths.add(LOAD_FOLDER_DIRECTORY + file.slice(1))
    for (const file of inlineQueries(arazzoDocument, () => "").files) namedPaths.add(`${LOAD_FOLDER_DIRECTORY}/${file}`)
    for (const file of certificateFiles(arazzoDocument)) namedPaths.add(`${LOAD_FOLDER_DIRECTORY}/${file}`)
  }
  for (const path of extra) {
    // Файлы под data/proto/ находят друг друга сами, через import.
    const imported = path.startsWith(`${LOAD_FOLDER_DIRECTORY}/${PROTO_DIRECTORY}`) && path.endsWith(".proto")
    if (
      !namedPaths.has(path) &&
      !imported &&
      !asked.success.owns(path) &&
      !families.some((family) => family.test(path))
    ) {
      return Result.fail(workloadInvalid(`/${path}`, "The folder holds a file the README.md manifest does not name"))
    }
  }

  // 3. Import the Arazzo document
  // Schemas are read before the import: it checks the values of the steps against them.
  const protos = new Map<string, ProtoSchema>()
  for (const [name, reference] of Object.entries(manifest.data)) {
    if (typeof reference !== "string" || !isSchemaPath(reference)) continue
    const relPath = reference
    const dataPath = `${LOAD_FOLDER_DIRECTORY}/${relPath}`
    if (!rawByPath.has(dataPath))
      return Result.fail(
        refuse(
          "load_folder_file_missing",
          `/${dataPath}`,
          `Manifest names data \`${name}\`, but ${dataPath} is missing`,
        ),
      )
    const schema = readProtoSchema(relPath, (path) => rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${path}`))
    if (Result.isFailure(schema)) return Result.fail(workloadInvalid(`/${dataPath}`, schema.failure))
    protos.set(name, schema.success)
  }
  const voiceBinaryFiles: Record<string, { filename?: string; contentType: string; content: string }> = {}
  for (const [name, reference] of Object.entries(manifest.data)) {
    if (!isBinaryReference(reference)) continue
    const relPath = loadFolderDataPath(reference)
    const buf = rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${relPath}`)
    if (buf !== undefined)
      voiceBinaryFiles[name] = {
        filename: reference.path,
        contentType: reference.contentType,
        content: buf.toString("base64"),
      }
  }
  const queries = inlineQueries(arazzoDocument, (path) =>
    rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${path}`)?.toString("utf8"),
  )
  if (queries.issues.length > 0)
    return Result.fail(
      invalidIssues(queries.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const graphql = writeGraphqlBodies(queries.document, (name) => {
    const reference = Object.hasOwn(manifest.data, name) ? manifest.data[name] : undefined
    if (typeof reference !== "string" || !isGraphqlPath(reference)) return undefined
    const text = rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${reference}`)?.toString("utf8")
    return text === undefined ? undefined : { path: reference, text }
  })
  if (graphql.issues.length > 0)
    return Result.fail(
      invalidIssues(
        graphql.issues.map(({ path, pointer, message }) => ({
          pointer: path === undefined ? `/${arazzoPath}${pointer}` : `/${LOAD_FOLDER_DIRECTORY}/${path}`,
          message,
        })),
      ),
    )
  const soap = writeSoapBodies(graphql.document)
  if (soap.issues.length > 0)
    return Result.fail(
      invalidIssues(soap.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const socketio = writeSocketioSteps(soap.document)
  if (socketio.issues.length > 0)
    return Result.fail(
      invalidIssues(socketio.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const cloud = writeCloudSteps(socketio.document, { aws: awsStep, pubsub: pubsubStep, s3: s3Step })
  if (cloud.issues.length > 0)
    return Result.fail(
      invalidIssues(cloud.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const toolsNames = mcpToolsNames(arazzoDocument)
  const mcp = writeMcpSteps(cloud.document, (name) => {
    const reference = Object.hasOwn(manifest.data, name) ? manifest.data[name] : undefined
    const text =
      typeof reference === "string"
        ? rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${reference}`)?.toString("utf8")
        : undefined
    if (text === undefined) return Result.fail(`No data entry "${name}" with a file of \`mcp describe\` in README.md`)
    return Result.mapError(
      readMcpTools(text),
      () => `${String(reference)} is no file of \`capacitylab-load mcp describe\`: write it again with --out`,
    )
  })
  if (mcp.issues.length > 0)
    return Result.fail(
      invalidIssues(mcp.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const sources = sourceNamesOf(arazzoDocument)
  const { openapi: named } = manifest
  if (named.kind === "path" && named.source !== undefined && !sources.includes(named.source))
    return Result.fail(
      workloadInvalid(
        "/LOAD/README.md#front-matter/openapi/source",
        `No sourceDescriptions named "${named.source}"; there are ${sources.join(", ")}`,
      ),
    )
  const openapi =
    named.kind === "path"
      ? openApiLink(
          resolve(resolvedDir, named.path),
          named.path,
          named.source ?? (sources.length === 1 ? sources[0] : undefined),
        )
      : undefined
  const linked = withOperationPaths(mcp.document, openapi)
  if (linked.issues.length > 0)
    return Result.fail(
      invalidIssues(linked.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const substituted = parameterised
    ? substituteVariables(linked.document, variables.success, (pointer) =>
        pointer === "/x-capacitylab-load/secrets" ||
        /^\/x-capacitylab-load\/runs\/[^/]+\/(?:before|after)$/u.test(pointer)
          ? "refuse"
          : /^\/x-capacitylab-load\/runs\/[^/]+\/vars$/u.test(pointer)
            ? "keep"
            : undefined,
      )
    : { tree: linked.document, issues: [] }
  if (substituted.issues.length > 0)
    return Result.fail(
      invalidIssues(substituted.issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))),
    )
  const active = withoutDisabled(substituted.tree)
  const inArazzo = (issues: readonly { readonly pointer: string; readonly message: string }[]) =>
    Result.fail(invalidIssues(issues.map((issue) => ({ ...issue, pointer: `/${arazzoPath}${issue.pointer}` }))))
  if (active.disabled.length > 0 || active.issues.length > 0) {
    if (manifest.minCli === undefined || compareVersions(manifest.minCli, DISABLED_MIN_CLI)! < 0)
      return Result.fail(
        workloadInvalid(
          "/LOAD/README.md#front-matter/minCli",
          `min_cli_required: an older CLI would run the parts marked \`disabled\`: write minCli: "${DISABLED_MIN_CLI}" (or newer) in the front matter`,
        ),
      )
    if (active.issues.length > 0) return inArazzo(active.issues)
    // Форма выключенного проверяется вместе со всем документом, ссылки из него — нет.
    const form = arazzoForm(active.whole, protos)
    if (Result.isFailure(form))
      return "issues" in form.failure
        ? inArazzo(form.failure.issues)
        : Result.fail(workloadInvalid(`/${arazzoPath}`, form.failure.message))
    manifest = { ...manifest, secrets: manifest.secrets.filter((name) => !active.secrets.has(name)) }
  }
  const certificates = certificateFiles(active.document).map((file) => `${LOAD_FOLDER_DIRECTORY}/${file}`)
  const embedded = embedCertificates(active.document, (file) => rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${file}`))
  if (embedded.issues.length > 0) return inArazzo(embedded.issues)
  const schemas = answerSchemaSources(resolvedDir, manifest, rawByPath, active.document)
  if (Result.isFailure(schemas)) return Result.fail(schemas.failure)
  const mapped = importArazzo(active.document, protos, voiceBinaryFiles, schemas.success)
  if (Result.isFailure(mapped)) {
    if (mapped.failure.code === "workload_invalid" || "issues" in mapped.failure) {
      return Result.fail(
        invalidIssues(
          issuesInDocument(
            mapped.failure.issues,
            (pointer) =>
              `/${arazzoPath}${graphql.origin(soap.origin(socketio.origin(cloud.origin(mcp.origin(active.origin(pointer))))))}`,
          ),
        ),
      )
    }
    return Result.fail(workloadInvalid(`/${arazzoPath}`, mapped.failure.message))
  }
  const largeSchema = schemaTooLarge(mapped.success.protobuf)
  if (largeSchema !== undefined) return Result.fail(workloadInvalid("/LOAD/README.md#front-matter/data", largeSchema))

  if (mapped.success.schemaIssues.length > 0)
    return Result.fail(
      invalidIssues(
        mapped.success.schemaIssues.map((issue) => ({
          pointer: `${issue.in.startsWith("./") ? `/${LOAD_FOLDER_DIRECTORY}${issue.in.slice(1)}` : issue.in}#${issue.pointer}`,
          message: issue.message,
        })),
      ),
    )

  if (commands.some(({ kind }) => kind === "data") && inputs?.prepared === undefined) return notAllowed()

  // 4. Parse and validate all data & binary files
  const dataFiles: Record<string, WorkloadDataFile> = {}
  const parsedData: Record<string, readonly TableRow[]> = {}
  const externalData: Record<string, ExternalData> = {}
  const binaryFiles: Record<string, BinaryFixture> = {}
  // The digest says whether two runs ran the same scenario. README prose (the run log the program
  // asks to keep), x-capacitylab-load.runs (how a run is scheduled) and .region (where its load
  // comes from) are not the scenario, so editing them keeps the digest: the manifest and the
  // document without `runs`, `region` and `regions` are digested.
  const digestFiles: LoadFolderFile[] = [
    {
      path: LOAD_FOLDER_README,
      // Порядок файлов в списке — не сценарий.
      content: Array.isArray(manifest.arazzo)
        ? canonicalJson({
            ...(frontParsed.success as object),
            minCli: null,
            generatedFrom: undefined,
            arazzo: manifest.arazzo.toSorted(),
          })
        : withoutMinCli(split.success.front),
    },
    { path: arazzoPath, content: scenarioText(linked.document) },
  ]
  // Схемы — часть сценария: только то, что вошло в план, а не весь OpenAPI.
  const planSchemas = mapped.success.settings.run["schemas"]
  if (planSchemas !== undefined)
    digestFiles.push({ path: `${LOAD_FOLDER_DIRECTORY}/schemas#plan`, content: JSON.stringify(planSchemas) })

  for (const path of new Set(certificates))
    digestFiles.push({ path, content: rawByPath.get(path)!.toString("utf8").replaceAll("\r\n", "\n") })
  for (const [path, bytes] of rawByPath)
    if (families.some((family) => family.test(path)))
      digestFiles.push({ path, content: bytes.toString("utf8").replaceAll("\r\n", "\n") })
  for (const [path, full] of largeFiles)
    if (families.some((family) => family.test(path))) digestFiles.push({ path, content: fileDigest(full) })
  const unknownTable = Object.keys(tables).find((name) => !Object.hasOwn(manifest.data, name))
  if (unknownTable !== undefined)
    return Result.fail(
      workloadInvalid(
        "/LOAD/README.md#front-matter/data",
        `--data ${unknownTable}: no table with this name${didYouMean(unknownTable, Object.keys(manifest.data))}`,
      ),
    )

  const twice = Object.keys(manifest.secretData ?? {}).find((name) => Object.hasOwn(manifest.data, name))
  if (twice !== undefined)
    return Result.fail(
      workloadInvalid(
        `/LOAD/README.md#front-matter/secretData/${twice}`,
        `\`${twice}\` is in \`data\` too: name one of them otherwise`,
      ),
    )
  for (const [name, table] of Object.entries(manifest.secretData ?? {})) {
    const { columns } = secretColumns(table)
    if (new Set(columns).size !== columns.length)
      return Result.fail(
        workloadInvalid(`/LOAD/README.md#front-matter/secretData/${name}/columns`, "A column is named twice"),
      )
  }

  let textBytes = 0
  let binaryBytes = 0
  for (const [name, reference] of Object.entries(manifest.data)) {
    if (isFileSet(reference)) {
      const rows = setFiles.get(name)!.map((path, index) => {
        const bytes = rawByPath.get(path)
        if (bytes === undefined) return `${path} is larger than all files of a folder may be together`
        const filename = basename(path)
        const content = `${name}-${index + 1}`
        const contentType = reference.contentType ?? typeOfFile(filename)
        const file = { format: "binary" as const, filename, contentType, content: bytes.toString("base64") }
        if (Object.hasOwn(manifest.data, content)) return `Data \`${content}\` has the name of a file of the set`
        dataFiles[content] = file
        binaryFiles[content] = { ...file, bytes: bytes.length }
        binaryBytes += bytes.length
        digestFiles.push({ path, content: file.content, encoding: "base64" })
        return { name: filename, size: bytes.length, type: contentType, content }
      })
      const taken = rows.find((row) => typeof row === "string")
      if (taken !== undefined) return Result.fail(workloadInvalid(`/LOAD/README.md#front-matter/data/${name}`, taken))
      const table = canonicalLoadFolderData(name, "rows", JSON.stringify(rows))
      if (Result.isFailure(table))
        return Result.fail(workloadInvalid(`/LOAD/README.md#front-matter/data/${name}`, table.failure))
      dataFiles[name] = { format: "rows", content: table.success.content }
      parsedData[name] = table.success.rows
      continue
    }
    if (isCommandTable(reference) || isSitemap(reference)) {
      const path = tables[name]
      const command = commands.find((one) => one.kind === "data" && one.name === name)
      const printed = command === undefined ? undefined : inputs?.prepared?.tables.get(commandKey(command))
      if (path === undefined && printed === undefined) return notAllowed()
      const table =
        path === undefined
          ? readFields(name, `The output of ${name}`, printed!, {
              format: isSitemap(reference) ? "json" : reference.format,
            })
          : replacementTable(name, path, { path }, [])
      if (Result.isFailure(table))
        return Result.fail(workloadInvalid(`/LOAD/README.md#front-matter/data/${name}`, table.failure))
      const { content, rows } = table.success
      textBytes += Buffer.byteLength(content, "utf8")
      dataFiles[name] = { format: "rows", content }
      parsedData[name] = rows
      digestFiles.push({
        path: `${LOAD_FOLDER_DIRECTORY}/data/${name}#${path !== undefined ? "--data" : isSitemap(reference) ? "sitemap" : "command"}`,
        content,
      })
      continue
    }
    const relPath = loadFolderDataPath(reference)
    const dataPath = `${LOAD_FOLDER_DIRECTORY}/${relPath}`
    const buf = rawByPath.get(dataPath)
    if (isBinaryReference(reference) && largeFiles.has(dataPath))
      return Result.fail(
        workloadInvalid(
          `/${dataPath}`,
          `Binary fixtures exceed ${loadFolderBounds.binaryTotalBytes / 2 ** 20} MiB in total`,
        ),
      )
    const own = largeFiles.get(dataPath) ?? (buf === undefined ? undefined : join(resolvedDir, relPath))
    if (
      own !== undefined &&
      !isBinaryReference(reference) &&
      !protos.has(name) &&
      !isGraphqlPath(relPath) &&
      !toolsNames.has(name)
    ) {
      const other = tables[name]
      const external = externalTable(name, reference, { shown: relPath, file: own, bytes: buf }, other)
      if (external !== undefined) {
        if (Result.isFailure(external)) {
          const secret = external.failure.includes("data_secret_like_column:")
          return Result.fail(
            refuse(
              secret ? "data_secret_like_column" : "workload_invalid",
              `/${dataPath}`,
              external.failure.replace("data_secret_like_column: ", ""),
            ),
          )
        }
        const { plan } = external.success
        externalData[name] = external.success
        dataFiles[name] = { format: "external", content: canonicalJson(plan) }
        // The bytes, not the rows: another packing of the same rows is another file for the engine.
        if (other !== undefined || !families.some((family) => family.test(dataPath)))
          digestFiles.push({
            path: other === undefined ? dataPath : `${dataPath}#--data`,
            content: canonicalJson(plan),
          })
        continue
      }
    }
    if (buf === undefined) {
      return Result.fail(
        refuse(
          "load_folder_file_missing",
          `/${dataPath}`,
          `Manifest names data \`${name}\`, but ${dataPath} is missing`,
        ),
      )
    }
    // Not rows: the schema enters the plan as the types the steps use, a GraphQL document as their bodies,
    // the tools of an MCP server as the headers of a step.
    if (protos.has(name) || isGraphqlPath(relPath) || toolsNames.has(name)) continue
    const isBinary = isBinaryReference(reference)
    // A bare .csv or .json path keeps its older reading and its digest; fields and JSON lines give typed rows.
    const withFields = typeof reference === "string" ? relPath.endsWith(".jsonl") : !isBinary
    const format: "rows" | "csv" | "json" = withFields
      ? ("rows" as const)
      : relPath.endsWith(".csv")
        ? ("csv" as const)
        : ("json" as const)
    const canonical = isBinary
      ? canonicalLoadFolderData(name, "binary", buf.toString("base64"))
      : withFields
        ? readFields(name, relPath, buf, typeof reference === "string" ? {} : reference)
        : canonicalLoadFolderData(name, format, buf.toString("utf8"))
    if (Result.isFailure(canonical)) {
      const secret = canonical.failure.startsWith("data_secret_like_column:")
      return Result.fail(
        refuse(
          secret ? "data_secret_like_column" : "workload_invalid",
          `/${dataPath}`,
          secret ? canonical.failure.replace(/^data_secret_like_column: /u, "") : canonical.failure,
        ),
      )
    }

    if (isBinary) {
      const decodedBytes = binaryByteLength(canonical.success.content)
      binaryBytes += decodedBytes
      dataFiles[name] = {
        format: "binary",
        filename: binaryFilename(reference),
        contentType: reference.contentType,
        content: canonical.success.content,
      }
      binaryFiles[name] = {
        format: "binary",
        filename: binaryFilename(reference),
        contentType: reference.contentType,
        content: canonical.success.content,
        bytes: decodedBytes,
      }
      digestFiles.push({
        path: dataPath,
        content: canonical.success.content,
        encoding: "base64",
      })
    } else {
      const other = tables[name]
      const replaced =
        other === undefined
          ? Result.succeed({ ...canonical.success, format })
          : replacementTable(name, other, reference, canonical.success.rows)
      if (Result.isFailure(replaced)) return Result.fail(workloadInvalid(`/${dataPath}`, replaced.failure))
      const { content, rows } = replaced.success
      textBytes += Buffer.byteLength(content, "utf8")
      dataFiles[name] = { format: replaced.success.format, content }
      parsedData[name] = rows
      if (other !== undefined || !families.some((family) => family.test(dataPath)))
        digestFiles.push({ path: other === undefined ? dataPath : `${dataPath}#--data`, content })
    }
  }

  for (const path of queries.files)
    digestFiles.push({
      path: `${LOAD_FOLDER_DIRECTORY}/${path}`,
      content: rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${path}`)!.toString("utf8"),
    })
  for (const path of new Set([...protos.values()].flatMap(({ files }) => files))) {
    const bytes = rawByPath.get(`${LOAD_FOLDER_DIRECTORY}/${path}`)!
    digestFiles.push({
      path: `${LOAD_FOLDER_DIRECTORY}/${path}`,
      ...(path.endsWith(".proto")
        ? { content: bytes.toString("utf8") }
        : { content: bytes.toString("base64"), encoding: "base64" }),
    })
  }

  if (Object.keys(manifest.data).length > loadFolderBounds.dataFiles) {
    return Result.fail(
      workloadInvalid("/LOAD/README.md#front-matter/data", `At most ${loadFolderBounds.dataFiles} data files`),
    )
  }
  if (textBytes > loadFolderBounds.dataTotalBytes) {
    return Result.fail(
      workloadInvalid(
        "/LOAD/README.md#front-matter/data",
        `Data files exceed ${loadFolderBounds.dataTotalBytes / 2 ** 20} MiB in total`,
      ),
    )
  }
  if (binaryBytes > loadFolderBounds.binaryTotalBytes) {
    return Result.fail(
      workloadInvalid(
        "/LOAD/README.md#front-matter/data",
        `Binary fixtures exceed ${loadFolderBounds.binaryTotalBytes / 2 ** 20} MiB in total`,
      ),
    )
  }

  // 5. Decode full WorkloadInput (validates cross-references between Arazzo, data, binary files, mix, secrets)
  const decoded = decodeWorkloadInput({ ...withSecretTables(mapped.success.input, manifest), data: dataFiles })
  if (Result.isFailure(decoded)) {
    return Result.fail(
      invalidIssues(
        decoded.failure.issues.map((issue) => ({
          pointer: `/${arazzoPath}${graphql.origin(soap.origin(socketio.origin(cloud.origin(mcp.origin(active.origin(mapped.success.origin(issue.pointer)))))))}`,
          message: issue.message,
        })),
      ),
    )
  }

  const workload = decoded.success

  const loadBlock = (active.document as Record<string, unknown> | null)?.["x-capacitylab-load"]
  const loadField = (name: string) => (Predicate.isObject(loadBlock) ? loadBlock[name] : undefined)
  const rawTelemetry = loadField("telemetry")
  let telemetry: TelemetrySpec | undefined
  if (rawTelemetry !== undefined) {
    const parsedTelemetry = parseTelemetry(rawTelemetry)
    if (Result.isFailure(parsedTelemetry))
      return Result.fail(
        invalidIssues([{ pointer: `/${arazzoPath}/x-capacitylab-load/telemetry`, message: parsedTelemetry.failure }]),
      )
    telemetry = parsedTelemetry.success
  }
  const rawServerMetrics = loadField("serverMetrics")
  const serverMetrics = rawServerMetrics === undefined ? undefined : parseServerMetrics(rawServerMetrics)
  if (serverMetrics !== undefined && Result.isFailure(serverMetrics))
    return Result.fail(
      invalidIssues([{ pointer: `/${arazzoPath}/x-capacitylab-load/serverMetrics`, message: serverMetrics.failure }]),
    )
  // The OTLP headers' secrets get their slots when the run compiles (spec.ts): `--otel` replaces them.
  const secretNames = [...new Set([...workloadSecretNames(workload), ...manifest.secrets])].sort()
  const scope = stopScopeOf(workload, mapped.success.settings.run, mapped.success.settings.wire?.untimed)
  const measureIssues = measureRefusals(workload, `/${arazzoPath}`)
  const rawStop = loadField("stop")
  let stop: StopConditions | undefined
  if (rawStop !== undefined) {
    const parsedStop = parseStopBlock(rawStop, scope, `/${arazzoPath}/x-capacitylab-load/stop`)
    if (Result.isFailure(parsedStop)) return Result.fail(invalidIssues([...measureIssues, ...parsedStop.failure]))
    stop = parsedStop.success
  }
  if (measureIssues.length > 0) return Result.fail(invalidIssues(measureIssues))
  const rawRuns = loadField("runs")
  let profiles: Readonly<Record<string, RunProfile>> | undefined
  if (rawRuns !== undefined) {
    const parsedRuns = parseRunProfiles(rawRuns, scope, `/${arazzoPath}/x-capacitylab-load/runs`)
    if (Result.isFailure(parsedRuns)) return Result.fail(invalidIssues(parsedRuns.failure))
    profiles = parsedRuns.success
    // A search profile is judged by the document's SLO, and its first stage must get enough iterations for a verdict.
    const searchIssues = Object.values(profiles).flatMap((profile) => {
      if (profile.search === undefined) return []
      const pointer = `/${arazzoPath}/x-capacitylab-load/runs/${profile.name}/search`
      if (workload.model.kind !== "open")
        return [
          {
            pointer,
            message:
              "A capacity search needs the open model (a rate): this document's model is closed (users and a rate ceiling)",
          },
        ]
      const shares = searchShareRefusal(
        profile.search,
        Object.entries(workload.mix)
          .filter(([, weight]) => weight > 0)
          .map(([id, weight]) => ({ id, weight })),
      )
      if (shares !== undefined) return [{ pointer, message: shares }]
      const stop = searchStopConditions(workload)
      if (Result.isFailure(stop))
        return [
          {
            pointer,
            message:
              "A search profile judges every stage by the document's SLO: declare x-capacitylab-load.slo.aggregate (or slo.default) with a latency or an error ratio between 0 and 1, or run --search with --slo instead",
          },
        ]
      const refused = searchFromRefusal(
        profile.search,
        stop.success,
        streamTimeoutSecondsFor(stop.success.conditions, workload),
      )
      return refused === undefined ? [] : [{ pointer, message: refused }]
    })
    if (searchIssues.length > 0) return Result.fail(invalidIssues(searchIssues))
  }

  const rawRegion = loadField("region")
  let region: string | undefined
  if (rawRegion !== undefined) {
    const parsedRegion = parseRegion(rawRegion)
    if (Result.isFailure(parsedRegion))
      return Result.fail(
        invalidIssues([{ pointer: `/${arazzoPath}/x-capacitylab-load/region`, message: parsedRegion.failure }]),
      )
    region = parsedRegion.success
  }
  const rawRegions = loadField("regions")
  let regions: RegionWeights | undefined
  if (rawRegions !== undefined) {
    const pointer = `/${arazzoPath}/x-capacitylab-load/regions`
    if (region !== undefined) return Result.fail(invalidIssues([{ pointer, message: REGION_AND_REGIONS }]))
    const parsedRegions = parseRegions(rawRegions)
    if (Result.isFailure(parsedRegions))
      return Result.fail(invalidIssues([{ pointer, message: parsedRegions.failure }]))
    regions = parsedRegions.success
  }

  // The environment says where from as well: it replaces the document's region or regions.
  if (environment?.region !== undefined || environment?.regions !== undefined) {
    region = environment.region
    regions = environment.regions
  }

  const rawMachines = loadField("machines")
  const machines = rawMachines === undefined ? Result.succeed(undefined) : parseMachines(rawMachines)
  if (Result.isFailure(machines))
    return Result.fail(
      invalidIssues([{ pointer: `/${arazzoPath}/x-capacitylab-load/machines`, message: machines.failure }]),
    )
  const rawSize = loadField("machineSize")
  const machineSize = rawSize === undefined ? Result.succeed(undefined) : parseMachineSize(rawSize)
  if (Result.isFailure(machineSize))
    return Result.fail(
      invalidIssues([{ pointer: `/${arazzoPath}/x-capacitylab-load/machineSize`, message: machineSize.failure }]),
    )
  if (regions !== undefined) {
    const named = [
      ...(machines.success === undefined ? [] : ["machines"]),
      ...Object.values(profiles ?? {}).flatMap((profile) =>
        profile.machines === undefined ? [] : [`runs/${profile.name}/machines`],
      ),
    ]
    if (named.length > 0)
      return Result.fail(
        invalidIssues(
          named.map((at) => ({ pointer: `/${arazzoPath}/x-capacitylab-load/${at}`, message: MACHINES_AND_REGIONS })),
        ),
      )
  }

  const rawLint = loadField("lint")
  const lint = rawLint === undefined ? Result.succeed(undefined) : parseLint(rawLint)
  if (Result.isFailure(lint))
    return Result.fail(
      invalidIssues([
        { pointer: `/${arazzoPath}/x-capacitylab-load/lint${lint.failure.at}`, message: lint.failure.message },
      ]),
    )

  const rawPreview = loadField("preview")
  const preview = rawPreview === undefined ? Result.succeed([]) : parsePreview(rawPreview)
  if (Result.isFailure(preview))
    return Result.fail(
      invalidIssues(
        preview.failure.map(({ pointer, message }) => ({
          pointer: `/${arazzoPath}/x-capacitylab-load/preview${pointer}`,
          message,
        })),
      ),
    )

  const rawLinks = loadField("links")
  const links = rawLinks === undefined ? undefined : decodeStrictResult(ReportLinks, rawLinks)
  if (links !== undefined && Result.isFailure(links))
    return Result.fail(
      invalidIssues(
        schemaRefusalIssues(links.failure).map(({ pointer, message }) => ({
          pointer: `/${arazzoPath}/x-capacitylab-load/links${pointer}`,
          message,
        })),
      ),
    )

  // The schema of the block has already read it.
  const rawSamples = loadField("samples")
  const apdex = folderApdex(active.document)
  if (Result.isFailure(apdex))
    return Result.fail(
      invalidIssues([{ pointer: `/${arazzoPath}${apdex.failure.at}`, message: apdex.failure.message }]),
    )
  const rawAllowOverlap = loadField("allowOverlap")
  const allowOverlap = rawAllowOverlap === true ? true : undefined

  return Result.succeed({
    dir: resolvedDir,
    variables: variables.success,
    manifest,
    prose: split.success.prose,
    arazzoPath,
    sourceNames: mapped.success.sources,
    demoSources: demoSourcesOf(arazzoDocument),
    mcpWarnings: [...mcpWarnings(arazzoDocument), ...mcp.warnings],
    ...(environment === undefined ? {} : { environment }),
    environmentNames: environments.success.map(({ name }) => name),
    sourceUrls: mapped.success.sourceUrls,
    settings: mapped.success.settings,
    ...(Object.keys(mapped.success.protobuf).length === 0 ? {} : { protobuf: mapped.success.protobuf }),
    disabled: active.disabled,
    notes: mapped.success.notes,
    commands,
    commandSecrets,
    workload,
    parsedData,
    externalData,
    binaryFiles,
    secretNames,
    digest: loadFolderDigest(digestFiles),
    ...(stop ? { stop } : {}),
    ...(profiles ? { profiles } : {}),
    ...(region ? { region } : {}),
    ...(regions ? { regions } : {}),
    ...(machines.success === undefined ? {} : { machines: machines.success }),
    ...(machineSize.success === undefined ? {} : { machineSize: machineSize.success }),
    ...(allowOverlap ? { allowOverlap } : {}),
    ...(loadField("detail") === true ? { detail: true } : {}),
    ...(rawSamples === undefined ? {} : { samples: rawSamples === true ? {} : (rawSamples as Samples) }),
    ...(apdex.success === undefined ? {} : { apdex: apdex.success }),
    ...(telemetry ? { telemetry } : {}),
    ...(serverMetrics === undefined ? {} : { serverMetrics: serverMetrics.success }),
    preview: preview.success,
    ...(lint.success ? { lint: lint.success } : {}),
    ...(links === undefined ? {} : { links: links.success }),
    ...(openapi ? { openapi } : {}),
  })
}

/** A `row` input of a secret table learns its columns here: README.md has them, and there are no rows yet. */
function withSecretTables<Input extends object>(input: Input, manifest: LoadFolderManifest): Input {
  const tables = manifest.secretData ?? {}
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (!Predicate.isObject(value)) return value
    const fields = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
    const table = value["kind"] === "row" && typeof value["data"] === "string" ? value["data"] : undefined
    if (table === undefined || !("order" in value)) return fields
    const { secretTable: _written, ...row } = fields
    return Object.hasOwn(tables, table) ? { ...row, secretTable: secretColumns(tables[table]!) } : row
  }
  const { businessOperations } = input as { businessOperations?: unknown }
  return businessOperations === undefined ? input : { ...input, businessOperations: walk(businessOperations) }
}

const hasRuns = (document: unknown) => get(get(document, "x-capacitylab-load"), "runs") !== undefined

/** The one Arazzo document of the folder: its only file, or all the files of the list together. */
function scenarioOf(
  named: LoadFolderManifest["arazzo"],
  files: ReadonlyMap<string, Buffer>,
): Result.Result<Readonly<{ arazzoPath: string; document: unknown; merged?: MergedArazzo }>, LoadFolderRefusal> {
  const parts: { path: string; document: unknown }[] = []
  let characters = 0
  for (const path of [named].flat()) {
    const full = `${LOAD_FOLDER_DIRECTORY}/${path}`
    const bytes = files.get(full)
    if (bytes === undefined)
      return Result.fail(refuse("load_folder_file_missing", `/${full}`, `Missing Arazzo file: ${full}`))
    const text = bytes.toString("utf8")
    characters += text.length
    if (characters > loadFolderBounds.arazzoCharacters)
      return Result.fail(workloadInvalid(`/${full}`, "Arazzo document exceeds character limit"))
    const document = parseYamlStrict(text)
    if (Result.isFailure(document)) return Result.fail(workloadInvalid(`/${full}`, document.failure))
    parts.push({ path, document: document.success })
  }
  const [only] = parts
  if (parts.length === 1)
    return Result.succeed({ arazzoPath: `${LOAD_FOLDER_DIRECTORY}/${only!.path}`, document: only!.document })
  return Result.mapBoth(mergeArazzo(parts), {
    onFailure: (refusals) =>
      invalidIssues(
        refusals.map(({ path, pointer, message }) => ({
          pointer: `/${LOAD_FOLDER_DIRECTORY}/${path}${pointer}`,
          message,
        })),
      ),
    onSuccess: (merged) => ({
      arazzoPath: `${LOAD_FOLDER_DIRECTORY}/${merged.main}`,
      document: merged.document,
      merged,
    }),
  })
}

const sourceNamesOf = (document: unknown): readonly string[] =>
  listOf(get(document, "sourceDescriptions")).flatMap((source) => textOf(get(source, "name")) ?? [])

/**
 * The Arazzo document as digested, an `operationId` already a path: its JSON without `x-capacitylab-load.runs`, `.region`, `.regions`, `.machines`, `.machineSize`, `.allowOverlap`, `.detail`, `.samples`, `.apdex` (of steps too),
 * `.telemetry`, `.serverMetrics`, `.lint`, `.links` and `.preview`. They say how and from where a run is made or checked, not what the scenario is; comments and
 * layout do not count either.
 */
/** Файлы, на которые ссылаются проверки `json_schema`: свои схемы папки и OpenAPI манифеста. */
function answerSchemaSources(
  dir: string,
  manifest: LoadFolderManifest,
  files: ReadonlyMap<string, Buffer>,
  document: unknown,
): Result.Result<AnswerSchemaSources, LoadFolderRefusal> {
  const wanted = schemaReferences(document)
  const found = new Map<string, Readonly<{ name: string; document: unknown }>>()
  for (const name of wanted.files) {
    const path = LOAD_FOLDER_DIRECTORY + name.slice(1)
    const bytes = files.get(path)
    if (bytes === undefined)
      return Result.fail(
        refuse("load_folder_file_missing", `/${path}`, `A json_schema check names ${name}, but it is missing`),
      )
    const parsed = parseYamlStrict(bytes.toString("utf8"))
    if (Result.isFailure(parsed)) return Result.fail(workloadInvalid(`/${path}`, parsed.failure))
    found.set(name, { name, document: parsed.success })
  }
  if (!wanted.openapi || manifest.openapi.kind !== "path") return Result.succeed({ files: found, openapi: undefined })
  const { path } = manifest.openapi
  const full = resolve(dir, path)
  if (!existsSync(full))
    return Result.fail(
      refuse("load_folder_file_missing", "/LOAD/README.md#front-matter/openapi", `Missing OpenAPI file: ${path}`),
    )
  if (statSync(full).size > MAX_OPENAPI_BYTES)
    return Result.fail(workloadInvalid(path, `The OpenAPI file is over ${MAX_OPENAPI_BYTES / 2 ** 20} MiB`))
  const parsed = parseYamlStrict(readFileSync(full, "utf8"))
  if (Result.isFailure(parsed)) return Result.fail(workloadInvalid(path, parsed.failure))
  const source = openApiSource(path, parsed.success)
  return Result.isFailure(source)
    ? Result.fail(workloadInvalid(path, source.failure))
    : Result.succeed({ files: found, openapi: source.success })
}

function scenarioText(document: unknown): string {
  const load = (document as Record<string, unknown> | null)?.["x-capacitylab-load"]
  // Границы Apdex читают сводку, а не меняют нагрузку: отпечаток от них не зависит.
  const text = (value: unknown) =>
    JSON.stringify(value, (key, block: unknown) => {
      if (key !== "x-capacitylab-load" || !Predicate.isObject(block) || !("apdex" in block)) return block
      const { apdex: _apdex, ...rest } = block
      return Object.keys(rest).length === 0 ? undefined : rest
    })
  if (!Predicate.isObject(load)) return text(document)
  const {
    runs: _runs,
    region: _region,
    regions: _regions,
    machines: _machines,
    machineSize: _machineSize,
    allowOverlap: _allowOverlap,
    detail: _detail,
    samples: _samples,
    environments: _environments,
    telemetry: _telemetry,
    serverMetrics: _serverMetrics,
    lint: _lint,
    preview: _preview,
    links: _links,
    ...scenario
  } = load
  return text({ ...(document as Record<string, unknown>), "x-capacitylab-load": scenario })
}

export function formatLoadFolderRefusal(refusal: LoadFolderRefusal): string {
  if (refusal.code === "secret_missing") {
    return `secret_missing: ${refusal.names.join(", ")} (docs ${CODE_DOCS.secret_missing})`
  }
  return refusal.issues
    .map(
      (issue) => `[${refusal.code}] ${issue.pointer}: ${issue.message} (docs ${docsOf(refusal.code, issue.pointer)})`,
    )
    .join("\n")
}

/** The refusal as a list: every pointer split into the file and the place in it. */
export function refusalIssues(refusal: LoadFolderRefusal): Issue[] {
  if (refusal.code === "secret_missing")
    return [{ code: refusal.code, message: `No value for ${refusal.names.join(", ")}`, docs: CODE_DOCS.secret_missing }]
  return refusal.issues.map(({ pointer, message }) => {
    const place = /^\/(LOAD\/.+?\.[a-z]+)(?:#[a-z-]+)?(\/.*)?$/u.exec(pointer)
    return {
      code: refusal.code,
      message,
      docs: docsOf(refusal.code, pointer) ?? CODE_DOCS.workload_invalid,
      ...(place === null ? { pointer } : { file: place[1]!, ...(place[2] === undefined ? {} : { pointer: place[2] }) }),
    }
  })
}

/** A table entry with fields: bytes → text → typed rows. */
function readFields(name: string, path: string, bytes: Uint8Array, fields: DataTableFields) {
  const text = decodeTable(bytes, fields.encoding)
  return Result.isFailure(text)
    ? Result.fail(`${path} ${text.failure}`)
    : canonicalTable(name, path, tableFormat(path, fields), text.success, fields)
}

const decodeBefore = Schema.decodeUnknownResult(beforeCommandSchema, { onExcessProperty: "error" })

/** The programs of the tables without `--data` and of the profile; `owns`: a file of the folder a program reads. */
function commandsOf(front: unknown, document: unknown, profile: string | undefined, replaced: ReadonlySet<string>) {
  const issues: { pointer: string; message: string }[] = []
  const read = (kind: FolderCommand["kind"], name: string, value: unknown, pointer: string): FolderCommand[] => {
    if (get(value, "command") === undefined) return []
    const { format: _format, ...fields } = value as Record<string, unknown>
    const decoded = decodeBefore(fields)
    if (Result.isSuccess(decoded)) return [folderCommand(kind, name, decoded.success)]
    issues.push(
      ...schemaRefusalIssues(decoded.failure).map((issue) => ({ ...issue, pointer: pointer + issue.pointer })),
    )
    return []
  }
  const entries = (node: unknown) => (Predicate.isObject(node) ? Object.entries(node) : [])
  const data = entries(get(front, "data")).flatMap(([name, value]) => {
    if (get(value, "sitemap") !== undefined) {
      const map = decodeSitemap(value)
      if (Result.isSuccess(map)) return [sitemapCommand(name, map.success)]
      issues.push(
        ...schemaRefusalIssues(map.failure).map((issue) => ({
          ...issue,
          pointer: `/LOAD/README.md#front-matter/data/${name}${issue.pointer}`,
        })),
      )
      return []
    }
    return read("data", name, value, `/LOAD/README.md#front-matter/data/${name}`)
  })
  const runs = entries(get(get(document, "x-capacitylab-load"), "runs")).flatMap(([name, run]) =>
    (["before", "after"] as const).flatMap((kind) =>
      read(kind, name, get(run, kind), `/LOAD/x-capacitylab-load/runs/${name}/${kind}`),
    ),
  )
  if (issues.length > 0) return Result.fail(issues)
  // A script named by a command and what lies beside it in its own folder: `tools/buyers.py`, `tools/names.txt`.
  const programs = [...data, ...runs].filter(({ sitemap }) => sitemap === undefined)
  const files = programs.flatMap(({ words }) => words.map((word) => posix.normalize(word)))
  const folders = files.map((file) => posix.dirname(file)).filter((path) => !/^(?:\.|\.\.|\/|data)(?:\/|$)/u.test(path))
  return Result.succeed({
    commands: [...data.filter(({ name }) => !replaced.has(name)), ...runs.filter(({ name }) => name === profile)],
    owns: (path: string) => {
      const inside = path.slice(LOAD_FOLDER_DIRECTORY.length + 1)
      return files.includes(inside) || folders.some((folder) => inside.startsWith(`${folder}/`))
    },
  })
}

/** `runs.<profile>.vars` of the document as written. */
function profileVariables(document: unknown, profile: string): VariableSource {
  const at = (node: unknown, key: string) =>
    Predicate.isObject(node) ? (node as Record<string, unknown>)[key] : undefined
  const values = at(at(at(at(document, "x-capacitylab-load"), "runs"), profile), "vars")
  return { source: `profile ${profile}`, values: Predicate.isObject(values) ? (values as Record<string, unknown>) : {} }
}

const listed = (node: unknown, key: string): readonly Record<string, unknown>[] => {
  const items = Predicate.isObject(node) ? (node as Record<string, unknown>)[key] : undefined
  return Array.isArray(items) ? items.filter((item) => Predicate.isObject(item)) : []
}
const demoSourcesOf = (document: unknown): string[] =>
  listed(document, "sourceDescriptions").flatMap(({ name, url }) =>
    typeof url === "string" && URL.parse(url)?.origin === DEMO_ORIGIN ? [String(name)] : [],
  )

/** `x-capacitylab-load.environments` of the document as written: they are read before its variables are known. */
function environmentsOf(
  document: unknown,
  front: Readonly<{ data: Record<string, unknown>; variables: readonly string[]; secrets: readonly string[] }>,
) {
  const load = Predicate.isObject(document) ? (document as Record<string, unknown>)["x-capacitylab-load"] : undefined
  const block = Predicate.isObject(load) ? (load as Record<string, unknown>) : {}
  if (block["environments"] === undefined) return Result.succeed<Environment[]>([])
  return parseEnvironments(block["environments"], {
    sources: listed(document, "sourceDescriptions").map(({ name }) => String(name)),
    profiles: Predicate.isObject(block["runs"]) ? Object.keys(block["runs"]) : [],
    data: Object.fromEntries(
      Object.entries(front.data).map(([name, reference]) => [
        name,
        String(Predicate.isObject(reference) ? (reference as Record<string, unknown>)["path"] : reference),
      ]),
    ),
    variables: front.variables,
    secrets: front.secrets,
  })
}

/** The files a data path with `$vars` may mean. */
function tableFamilies(front: unknown): RegExp[] {
  const data = Predicate.isObject(front) ? (front as Record<string, unknown>)["data"] : undefined
  if (!Predicate.isObject(data)) return []
  return Object.values(data).flatMap((reference) => {
    const path = Predicate.isObject(reference) ? (reference as Record<string, unknown>)["path"] : reference
    if (typeof path !== "string" || !path.includes("$vars.")) return []
    const parts = path.split(/\{?\$vars\.[a-z0-9_]+\}?/u).map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    return [new RegExp(`^${LOAD_FOLDER_DIRECTORY}/${parts.join("[A-Za-z0-9._-]*")}$`, "u")]
  })
}

/** The table when it stays a file: README.md says so, it is compressed or too large for the plan; otherwise `undefined`. */
function externalTable(
  name: string,
  reference: LoadFolderManifest["data"][string],
  own: Readonly<{ shown: string; file: string; bytes: Buffer | undefined }>,
  other: string | undefined,
): Result.Result<ExternalData, string> | undefined {
  if (typeof reference === "object" && ("contentType" in reference || "files" in reference || "sitemap" in reference))
    return undefined
  const fields: DataTableFields = typeof reference === "string" ? {} : reference
  const asked = fields.external === true
  const stays = (shown: string, tooLarge: () => boolean) =>
    fields.external !== false &&
    (asked || compressionOf(shown) !== undefined || (externalIssue(shown, fields) === undefined && tooLarge()))
  const read = (shown: string, file: string) =>
    Result.map(
      Result.flatMap(Result.try({ try: () => statSync(file), catch: () => `${shown}: no such file` }), () =>
        readExternalTable(name, shown, file, fields),
      ),
      (plan): ExternalData => ({ file, plan, chosen: !asked && compressionOf(shown) === undefined }),
    )
  const { bytes } = own
  const mine = stays(own.shown, () => bytes === undefined || overPlan(bytes.length, () => bytes))
  if (other === undefined) return mine ? read(own.shown, own.file) : undefined
  const theirs =
    mine ||
    stays(other, () => {
      const size = statSync(other, { throwIfNoEntry: false })?.size ?? 0
      return overPlan(size, () => readFileSync(other))
    })
  if (!theirs) return undefined
  const given = read(other, resolve(other))
  if (Result.isFailure(given)) return Result.fail(`--data ${name}: ${given.failure}`)
  const wanted = read(own.shown, own.file)
  if (Result.isFailure(wanted)) return wanted
  const has = new Set(given.success.plan.columns.map((column) => column.name))
  const missing = wanted.success.plan.columns.find((column) => !has.has(column.name))
  return missing === undefined ? given : Result.fail(`--data ${name}: ${other} has no column \`${missing.name}\``)
}
/** Whether a table is above the bounds of one inside the plan. */
function overPlan(size: number, read: () => Buffer): boolean {
  if (size > loadFolderBounds.dataFileBytes) return true
  if (size < 2 * loadFolderBounds.dataRows) return false
  const bytes = read()
  let rows = 0
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) rows++
  return rows > loadFolderBounds.dataRows + 1
}
function fileDigest(path: string): string {
  const hash = createHash("sha256")
  const opened = openSync(path, "r")
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    for (let length = -1; length !== 0; ) {
      length = readSync(opened, chunk, 0, chunk.length, null)
      hash.update(chunk.subarray(0, length))
    }
  } finally {
    closeSync(opened)
  }
  return `sha256:${hash.digest("hex")}`
}

/** `--data name=file`: another table with the same columns and types; more columns are fine. */
function replacementTable(
  name: string,
  path: string,
  reference: LoadFolderManifest["data"][string],
  original: readonly TableRow[],
) {
  const bytes = Result.try({
    try: () => readFileSync(path),
    catch: () => `--data ${name}: no file ${path}`,
  })
  if (Result.isFailure(bytes)) return Result.fail(bytes.failure)
  const fields = typeof reference === "string" || isBinaryReference(reference) ? {} : reference
  const plain = typeof reference === "string" && /\.(?:csv|json)$/u.test(path)
  const format = plain ? (path.endsWith(".csv") ? ("csv" as const) : ("json" as const)) : ("rows" as const)
  const read = plain
    ? canonicalLoadFolderData(name, format, bytes.success.toString("utf8"))
    : readFields(name, path, bytes.success, fields)
  if (Result.isFailure(read)) return Result.fail(`--data ${read.failure}`)
  const [wanted, given] = [columnTypes(original), columnTypes(read.success.rows)]
  for (const [column, types] of wanted) {
    const found = given.get(column)
    if (found === undefined) return Result.fail(`--data ${name}: ${path} has no column \`${column}\``)
    const other = [...found].find((type) => !types.has(type))
    if (other !== undefined)
      return Result.fail(`--data ${name}: column \`${column}\` of ${path} is ${other}, not ${[...types].join(" or ")}`)
  }
  return Result.succeed({ ...read.success, format })
}
function columnTypes(rows: readonly TableRow[]): Map<string, Set<string>> {
  const types = new Map<string, Set<string>>()
  for (const row of rows)
    for (const [column, value] of Object.entries(row)) {
      const known = types.get(column) ?? new Set()
      known.add(value === null ? "null" : Array.isArray(value) ? "list" : typeof value)
      types.set(column, known)
    }
  return types
}
