// JUnit XML of a finished run for GitLab, Jenkins and Azure, made from its capacitylab.verdict/1 alone.
import type { ExitReason } from "../shared/analysis/ending.js"
import {
  gateRuleName,
  limitText,
  type VerdictCondition,
  type VerdictFile,
  type VerdictOutcome,
  scopeText,
} from "../shared/analysis/verdict-file.js"

/** The longest text of a test case, characters. */
const MAX_TEXT_CHARS = 4096

/** Characters XML 1.0 has no way to write, even escaped. */
const INVALID_XML = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu
const escaped = (value: string): string =>
  value
    .slice(0, MAX_TEXT_CHARS)
    .replace(INVALID_XML, "\u{FFFD}")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
/** In an attribute a line break would read back as a space. */
const attribute = (value: string): string =>
  escaped(value).replaceAll("\n", "&#10;").replaceAll("\r", "&#13;").replaceAll("\t", "&#9;")

type Mark = "failure" | "skipped" | "error"
type Case = Readonly<{ name: string; classname: string; seconds?: number; mark?: Mark; text?: string }>

const markOf = (outcome: VerdictOutcome): Mark | undefined =>
  outcome === "pass" ? undefined : outcome === "fail" ? "failure" : "skipped"

function conditionCase(row: VerdictCondition, seconds: ReadonlyMap<string, number>): Case {
  const warned = row.level === "warn" && row.outcome === "fail"
  const mark = warned ? "skipped" : markOf(row.outcome)
  const counts = row.n === undefined ? "" : ` (${row.n} answers)`
  const time = seconds.get(row.stage)
  const scope = row.scope === undefined ? "" : ` (${scopeText(row)})`
  return {
    name: row.limit === undefined ? row.name : `${row.name}${scope}: ${limitText(row)}`,
    classname: `LOAD.${row.stage}`,
    ...(time === undefined ? {} : { seconds: time }),
    ...(mark === undefined ? {} : { mark, text: `${warned ? "warning: " : ""}${row.reason}${counts}` }),
  }
}

/** The endings that say nothing about the conditions: without an error CI would show their skipped cases as green. */
const JUDGED: ReadonlySet<ExitReason> = new Set(["passed", "gate_failed", "not_measured"])

const caseXml = ({ name, classname, seconds, mark, text = "" }: Case): string => {
  const head = `    <testcase name="${attribute(name)}" classname="${attribute(classname)}"${seconds === undefined ? "" : ` time="${seconds}"`}`
  if (mark === undefined) return `${head}/>`
  const message = mark === "skipped" ? "" : ` message="${attribute(text)}"`
  return `${head}>\n      <${mark}${message}>${escaped(text)}</${mark}>\n    </testcase>`
}

/** `seconds` — how long each stage ran, by its id; the time of its test cases. */
export function junitXml(verdict: VerdictFile, seconds: ReadonlyMap<string, number> = new Map()): string {
  const run: Case[] = JUDGED.has(verdict.reason)
    ? verdict.conditions.length + verdict.gate.length === 0
      ? [{ name: "run finished", classname: "LOAD.run" }]
      : []
    : [
        {
          name: "run",
          classname: "LOAD.run",
          mark: "error",
          text: `${verdict.reason}${verdict.message === undefined ? "" : `: ${verdict.message}`}`,
        },
      ]
  const gate = verdict.gate.map((row): Case => {
    const mark = markOf(row.outcome)
    const measured = `${row.value ?? "no value"}, limit ${row.limit ?? "none"}`
    return {
      name: gateRuleName(row),
      classname: "LOAD.gate",
      ...(mark === undefined ? {} : { mark, text: row.reason ?? `${row.rule}: ${measured}` }),
    }
  })
  const suites = (
    [
      ["run", run],
      ["stop", verdict.conditions.map((row) => conditionCase(row, seconds))],
      ["gate", gate],
    ] as const
  ).filter(([, cases]) => cases.length > 0)
  const count = (cases: readonly Case[], mark?: Mark) =>
    mark === undefined ? cases.length : cases.filter((one) => one.mark === mark).length
  const totals = (cases: readonly Case[]) =>
    `tests="${count(cases)}" failures="${count(cases, "failure")}" errors="${count(cases, "error")}"`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="capacitylab" ${totals(suites.flatMap(([, cases]) => cases))}>`,
    ...suites.flatMap(([name, cases]) => [
      `  <testsuite name="${name}" ${totals(cases)} skipped="${count(cases, "skipped")}">`,
      ...cases.map(caseXml),
      "  </testsuite>",
    ]),
    "</testsuites>",
    "",
  ].join("\n")
}
