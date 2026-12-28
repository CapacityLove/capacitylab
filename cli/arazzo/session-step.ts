// Сессия WebSocket или поток событий между шагами (`x-capacitylab-load.session`): открыть, работать на открытой, закрыть. Поле шага плана
// и проверки `check` — порядок шагов, имена, что на какой шаг пишут. Чистые функции.
import { Schema } from "effect"
import { ARAZZO_LOAD_KEY as L, type ArazzoDocumentStep } from "../contracts/index.js"
import {
  MAX_LOOKBACK_AGE_MS,
  MAX_LOOKBACK_MESSAGES,
  MAX_NAMED_SESSIONS,
  moveName,
  type StepSession,
} from "../../shared/program/program.js"
import { parseSessionDurationMs } from "../stop.js"
import type { Path } from "./arazzo-document.js"
import { type DocumentStep, documentSteps, type DocumentSteps, roomSizeOf } from "./document-steps.js"
import type { AuthoredStream } from "../contracts/arazzo.js"
import type { AuthoredSession, StepIssue } from "./websocket-step.js"

const lookback = Schema.Struct({
  messages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOOKBACK_MESSAGES })),
  age: Schema.Union([Schema.String.check(Schema.isMaxLength(32)), Schema.Finite]).check(
    Schema.makeFilter(
      (age) =>
        parseSessionDurationMs(age, MAX_LOOKBACK_AGE_MS) !== undefined || "age is 1ms…10m, written with ms, s or m",
    ),
  ),
})
export const authoredSessionSchema = Schema.Union([
  Schema.Struct({ open: moveName, lookback: Schema.optionalKey(lookback) }),
  Schema.Struct({ use: moveName }),
  Schema.Struct({ close: moveName }),
])
type Authored = typeof authoredSessionSchema.Type

export function planSession(session: Authored): StepSession {
  if ("use" in session) return { name: session.use, op: "use" }
  if ("close" in session) return { name: session.close, op: "close" }
  const { open, lookback: back } = session
  if (back === undefined) return { name: open, op: "open" }
  const ageMs = parseSessionDurationMs(back.age, MAX_LOOKBACK_AGE_MS) ?? MAX_LOOKBACK_AGE_MS
  return { name: open, op: "open", lookback: { messages: back.messages, ageMs } }
}

/** Настройки соединения: их задаёт шаг, который открывает сессию. */
const OPENS_WITH = [
  "subprotocol",
  "codec",
  "heartbeat",
  "answer",
  "sendQueue",
  "ping",
  "close",
  "compression",
  "compressMin",
  "error",
  "strictSubprotocol",
  "socketio",
] as const

/** Поля потока на один шаг: у сессии между шагами им не к чему относиться. */
const STREAM_OF_ONE_STEP = ["hold", "expect", "assert", "accumulate", "pricing"] as const

function streamSessionIssues(op: "open" | "use", stream: AuthoredStream): StepIssue[] {
  const base: Path = ["x-capacitylab-stream"]
  const fields = stream === "sse" ? {} : stream
  const issues: StepIssue[] = STREAM_OF_ONE_STEP.filter((key) => fields[key] !== undefined).map((key) => ({
    path: [...base, key],
    message: `${key} needs a stream of one step: a session between steps waits with commands`,
  }))
  if (op === "open")
    return fields.commands === undefined
      ? issues
      : [
          ...issues,
          {
            path: [...base, "commands"],
            message: "commands belong to the steps that use the session, not to its open",
          },
        ]
  if (fields.commands === undefined)
    issues.push({ path: base, message: "A step on an open session needs commands: expect, send or hold" })
  for (const key of ["reconnect", "transport", "error"] as const)
    if (fields[key] !== undefined)
      issues.push({ path: [...base, key], message: `${key} belongs to the step that opens the session` })
  return issues
}

/** Чего не бывает у шага именованной сессии. */
export function sessionStepIssues(
  session: StepSession,
  socket: AuthoredSession | undefined,
  stream?: AuthoredStream,
): StepIssue[] {
  const base: Path = ["x-capacitylab-websocket"]
  if (session.op === "close") {
    const block = socket !== undefined ? "x-capacitylab-websocket" : "x-capacitylab-stream"
    return socket === undefined && stream === undefined
      ? []
      : [{ path: [block], message: `A step that closes a session has no messages: drop ${block}` }]
  }
  if (socket === undefined && stream !== undefined) return streamSessionIssues(session.op, stream)
  if (socket === undefined)
    return [
      {
        path: [L, "session"],
        message: "A session is a WebSocket or a stream: the step needs x-capacitylab-websocket or x-capacitylab-stream",
      },
    ]
  const issues: StepIssue[] = []
  for (const key of ["reconnect", "onConnected"] as const)
    if (socket[key] !== undefined)
      issues.push({
        path: [...base, key],
        message: "A session between steps does not reconnect: keep the work in one step",
      })
  if (socket.media !== undefined)
    issues.push({ path: [...base, "media"], message: "A session between steps has no media" })
  if (session.op === "open") return issues
  if (socket.messages.length === 0)
    issues.push({ path: [...base, "messages"], message: "A step on an open session needs messages" })
  for (const key of OPENS_WITH)
    if (socket[key] !== undefined)
      issues.push({ path: [...base, key], message: `${key} belongs to the step that opens the session` })
  return issues
}

