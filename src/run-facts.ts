// Признаки прогона, по которым ищут запросы D1: колонки `runs` и строки run_targets, run_regions, run_tags. Их пишет
// та же вставка, что и `spec`, а spec после неё не меняется: SQL ищет по ним, а не по JSON спецификации.
import { and, eq, exists, inArray, or, sql, type SQL } from "drizzle-orm"
import { rowFields, runLoad, runRegions, runs, runTags, runTargets, type Db } from "./db"
import type { PublicRunSpec } from "./runs"

export type RunFacts = {
  columns: {
    smoke: boolean
    targetOrigin: string
    title: string | null
    digest: string
    profile: string | null
    runSeconds: number
    source: "own_machine" | null
  }
  targets: string[]
  regions: string[]
  tags: string[]
}

/** Профиль из команды клиента: `capacitylab-load run --profile release …` (cli/passport.ts, `commandLine`). */
const profileOf = (spec: PublicRunSpec): string | null =>
  / --profile[ =](\S{1,64})(?: |$)/u.exec(spec.client?.command ?? "")?.[1] ?? null

export const runFactsOf = (spec: PublicRunSpec): RunFacts => ({
  columns: {
    smoke: spec.smoke,
    targetOrigin: spec.target_origin,
    title: spec.title ?? null,
    digest: spec.digest,
    profile: profileOf(spec),
    runSeconds: Math.ceil(spec.duration_s + (spec.overhead_s ?? 0) + (spec.drain_s ?? 0)),
    source: spec.source ?? null,
  },
  targets: [...new Set(spec.target_origins ?? [spec.target_origin])],
  regions: [
    ...new Set([
      ...(spec.region === undefined ? [] : [spec.region]),
      ...(spec.regions ?? []).map((share) => share.region),
    ]),
  ],
  tags: [...new Set(spec.tags ?? [])],
})

/**
 * Строки признаков вставляются в той же транзакции и только вместе с прогоном: из `runs`, где он уже есть. Запросы
 * drizzle — thenable: их строят синхронно, а не в async-функции.
 */
export const factInserts = (
  db: Db,
  runId: string,
  facts: RunFacts,
  load: { hosts: ReadonlyArray<string>; requestRate: number },
) => [
  ...load.hosts.map((host) =>
    db.insert(runLoad).select(
      db
        .select(rowFields(runLoad, { runId, host, requestRate: load.requestRate }))
        .from(runs)
        .where(eq(runs.id, runId)),
    ),
  ),
  ...facts.targets.map((origin) =>
    db
      .insert(runTargets)
      .select(db.select(rowFields(runTargets, { runId, origin })).from(runs).where(eq(runs.id, runId))),
  ),
  ...facts.regions.map((region) =>
    db
      .insert(runRegions)
      .select(db.select(rowFields(runRegions, { runId, region })).from(runs).where(eq(runs.id, runId))),
  ),
  ...facts.tags.map((tag) =>
    db.insert(runTags).select(db.select(rowFields(runTags, { runId, tag })).from(runs).where(eq(runs.id, runId))),
  ),
]

/** У прогона `runs` есть метка `tag`. */
export const taggedWith = (db: Db, tag: string): SQL =>
  exists(
    db
      .select({ tag: runTags.tag })
      .from(runTags)
      .where(and(eq(runTags.runId, runs.id), eq(runTags.tag, tag))),
  )

/** Среди хостов прогона есть `host`: имя или имя с портом, схема любая. */
export const onHost = (db: Db, host: string): SQL =>
  exists(
    db
      .select({ origin: runTargets.origin })
      .from(runTargets)
      .where(
        and(
          eq(runTargets.runId, runs.id),
          or(
            sql`substr(${runTargets.origin}, instr(${runTargets.origin}, '://') + 3) = ${host}`,
            sql`substr(${runTargets.origin}, instr(${runTargets.origin}, '://') + 3) LIKE ${`${host.replace(/[\\%_]/gu, (c) => `\\${c}`)}:%`} ESCAPE '\\'`,
          ),
        ),
      ),
  )

/** Строки признаков прогонов, которые удаляются: `of` выбирает их по колонке run_id. */
export const factDeletes = (
  db: Db,
  of: (
    runId: typeof runTargets.runId | typeof runRegions.runId | typeof runTags.runId | typeof runLoad.runId,
  ) => SQL | undefined,
) => [
  db.delete(runTargets).where(of(runTargets.runId)),
  db.delete(runLoad).where(of(runLoad.runId)),
  db.delete(runRegions).where(of(runRegions.runId)),
  db.delete(runTags).where(of(runTags.runId)),
]

/** Признаки прогонов по их id. */
export const factDeletesOf = (db: Db, runIds: string[]) => factDeletes(db, (column) => inArray(column, runIds))
