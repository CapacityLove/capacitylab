/** The rules that tie a Workload's business operation inputs to its `LOAD/data` rows and fixtures. */
import { Result, Schema } from "effect"
import { requestFormBounds } from "../../shared/program/request-forms.js"
import { allNodes } from "../../shared/workflow-nodes.js"
import type { WorkflowNode } from "../../shared/program/program.js"
import { jsonPointerValue } from "../../shared/program/ids.js"
import { canonicalLoadFolderData, binaryByteLength, type WorkloadData } from "./load-folder.js"
import type { TableRow } from "./data-table.js"
import {
  parameterItems,
  parseStepValue,
  parseStepValues,
  stepValueReferences,
  parseTemplatePart,
  type ValueReference,
  type BusinessOperation,
} from "./business-operations.js"
import type { WorkloadOperation } from "./workload.js"

type DataBusiness = Pick<BusinessOperation, "inputs" | "steps">
type DataInput = Readonly<{
  businessOperations: readonly DataBusiness[]
  operations: readonly Pick<WorkloadOperation, "id" | "body">[]
  data?: WorkloadData
}>
type DataRows = ReadonlyMap<string, readonly TableRow[]>
type FixtureContext = Readonly<{
  fixtures: ReadonlyMap<string, number>
  largest: number
  rows: DataRows
}>

/** A statically known row selection must never create a product before discovering a missing file. */
function fixtureRowIssues(reference: string, business: DataBusiness, context: FixtureContext): RowIssue[] {
  const parsed = parseStepValue(reference)
  if (Result.isFailure(parsed)) return []
  const input = parsed.success.kind === "input" ? parsed.success : undefined
  if (input === undefined) return []
  const generator = business.inputs[input.name]
  const selection = generator?.kind === "row" ? generator : undefined
  if (selection === undefined) return []
  for (const [index, row] of (context.rows.get(selection.data) ?? []).entries()) {
    const selected = jsonPointerValue(row, input.pointer)
    if (typeof selected !== "string" || !context.fixtures.has(selected))
      return [
        {
          path: ["data", selection.data],
          issue: `Row ${index + 1} of data \`${selection.data}\` must name a binary data file for this body, not ${JSON.stringify(selected)}`,
        },
      ]
  }
  return []
}

/** Literal references and knowable rows are checked before traffic; output values remain runtime-bound. */
function fixtureReferenceIssues(
  reference: Schema.Json,
  business: DataBusiness,
  at: PropertyKey[],
  context: FixtureContext,
): RowIssue[] {
  if (typeof reference !== "string" || !reference.startsWith("$"))
    return typeof reference === "string" && context.fixtures.has(reference)
      ? []
      : [{ path: at, issue: "A file of a request body names a binary file of `data` in the README" }]
  if (context.fixtures.size === 0)
    return [{ path: ["data"], issue: "A file chosen at run time needs binary files in `data` of the README" }]
  return fixtureRowIssues(reference, business, context)
}

/** Count repeated file parts, including the largest possible pinned file for a dynamic selection. */
function multipartDataIssues(
  body: WorkloadOperation["body"],
  step: BusinessOperation["steps"][number],
  business: DataBusiness,
  at: PropertyKey[],
  context: FixtureContext,
): RowIssue[] {
  switch (body?.kind) {
    case undefined:
    case "json":
    case "text":
    case "urlencoded":
      return []
    case "binary": {
      if (!("file" in body.value)) return []
      const reference = step.replacements.find(({ target }) => target === "/file")?.value ?? body.value.file
      return fixtureReferenceIssues(reference, business, at, context)
    }
    case "multipart":
      break
  }
  const issues: RowIssue[] = []
  let size = 0
  for (const [index, part] of body.value.entries()) {
    if (!("file" in part)) continue
    const replacement = step.replacements.find(({ target }) => target === `/${index}/file`)
    const reference = replacement?.value ?? part.file
    issues.push(...fixtureReferenceIssues(reference, business, at, context))
    const dynamic = typeof reference === "string" && reference.startsWith("$")
    const literal = typeof reference === "string" ? context.fixtures.get(reference) : undefined
    size += dynamic ? context.largest : (literal ?? 0)
  }
  if (size > requestFormBounds.fileBytes)
    issues.push({ path: at, issue: "Multipart files can exceed 20 MiB of decoded bytes" })
  return issues
}

