// Что проверки шагов (`*-step.ts`) знают о документе целиком: workflow, блок x-capacitylab-load и роли. Чистые функции.
import { Predicate } from "effect"
import type { StepSession } from "../../shared/program/program.js"
import {
  ARAZZO_LOAD_KEY,
  type ArazzoDocument,
  type ArazzoDocumentStep,
  type ArazzoLoadData,
} from "../contracts/index.js"
import { NAME } from "../../shared/program/ids.js"
import { type Path, ownValue } from "./arazzo-document.js"
import type { StepIssue } from "./websocket-step.js"

export type DocumentSteps = Readonly<{
  workflows: ArazzoDocument["workflows"]
  load: ArazzoLoadData
  /** Setup, teardown and background workflows with everything they call. */
  roles: ReadonlySet<string>
  /** The workflows that run as a program with control flow, not as a step list. */
  structured: ReadonlySet<string>
  /** Steps of the WebSocket sessions that live between steps (`x-capacitylab-load.session`). */
  sessions: ReadonlyMap<ArazzoDocumentStep, StepSession>
}>

export type DocumentStep = Readonly<{
  workflowId: string
  step: ArazzoDocument["workflows"][number]["steps"][number]
  at: Path
}>
/** Every step of the document with its place. */
export const documentSteps = (workflows: ArazzoDocument["workflows"]): readonly DocumentStep[] =>
  workflows.flatMap((workflow, workflowIndex) =>
    workflow.steps.map((step, stepIndex) => ({
      workflowId: workflow.workflowId,
      step,
      at: ["workflows", workflowIndex, "steps", stepIndex],
    })),
  )

/** `checks` and `businessRefusals` read an HTTP answer: a step of another kind (`what`) has neither. */
export const noTables = (
  load: ArazzoLoadData,
  { workflowId, step }: DocumentStep,
  what: string,
  instead: string,
): readonly StepIssue[] =>
  (["checks", "businessRefusals"] as const).flatMap((table) =>
    ownValue(ownValue(load[table], workflowId), step.stepId) === undefined
      ? []
      : [
          {
            path: [ARAZZO_LOAD_KEY, table, workflowId, step.stepId],
            message: `${what} has no ${table}: use ${instead}`,
          },
        ],
  )

/** The size of a room as `x-capacitylab-load.rooms` declares it (`{size: 2…64}`); undefined — not a room. */
export function declaredRoomSize(room: unknown): number | undefined {
  const size = Predicate.isObject(room) ? room["size"] : undefined
  return typeof size === "number" && Number.isInteger(size) && size >= 2 && size <= 64 ? size : undefined
}
export const roomSizeOf = (load: ArazzoLoadData, workflowId: string): number | undefined =>
  declaredRoomSize(ownValue(load.rooms, workflowId))

const INPUT = new RegExp(`^\\$inputs\\.(${NAME})(#.*)?$`, "su")
/** The input a value reads: `$inputs.<name>`, whole or a pointer into it. */
export const inputNameOf = (value: unknown): string | undefined =>
  typeof value === "string" ? INPUT.exec(value)?.[1] : undefined
/** The input a value is as a whole: `$inputs.<name>` with no pointer. */
export const wholeInputOf = (value: unknown): string | undefined => {
  const match = typeof value === "string" ? INPUT.exec(value) : null
  return match === null || match[2] !== undefined ? undefined : match[1]
}
