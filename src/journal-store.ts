// Лента событий и журнал движков в R2: по объекту на машину, пока жив прогон (стирают их удаление прогона и аккаунта).
// Пакеты машина шлёт по одному, поэтому объект дописывается чтением и записью целиком.
import { Option, Schema } from "effect"
import {
  type LogPacket,
  type Machine,
  NO_JOURNAL,
  PartJournal,
  RunEvent,
  type RunJournal,
  runJournal,
  withPacket,
} from "../shared/analysis/run-journal"
import type { Meta } from "./coordinator/state"
import type { RunPartRow, RunRow } from "./db"
import { HttpError } from "./http"
import { partsOf } from "./parts"
import { specOf } from "./runs"

type Owner = Readonly<{ id: string; keyId: string }>
export const runLogsPrefixOf = (keyId: string): string => `run-logs/${keyId}/`
export const runLogPrefixOf = (run: Owner): string => `${runLogsPrefixOf(run.keyId)}${run.id}/`
const keyOf = (run: Owner, part: number) => `${runLogPrefixOf(run)}${part}.json`

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(PartJournal))

const unavailable = (run: Owner, cause: unknown): HttpError => {
  console.error(JSON.stringify({ event: "run_journal_storage", run_id: run.id, cause: String(cause) }))
  return new HttpError(503, "storage_unavailable", "The storage of the run's journal does not answer: retry shortly.")
}

const readPart = async (bucket: R2Bucket, run: Owner, part: number): Promise<PartJournal> => {
  const text = await bucket.get(keyOf(run, part)).then((object) => object?.text())
  return text === undefined ? NO_JOURNAL : Option.getOrElse(decode(text), () => NO_JOURNAL)
}

export async function addToJournal(bucket: R2Bucket, run: RunRow, part: number, packet: LogPacket): Promise<void> {
  const spec = specOf(run)
  const machines = spec.machines ?? spec.regions?.length ?? 1
  try {
    const stored = await readPart(bucket, run, part)
    const next = withPacket(stored, packet, machines)
    if (next !== stored)
      await bucket.put(keyOf(run, part), JSON.stringify(next), { httpMetadata: { contentType: "application/json" } })
  } catch (error) {
    throw unavailable(run, error)
  }
}

const coordinationKeyOf = (run: Owner) => `${runLogPrefixOf(run)}coordinator.json`

/** Счёт координатора — в ленту прогона. Не записался — прогон закрывается и без него. */
export async function keepCoordination(
  bucket: R2Bucket,
  run: Owner,
  { counts, t0Ms }: Pick<Meta, "counts" | "t0Ms">,
  now: number,
): Promise<void> {
  if (counts === undefined || t0Ms === undefined) return
  const { framesLate, framesDropped, d1Reads, gaps, gapsTotal } = counts
  const more = gapsTotal > gaps.length ? ` and ${gapsTotal - gaps.length} more` : ""
  const events: RunEvent[] = [
    ...(gaps[0] === undefined
      ? []
      : [
          {
            type: "invalid_seconds" as const,
            at_ms: t0Ms + gaps[0] * 1000,
            text: `not every machine reported: second ${gaps.map((k) => k + 1).join(", ")}${more}`,
          },
        ]),
    {
      type: "coordination",
      at_ms: now,
      text: `frames_late ${framesLate}, frames_dropped ${framesDropped}, d1_reads ${d1Reads}`,
    },
  ]
  await bucket
    .put(coordinationKeyOf(run), JSON.stringify(events), { httpMetadata: { contentType: "application/json" } })
    .catch((cause) => void unavailable(run, cause))
}

const decodeEvents = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(RunEvent)))

const coordinationOf = async (bucket: R2Bucket, run: Owner): Promise<ReadonlyArray<RunEvent>> => {
  const text = await bucket.get(coordinationKeyOf(run)).then((object) => object?.text())
  return text === undefined ? [] : Option.getOrElse(decodeEvents(text), () => [])
}

/** Что о прогоне знает сервис: просьбу остановить, потерянные машины, а у прежнего движка — начало и конец. */
function ownEvents(run: RunRow, parts: ReadonlyArray<RunPartRow>): RunEvent[] {
  const startedMs = run.t0Ms ?? run.claimedAt
  return [
    ...(startedMs === null ? [] : [{ type: "run_started" as const, at_ms: startedMs, text: "" }]),
    ...(run.stopRequestedAt === null
      ? []
      : [{ type: "stop_requested" as const, at_ms: run.stopRequestedAt, text: "" }]),
    ...parts
      .filter(({ status }) => status === "lost")
      .map(({ part, region, finishedAt, exitReason }) => ({
        type: "part_lost" as const,
        at_ms: finishedAt ?? run.finishedAt ?? run.createdAt,
        part,
        region,
        text: exitReason ?? "the machine stopped answering",
      })),
    ...(run.finishedAt === null
      ? []
      : [{ type: "run_finished" as const, at_ms: run.finishedAt, text: run.error ?? run.status }]),
  ]
}

export async function readJournal(
  env: Pick<Env, "DB" | "REPORTS">,
  run: RunRow,
): Promise<{ journal: RunJournal; machines: ReadonlyArray<Machine> }> {
  const parts = await partsOf(env.DB, run.id)
  const [coordination, ...machines] = await Promise.all([
    parts.length > 1 ? coordinationOf(env.REPORTS, run) : [],
    ...parts.map(async ({ part, region }) => ({ part, region, journal: await readPart(env.REPORTS, run, part) })),
  ] as const).catch((error) => {
    throw unavailable(run, error)
  })
  return {
    journal: runJournal({ id: run.id, startedMs: run.t0Ms ?? run.claimedAt ?? undefined }, machines, [
      ...ownEvents(run, parts),
      ...coordination,
    ]),
    machines,
  }
}

/** Лента для отчёта: без неё отчёт всё равно открывается. */
export const tapeOf = (env: Pick<Env, "DB" | "REPORTS">, run: RunRow): Promise<RunJournal | undefined> =>
  readJournal(env, run).then(
    ({ journal }) => journal,
    () => undefined,
  )