/** Кто заведомо кончился раньше шага: без `dependsOn` шаг идёт за предыдущим. */
function stepsBefore(steps: readonly ArazzoDocumentStep[]): readonly ReadonlySet<number>[] {
  const places = new Map(steps.map((step, index) => [step.stepId, index]))
  const before: Set<number>[] = steps.map(() => new Set())
  const visit = (index: number, from: number) => {
    const step = steps[index]!
    const direct =
      step.dependsOn === undefined
        ? index === 0
          ? []
          : [index - 1]
        : step.dependsOn.flatMap((id) => {
            const place = places.get(id)
            return place === undefined ? [] : [place]
          })
    for (const earlier of direct)
      if (!before[from]!.has(earlier)) {
        before[from]!.add(earlier)
        visit(earlier, from)
      }
  }
  steps.forEach((_, index) => visit(index, index))
  return before
}

/** Открытие, у которого шаг `use` берёт кодек. */
export const openingOf = (document: DocumentSteps, name: string): DocumentStep | undefined =>
  documentSteps(document.workflows).find(({ step }) => {
    const session = document.sessions.get(step)
    return session?.op === "open" && session.name === name
  })

/** Имена и порядок шагов сессий во всём документе. */
export function sessionDocumentIssues(document: DocumentSteps): StepIssue[] {
  const issues: StepIssue[] = []
  const names = new Set<string>()
  document.workflows.forEach((workflow, workflowIndex) => {
    const sessions = workflow.steps.map((step) => document.sessions.get(step))
    if (sessions.every((session) => session === undefined)) return
    const before = stepsBefore(workflow.steps)
    sessions.forEach((session, index) => {
      if (session === undefined) return
      const { name, op } = session
      const step = workflow.steps[index]!
      const at: Path = ["workflows", workflowIndex, "steps", index]
      const refuse = (message: string, path: Path = [...at, L, "session"]) => issues.push({ path, message })
      if (document.roles.has(workflow.workflowId))
        refuse("setup, teardown and background workflows cannot keep a session: put the step in a load workflow")
      if (roomSizeOf(document.load, workflow.workflowId) !== undefined)
        refuse("Members of a room meet at the barriers of one session: a room has no sessions between steps")
      for (const { path, message } of sessionStepIssues(
        session,
        step["x-capacitylab-websocket"],
        step["x-capacitylab-stream"],
      ))
        refuse(message, [...at, ...path])
      const opening = openingOf(document, name)
      const streamed = opening?.step["x-capacitylab-stream"] !== undefined
      if (op === "use" && opening !== undefined && streamed !== (step["x-capacitylab-stream"] !== undefined))
        refuse(`The session ${name} was opened as ${streamed ? "a stream" : "a WebSocket"}: use the same block here`)
      if (op === "open" && opening !== undefined && streamed !== (step["x-capacitylab-stream"] !== undefined))
        refuse(`The session ${name} is opened both as a WebSocket and as a stream: give one another name`)
      if (op === "close") {
        const status = streamed ? 200 : 101
        const closes = new RegExp(`^\\s*\\$statusCode\\s*==\\s*${status}\\s*$`, "u")
        if (!/\/get$/u.test(step.operationPath ?? ""))
          refuse("A session closes on the path that opened it: end operationPath with /get", [...at, "operationPath"])
        if (!step.successCriteria.some(({ condition }) => closes.test(condition)))
          refuse(`A step that closes this session needs "$statusCode == ${status}" in its successCriteria`, [
            ...at,
            "successCriteria",
          ])
        if (step.requestBody !== undefined) refuse("A step that closes a session sends nothing", [...at, "requestBody"])
      }
      const earlier = (what: StepSession["op"], than: number) =>
        [...before[than]!].filter((place) => sessions[place]?.name === name && sessions[place]?.op === what)
      if (op === "open") {
        names.add(name)
        const others = sessions.flatMap((other, place) =>
          place !== index && other?.name === name && other.op === "open" ? [place] : [],
        )
        for (const other of others) {
          // Пару показывает её второе открытие, а у параллельных — то, что ниже.
          if (before[other]!.has(index) || (!before[index]!.has(other) && other > index)) continue
          if (!earlier("close", index).some((place) => before[place]!.has(other)))
            refuse(`The session ${name} is already open: close it first or give this one another name`)
        }
        return
      }
      const opened = sessions.some((other) => other?.name === name && other.op === "open")
      if (opened) {
        if (earlier("open", index).length === 0)
          refuse(`No step before this one opens the session ${name}: put its open earlier or name it in dependsOn`)
        return
      }
      // Открыть могли в вызывающем workflow или вокруг блока: порядок виден только в прогоне.
      if (!document.structured.has(workflow.workflowId) || openingOf(document, name) === undefined)
        refuse(`No step opens the session ${name}: add x-capacitylab-load.session: {open: ${name}} to an earlier step`)
    })
  })
  if (names.size > MAX_NAMED_SESSIONS)
    issues.push({ path: ["workflows"], message: `At most ${MAX_NAMED_SESSIONS} named sessions, got ${names.size}` })
  return issues
}