/** Canonical data and row dependencies of a Workload. */
export function workloadDataInputIssues(value: DataInput): RowIssue[] {
  const issues: RowIssue[] = []
  const dataColumns = new Map<string, ReadonlySet<string>>()
  const dataRows = new Map<string, readonly TableRow[]>()
  for (const [name, file] of Object.entries(value.data ?? {})) {
    const canonical = canonicalLoadFolderData(name, file.format, file.content)
    if (Result.isFailure(canonical)) {
      issues.push({ path: ["data", name], issue: canonical.failure })
      continue
    }
    if (canonical.success.content !== file.content)
      issues.push({ path: ["data", name], issue: "Data content is not canonical CSV/JSON" })
    if (file.format === "binary") continue
    dataColumns.set(name, new Set(canonical.success.columns))
    // The rows of a table outside the plan are not here: what they hold is known by the columns only.
    if (file.format !== "external") dataRows.set(name, canonical.success.rows)
  }
  const fixtures = new Map(
    Object.entries(value.data ?? {})
      .filter(([, file]) => file.format === "binary")
      .map(([name, file]) => [name, binaryByteLength(file.content)]),
  )
  const context: FixtureContext = {
    fixtures,
    largest: Math.max(0, ...fixtures.values()),
    rows: dataRows,
  }
  const operations = new Map(value.operations.map((operation) => [operation.id, operation]))
  issues.push(
    ...value.businessOperations.flatMap((business, index) =>
      business.steps.flatMap((step, stepIndex) =>
        multipartDataIssues(
          operations.get(step.operationId)?.body,
          step,
          business,
          ["businessOperations", index, "steps", stepIndex],
          context,
        ),
      ),
    ),
  )
  // Столбец `content` набора файлов: в ячейке имя файла, а не его байты.
  const sets = new Set(
    [...dataRows].flatMap(([name, rows]) =>
      rows.every((row, index) => row["content"] === `${name}-${index + 1}` && fixtures.has(`${name}-${index + 1}`))
        ? [name]
        : [],
    ),
  )
  issues.push(...rowInputIssues(value, dataColumns, dataRows, sets))
  return issues
}

/**
 * `row` inputs: the named data file is part of the Workload and every
 * `$inputs.<row>#/<column>` reads a column it has.
 */
function rowInputIssues(
  value: Readonly<{
    businessOperations: readonly Pick<BusinessOperation, "inputs" | "steps" | "program">[]
  }>,
  dataColumns: ReadonlyMap<string, ReadonlySet<string>>,
  dataRows: DataRows,
  sets: ReadonlySet<string>,
): ReadonlyArray<{ path: PropertyKey[]; issue: string }> {
  return value.businessOperations.flatMap((business, index) => {
    const at = ["businessOperations", index]
    if (business.program === undefined) return businessOperationRowIssues(business, at, dataColumns, dataRows, sets)
    return Object.entries(business.program.workflows).flatMap(([id, workflow]) => {
      const scope = [...at, "program", "workflows", id]
      const requests = allNodes<WorkflowNode>(workflow.steps).flatMap((node) =>
        node.kind === "request" ? [node.request] : [],
      )
      const scoped = { inputs: workflow.inputs, steps: requests }
      return businessOperationRowIssues(scoped, scope, dataColumns, dataRows, sets, workflow.steps)
    })
  })
}

type RowInput = Extract<BusinessOperation["inputs"][string], { kind: "row" }>
const INDEX = /^(?:0|[1-9][0-9]*)$/u
/** The part of a pointer that reads one row; `undefined` — the list or group itself; a string — why it reads nothing. */
function rowPointer(input: RowInput, pointer: readonly string[]): readonly string[] | undefined | string {
  const list = input.count !== undefined || input.all === true
  if (list) {
    const [index, ...rest] = pointer
    if (index === undefined) return undefined
    if (!INDEX.test(index))
      return "the input is a list of rows: read one as `#/0/<column>` or put the whole list in a JSON body"
    if (input.count !== undefined && Number(index) >= input.count)
      return `the list has ${input.count} rows, numbered from 0`
    return input.groupBy === undefined ? (rest.length === 0 ? undefined : rest) : groupPointer(rest)
  }
  return input.groupBy === undefined ? pointer : groupPointer(pointer)
}
function groupPointer(pointer: readonly string[]): readonly string[] | undefined | string {
  const [part, index, ...column] = pointer
  if (part === undefined || (part === "key" && index === undefined)) return undefined
  if (part !== "rows") return "a group is `{key, rows}`: read `#/key`, `#/rows` or `#/rows/0/<column>`"
  if (index === undefined) return undefined
  if (!INDEX.test(index)) return "`rows` of a group is a list: `#/rows/0/<column>`"
  return column.length === 0 ? undefined : column
}

