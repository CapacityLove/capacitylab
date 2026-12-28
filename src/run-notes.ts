// Имя, заметка и отметки прогона (`report.notes`): правит владелец ключом с `runs:write`.
import { and, asc, count, eq } from "drizzle-orm"
import { RUN_MARKS_MAX, type RunMark } from "../shared/analysis/note"
import type { MarkInput, RunPatch } from "../shared/requests"
import { isActiveRun, runMarks, runs, type Db, type RunRow } from "./db"
import { HttpError, randomToken } from "./http"
import { serverMetricsOf } from "./server-metrics"
import type { ServerMetrics } from "../shared/analysis/server-metrics"

/** Прогон вместе с отметками и показателями серверов: страницам и отчёту. */
export type AnnotatedRun = RunRow & {
  readonly marks?: ReadonlyArray<RunMark>
  readonly serverMetrics?: ServerMetrics | undefined
}

export const marksOf = async (db: Db, runId: string) =>
  (await db.select().from(runMarks).where(eq(runMarks.runId, runId)).orderBy(asc(runMarks.atMs), asc(runMarks.id))).map(
    presentMark,
  )

const presentMark = (row: typeof runMarks.$inferSelect) => ({
  id: row.id,
  at_ms: row.atMs,
  text: row.text,
  created_at: new Date(row.createdAt).toISOString(),
})

export const annotated = async (db: Db, run: RunRow): Promise<AnnotatedRun> => ({
  ...run,
  marks: await marksOf(db, run.id),
  serverMetrics: await serverMetricsOf(db, run.id),
})

export async function patchRun(db: Db, run: RunRow, patch: typeof RunPatch.Type, now: number): Promise<RunRow> {
  const set = {
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.note === undefined ? {} : { note: patch.note || null }),
  }
  if (Object.keys(set).length === 0) return run
  await db
    .update(runs)
    .set({ ...set, editedAt: now })
    .where(eq(runs.id, run.id))
  return { ...run, ...set }
}

/** Отметка — внутри нагрузки: от её начала до конца прогона (у идущего — до этой минуты). */
export async function addMark(db: Db, run: RunRow, input: typeof MarkInput.Type, now: number) {
  const start = run.t0Ms ?? run.claimedAt
  const end = isActiveRun(run.status) ? now : (run.finishedAt ?? now)
  if (start === null || input.at_ms > end - start)
    throw new HttpError(
      400,
      "mark_outside_run",
      start === null
        ? "The load of this run has not started: there is nothing to mark."
        : `The mark is after the end of the run: it had ${Math.max(0, Math.floor((end - start) / 1000))} s of load.`,
    )
  const [have] = await db.select({ n: count() }).from(runMarks).where(eq(runMarks.runId, run.id))
  if ((have?.n ?? 0) >= RUN_MARKS_MAX)
    throw new HttpError(409, "too_many_marks", `A run has up to ${RUN_MARKS_MAX} marks: delete one first.`)
  const row = {
    id: `mrk_${randomToken(8)}`,
    runId: run.id,
    atMs: input.at_ms,
    text: input.text.trim(),
    createdAt: now,
  }
  await db.insert(runMarks).values(row)
  return presentMark(row)
}

export async function removeMark(db: Db, run: RunRow, markId: string) {
  const removed = await db
    .delete(runMarks)
    .where(and(eq(runMarks.id, markId), eq(runMarks.runId, run.id)))
    .returning({ id: runMarks.id })
  if (removed.length === 0) throw new HttpError(404, "mark_not_found", "This run has no such mark.")
  return { run_id: run.id, mark_id: markId, removed: true as const }
}
