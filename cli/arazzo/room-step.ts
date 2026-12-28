// Комнаты LOAD/ (`x-capacitylab-load.rooms`, `x-capacitylab-room.seats`, load-rooms): проверки `check` над документом.
// Чистые функции.
import { Predicate } from "effect"
import { ARAZZO_LOAD_KEY } from "../contracts/index.js"
import { type Path, ownValue } from "./arazzo-document.js"
import { type DocumentSteps, declaredRoomSize, roomSizeOf } from "./document-steps.js"
import { type StepIssue, expandSeats, seatsIssues } from "./websocket-step.js"

/** A room is a mix workflow of ordinary steps in the open model, `size` 2–64. */
function declarationIssues({ workflows, load, roles, structured }: DocumentSteps): StepIssue[] {
  return Object.entries(load.rooms ?? {}).flatMap(([workflowId, room]) => {
    const found: StepIssue[] = []
    const refuse = (message: string) => found.push({ path: [ARAZZO_LOAD_KEY, "rooms", workflowId], message })
    if (declaredRoomSize(room) === undefined || Object.keys(room as object).some((key) => key !== "size"))
      refuse("A room is {size: 2…64}")
    if (!workflows.some((workflow) => workflow.workflowId === workflowId)) refuse(`No workflow ${workflowId}`)
    else if (roles.has(workflowId))
      refuse("setup, teardown and background workflows cannot be rooms: rooms are mix workflows")
    else if (ownValue(load.mix, workflowId) === undefined) refuse("A room workflow is in mix")
    if (structured.has(workflowId))
      refuse("A room is an ordinary step list: a structured workflow cannot be a room yet")
    if (Predicate.isObject(load.model) && load.model["kind"] === "closed")
      refuse("Rooms need the open model (a rate of rooms): the closed model has users, not rooms")
    return found
  })
}

/** Each barrier of a workflow is reached once. */
function barrierIssues(workflow: DocumentSteps["workflows"][number], at: Path): StepIssue[] {
  const seen = new Set<string>()
  return workflow.steps.flatMap((step, stepIndex) =>
    (step["x-capacitylab-websocket"]?.messages ?? []).flatMap((message, index) => {
      if (!("barrier" in message)) return []
      const repeated = seen.has(message.barrier)
      seen.add(message.barrier)
      return repeated
        ? [
            {
              path: [...at, "steps", stepIndex, "x-capacitylab-websocket", "messages", index, "barrier"],
              message: `Barrier ${message.barrier} is already in this workflow: each barrier is reached once, give it its own name`,
            },
          ]
        : []
    }),
  )
}

const ROOM_VALUE = /\$room\.(?:steps\.([A-Za-z0-9_-]+)\.outputs\.[A-Za-z0-9_-]+|id|seat)/gu

/** Seats belong to a room, and `$room.steps.<id>` reads an earlier step that one seat runs. */
function seatIssues(workflow: DocumentSteps["workflows"][number], size: number | undefined, at: Path): StepIssue[] {
  const single = new Set<string>()
  return workflow.steps.flatMap((step, stepIndex) => {
    const path = [...at, "steps", stepIndex]
    const seats = step["x-capacitylab-room"]?.seats
    if (seats !== undefined && expandSeats(seats)?.length === 1) single.add(step.stepId)
    const text = JSON.stringify({
      parameters: step.parameters,
      requestBody: step.requestBody,
      ws: step["x-capacitylab-websocket"],
    })
    const values = [...text.matchAll(ROOM_VALUE)]
    return [
      ...(seats === undefined ? [] : seatsIssues(seats, size, [...path, "x-capacitylab-room", "seats"])),
      ...(size === undefined
        ? values.slice(0, 1).map(() => ({
            path,
            message: "$room values belong to a room: declare x-capacitylab-load.rooms.<workflowId>: {size}",
          }))
        : values.flatMap(([, source]) =>
            source === undefined || single.has(source)
              ? []
              : [
                  {
                    path,
                    message: `$room.steps.${source} reads an earlier step run by exactly one seat (x-capacitylab-room: {seats: [n]})`,
                  },
                ],
          )),
    ]
  })
}

export function roomDocumentIssues(document: DocumentSteps): StepIssue[] {
  return [
    ...declarationIssues(document),
    ...document.workflows.flatMap((workflow, index) => {
      const at: Path = ["workflows", index]
      return [
        ...barrierIssues(workflow, at),
        ...seatIssues(workflow, roomSizeOf(document.load, workflow.workflowId), at),
      ]
    }),
  ]
}