type RowIssue = { path: PropertyKey[]; issue: string }
/** One business operation's row inputs name a data file, and every read of one names one column. */
function businessOperationRowIssues(
  businessOperation: Readonly<{
    inputs: BusinessOperation["inputs"]
    steps: readonly BusinessOperation["steps"][number][]
  }>,
  at: PropertyKey[],
  dataColumns: ReadonlyMap<string, ReadonlySet<string>>,
  dataRows: DataRows,
  sets: ReadonlySet<string>,
  extra: Schema.Json = [],
): RowIssue[] {
  const issues: RowIssue[] = []
  const rows = new Map<string, RowInput>()
  // union-literal: a row input reads one data file and one column
  for (const [name, generator] of Object.entries(businessOperation.inputs))
    if (generator.kind === "row") {
      rows.set(name, generator)
      if (generator.secretTable === undefined && !dataColumns.has(generator.data))
        issues.push({
          path: [...at, "inputs", name, "data"],
          issue: `Data \`${generator.data}\` is not a CSV or JSON table declared in README.md \`data\` (e.g. \`${generator.data}: "data/<file>.csv"\`)`,
        })
    }
  const all: readonly FoundReference[] = [
    ...valueReferences(businessOperation, at),
    // Запросы структурной программы уже прочитаны как шаги.
    ...jsonValueReferences(extra, at).map((found) => ({ ...found, file: true })),
  ]
  for (const { reference, path, file } of all) {
    // union-literal: step and workflow outputs do not name row generators.
    if (reference.kind !== "input") continue
    const input = rows.get(reference.name)
    if (input === undefined) continue
    const { data } = input
    const within = rowPointer(input, reference.pointer.split("/").slice(1))
    if (typeof within === "string") {
      issues.push({
        path,
        issue: `\`$inputs.${reference.name}${reference.pointer === "" ? "" : "#"}${reference.pointer}\`: ${within}`,
      })
      continue
    }
    if (within === undefined) continue
    const [column, ...deeper] = within
    if (column === "content" && sets.has(data) && file !== true)
      issues.push({
        path,
        issue: `\`$inputs.${reference.name}#/content\` is a whole file: it goes only into a file part of a multipart body, \`{target: "/<index>/file", value: …}\``,
      })
    else if (column === undefined)
      issues.push({
        path,
        issue: `A row input reads one column: \`$inputs.${reference.name}#/<column>\``,
      })
    else if (!(input.secretTable?.columns.includes(column) ?? dataColumns.get(data)?.has(column)))
      issues.push({ path, issue: `Data file \`${data}\` has no column \`${column}\`` })
    else if (
      deeper.length > 0 &&
      dataRows.get(data)?.some((row) => jsonPointerValue(row, `/${within.join("/")}`) !== undefined) === false
    )
      issues.push({
        path,
        issue: `No row of data \`${data}\` has a value at \`${deeper.join("/")}\` inside column \`${column}\``,
      })
  }
  return issues
}

function jsonValueReferences(
  value: Schema.Json,
  path: PropertyKey[],
): { reference: ValueReference; path: PropertyKey[] }[] {
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([name, item]) => jsonValueReferences(item, [...path, name]))
  const parsed = parseStepValue(value)
  return Result.isSuccess(parsed) ? stepValueReferences(parsed.success).map((reference) => ({ reference, path })) : []
}

/** `file` — the value of a multipart file part. */
type FoundReference = { reference: ValueReference; path: PropertyKey[]; file?: boolean }
/** Every value reference of a business operation: its steps' parameters and replacements, then its templates' parts. */
function valueReferences(
  businessOperation: Readonly<{
    inputs: BusinessOperation["inputs"]
    steps: readonly BusinessOperation["steps"][number][]
  }>,
  at: PropertyKey[],
): FoundReference[] {
  const found: FoundReference[] = []
  const keep = (parsed: ReturnType<typeof parseStepValue>, path: PropertyKey[], file = false) => {
    // union-literal: only a reference can read a row input
    if (Result.isSuccess(parsed))
      for (const reference of stepValueReferences(parsed.success)) found.push({ reference, path, file })
  }
  for (const [stepIndex, step] of businessOperation.steps.entries()) {
    for (const [parameterIndex, parameter] of step.parameters.entries())
      for (const item of parameterItems(parameter.value))
        keep(parseStepValue(item), [...at, "steps", stepIndex, "parameters", parameterIndex])
    for (const [replacementIndex, replacement] of step.replacements.entries())
      for (const { value } of Result.getOrElse(parseStepValues(replacement.value), () => []))
        keep(
          Result.succeed(value),
          [...at, "steps", stepIndex, "replacements", replacementIndex],
          /^\/\d+\/file$/u.test(replacement.target),
        )
  }
  // union-literal: a template's parts can read a row input
  for (const [name, generator] of Object.entries(businessOperation.inputs))
    if (generator.kind === "template")
      for (const part of generator.parts) {
        const parsed = parseTemplatePart(part)
        // union-literal: only a reference can read a row input
        if (Result.isSuccess(parsed) && parsed.success.kind !== "literal")
          found.push({ reference: parsed.success, path: [...at, "inputs", name, "parts"] })
      }
  return found
}
