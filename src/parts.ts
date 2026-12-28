// Части прогона: каждая часть — машина со своей долей плана,
// своим одноразовым токеном и своим результатом. У прогона на одной машине одна часть: она стартует при claim.
// Переходы частей решает модель (`ClaimPart`, `EndPart`, агрегат `Part`), их статусы в D1 пишет её проекция.
// Несколько частей ведёт RunCoordinator: общий старт после claim всех, бакеты, затем результаты и склейка;
// не вошедшая в барьер часть — прогон закрыт с полным возвратом.
import { failedSetup } from "../shared/analysis/setups"
import { and, eq } from "drizzle-orm"
import { Option, Schema } from "effect"
import { dbOf, runParts, runs, type RunPartRow } from "./db"
import { generatorAbortMessage, partLostMessage } from "./feedback"
import type { Launcher } from "./fly"
import type { CreditsPort } from "./credits"
import { capturedOf } from "./debug-store"
import { RunId } from "../shared/credits"
import { HttpError, sha256Hex } from "./http"
import { measuredView } from "../shared/analysis/measured"
import { engineVersionsOf, mergeSummaries, type RunPartResult } from "./merge"
import {
  closeRun,
  findRun,
  hasParts,
  SELF_STOP_EXIT_CODE,
  stoppedItself,
  specOf,
  type GeneratorExit,
  type JobPayload,
  type PublicRunSpec,
  unstashJob,
} from "./runs"
import type { Summary } from "./schema"
import { withComparison } from "./comparison"
import { comparabilityColumnsOf } from "../shared/analysis/comparability"
import type { LiveStage } from "../shared/analysis/progress"
import { SearchSummary } from "../shared/analysis/summary"
import { jobPayloadOf } from "./stored"
import { dropUnlinked, putSummary, readSummary } from "./summary-store"

export const partsOf = (d1: D1Database, runId: string): Promise<RunPartRow[]> =>
  dbOf(d1).select().from(runParts).where(eq(runParts.runId, runId)).orderBy(runParts.part)

/** Часть прогона по одноразовому токену её машины; undefined — токен не от части этого прогона. */
export async function partByToken(d1: D1Database, runId: string, token: string): Promise<RunPartRow | undefined> {
  const [part] = await dbOf(d1)
    .select()
    .from(runParts)
    .where(and(eq(runParts.runId, runId), eq(runParts.tokenHash, await sha256Hex(token))))
    .limit(1)
  return part
}

/**
 * Машина части забирает задание: тот же spec, что у остальных, и её доля плана. Пускает её модель (`ClaimPart` по
 * ставке части): прогон ещё не начат, не остановлен и срок приёма не вышел — у прогона из нескольких частей до
 * закрытия приёма перед общим стартом, у одной машины в окне START_GRACE_MS от заявки. Отметку части, старт одной
 * машины и стирание задания пишет проекция до ответа.
 */
export async function claimPartJob(
  env: Pick<Env, "DB" | "REPORTS">,
  credits: CreditsPort,
  part: RunPartRow,
  now: number,
): Promise<JobPayload> {
  const run = await findRun(dbOf(env.DB), part.runId)
  const spec = run === null ? undefined : specOf(run)
  const unavailable = () => new HttpError(410, "job_unavailable", "No job: the run is not waiting for a generator.")
  if (run === null || spec === undefined || run.status !== "starting" || run.jobPayload === null) throw unavailable()
  // Spec из R2 — до отметки части: без него часть не забрала задание, и машина повторяет запрос.
  const payload = await unstashJob(env.REPORTS, jobPayloadOf(run.jobPayload))
  // Часть забирает задание один раз: другой запрос той же части (свой `by`) задания не получит.
  const claimed = await credits.claimPart({
    runId: RunId.make(part.runId),
    part: part.part,
    rate: part.creditsPerMinute,
    at: now,
    by: crypto.randomUUID(),
  })
  if (claimed._tag !== "Claimed") throw unavailable()
  if (!hasParts(spec)) return payload
  const parts = await partsOf(env.DB, part.runId)
  // Последовательность долей у всех машин одна: по ней движок делит прибытия без пересечений.
  const share = { executionSegment: part.segment, executionSegmentSequence: sequenceOf(parts) }
  return { ...payload, plan: { ...payload.plan, ...share }, coordinator: true, part: part.part }
}

/** Границы долей всех частей: `0,3/5,9/10,1`. */
function sequenceOf(parts: ReadonlyArray<RunPartRow>): string {
  const marks = [parts[0]!.segment.split(":")[0]!, ...parts.map((part) => part.segment.split(":")[1]!)]
  return marks.join(",")
}

/** Имя части в сообщениях: регион, а у нескольких частей одного региона (media-machines) — «fra #k» по номеру части. */
export const partLabel = (
  parts: ReadonlyArray<Pick<RunPartRow, "region" | "part">>,
  part: Pick<RunPartRow, "region" | "part">,
): string =>
  parts.filter((other) => other.region === part.region).length > 1 ? `${part.region} #${part.part + 1}` : part.region

/**
 * Сводка машины, как её хранит Worker. Пометки обрыва, сравнения, разброса и таблицы регионов ставит только Worker,
 * долю плана у ступени — только склейка регионов. Остановку (slo_stop, target_stop) сводка несёт только вместе с
 * кодом 99. Сбой setup — ошибка сценария клиента: нагрузка не шла, и без setup не шёл фон.
 */
export function storedResultOf(summary: Summary, generator: GeneratorExit): Summary {
  const {
    generator_abort: _abort,
    previous: _previous,
    regions: _regions,
    noise: _noise,
    slo_stop,
    target_stop,
    generator_stop,
    scenario_stop,
    stages,
    ...rest
  } = summary
  const measured: Summary = {
    ...rest,
    ...(stages === undefined ? {} : { stages: stages.map(({ share: _share, ...stage }) => stage) }),
    ...(scenario_stop?.mode === "mark" ? { scenario_stop } : {}),
  }
  if (failedSetup(measured) !== undefined) {
    const { background: _background, background_iterations: _iterations, ...withoutBackground } = measured
    return withoutBackground
  }
  if (generator.exitCode !== SELF_STOP_EXIT_CODE) return measured
  return {
    ...measured,
    ...(slo_stop === undefined ? {} : { slo_stop }),
    ...(target_stop === undefined ? {} : { target_stop }),
    ...(generator_stop === undefined ? {} : { generator_stop }),
    ...(scenario_stop === undefined ? {} : { scenario_stop }),
  }
}

/**
 * Машина части кладёт свою сводку. Сводка и код выхода — в строку части, пока часть не закончилась; часть кончается
 * в модели (`EndPart{done}`). Прогон закрывается, когда результат прислали все части, либо сразу, если эта
 * остановилась сама или оборвалась (ненулевой код генератора): нагрузка без одной из частей уже не та, что заявлена,
 * остальные машины уничтожаются. Повтор результата части, которая уже закончилась, доводит закрытие, сорвавшееся после
 * приёма: иначе прогон, остановленный раньше срока, ждал бы сверки до конца плана.
 */
export async function acceptPartResult(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  part: RunPartRow,
  summary: Summary,
  now: number,
  generator: GeneratorExit,
  defer?: (work: Promise<unknown>) => void,
): Promise<void> {
  const stored = storedResultOf(summary, generator)
  const db = dbOf(env.DB)
  const notExpected = () => new HttpError(409, "result_not_expected", "Result rejected: the run is not in progress.")
  if (part.status === "done" && (await finalizeParts(env, launcher, credits, part.runId, now, { defer }))) return
  const run = await findRun(db, part.runId)
  if (run === null || part.status !== "running") throw notExpected()
  const summaryKey = await putSummary(env.REPORTS, "part-summaries", { keyId: run.keyId, runId: run.id }, stored)
  const written = await db
    .update(runParts)
    .set({ summaryKey, exitCode: generator.exitCode, exitReason: generator.reason ?? null })
    .where(and(eq(runParts.runId, part.runId), eq(runParts.part, part.part), eq(runParts.status, "running")))
    .run()
  if (written.meta.changes === 0) {
    await dropUnlinked(env.REPORTS, summaryKey)
    throw notExpected()
  }
  // Нагрузка шла (setup не упал), а снимков не было вовсе (короткий smoke): начало — выдача задания. Старт даёт
  // модель. После просьбы остановить его не просим: снимок без старта значит, что модель отказала, и прогон бесплатный.
  if (
    failedSetup(stored) === undefined &&
    // Обязательный приёмник отказал до нагрузки: платить не за что.
    generator.reason?.startsWith("export_unavailable:") !== true &&
    run.claimedAt !== null &&
    run.t0Ms === null &&
    run.stopRequestedAt === null
  ) {
    await credits.startRun({ runId: RunId.make(part.runId), t0: run.claimedAt })
  }
  const ended = await credits.endPart({
    runId: RunId.make(part.runId),
    part: part.part,
    rate: part.creditsPerMinute,
    outcome: "done",
    at: now,
  })
  if (ended._tag !== "Ended") throw notExpected()
  if (generator.exitCode === 0 && ended.remaining > 0) return
  await finalizeParts(env, launcher, credits, part.runId, now, { defer, fresh: new Map([[part.part, stored]]) })
}

/** Колонки `runs`, которые пишутся вместе с `summary_key`: числа для списков и признаки сравнимости. */
export const summaryNumbersOf = (summary: Summary) => {
  const { latency_ms, failed_rate } = measuredView(summary)
  return { p95Ms: latency_ms.p95, failedRate: failed_rate, ...comparabilityColumnsOf(summary) }
}

const decodeSearch = Schema.decodeUnknownOption(SearchSummary)

/** Итог поиска по решениям закрытых ступеней хода: поиск оборвался вместе с машиной, которая его судила. */
function searchFromStages(
  range: PublicRunSpec["search"],
  stages: ReadonlyArray<LiveStage>,
): Summary["search"] | undefined {
  const decisions = stages.flatMap(({ decision }) => (decision === undefined ? [] : [decision]))
  if (range === undefined || range === true || decisions.length === 0) return undefined
  const rates = (outcomes: ReadonlyArray<string>) =>
    decisions.flatMap(({ outcome, rps }) => (rps !== undefined && outcomes.includes(outcome) ? [rps] : []))
  // Как у движка: «не довёз» и «мало ответов» кончают поиск, но цель не провалила ступень.
  const [held, failed] = [rates(["pass"]), rates(["fail", "inconclusive", "target_stop"])]
  const last = decisions.at(-1)!.outcome
  return Option.getOrUndefined(
    decodeSearch({
      ...range,
      ...(held.length === 0 ? {} : { last_pass: Math.max(...held) }),
      ...(failed.length === 0 ? {} : { first_fail: Math.min(...failed) }),
      end: ["not_delivered", "too_few", "target_stop"].includes(last) ? last : "stopped",
      decisions,
    }),
  )
}

/**
 * Закрыть прогон из нескольких генераторов тем, что прислали части: склеить сводки,
 * записать прогон как done, уничтожить машины и вернуть остаток. Части без результата
 * помечаются потерянными. Повторный вызов безопасен: прогон закрывает только первый.
 * Возвращает false, если закрывать было нечего (ни одной сводки или прогон уже не идёт).
 */
export async function finalizeParts(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  runId: string,
  now: number,
  options: {
    defer?: ((work: Promise<unknown>) => void) | undefined
    /** Регион-виновник деградации: его видит только координатор. */
    attribution?: Summary["attribution"] | undefined
    /** Закрытые ступени из хода: по ним итог поиска, если сводка ведущей части пропала вместе с её машиной. */
    stages?: ReadonlyArray<LiveStage> | undefined
    /** Счёт кадров частей: им подписан регион, чья сводка не пришла. */
    partials?: ReadonlyMap<number, NonNullable<RunPartResult["partial"]>>
    /** Прогон продолжили без потерянной части. */
    wentOn?: boolean
    /** Сводки частей, только что записанные вызывающим: их не нужно читать из R2. */
    fresh?: ReadonlyMap<number, Summary>
  } = {},
): Promise<boolean> {
  const { defer, attribution, fresh, partials, stages = [], wentOn = false } = options
  const db = dbOf(env.DB)
  const run = await findRun(db, runId)
  if (run === null || run.status !== "running") return false
  // Сводка части записана, а её конец до модели не дошёл (координатор выселен, модель не ответила): довести сейчас.
  for (const part of await partsOf(env.DB, runId)) {
    if (part.summaryKey !== null && (part.status === "ready" || part.status === "running")) {
      await credits.endPart({
        runId: RunId.make(runId),
        part: part.part,
        rate: part.creditsPerMinute,
        outcome: "done",
        at: now,
      })
    }
  }
  const parts = await partsOf(env.DB, runId)
  // R2 не ответил — исключение, и закрытие повторят. Объекта нет или он испорчен — часть без результата: иначе прогон
  // не закрылся бы никогда.
  const summaries = new Map<number, Summary>()
  await Promise.all(
    parts.map(async (part) => {
      const own =
        part.status === "done" || part.status === "lost"
          ? (fresh?.get(part.part) ?? (await readSummary(env.REPORTS, part, runId)))
          : null
      if (own !== null) summaries.set(part.part, own)
    }),
  )
  const done = parts.filter((part) => summaries.has(part.part))
  // Одна машина — её сводка как есть: склейка пересчитала бы её и добавила таблицу регионов.
  const base =
    parts.length === 1
      ? summaries.get(parts[0]!.part)
      : mergeSummaries(
          parts.map((part) => {
            const partial = partials?.get(part.part)
            return {
              region: part.region,
              weight: part.weight,
              summary: summaries.get(part.part) ?? null,
              ...(partial === undefined ? {} : { partial }),
            }
          }),
          { wentOn },
        )
  if (base === undefined) return false
  const engines = engineVersionsOf([...summaries.values()])
  // Образ движка сменился между запусками частей: делят тики они по-разному, и складывать их числа нельзя было.
  if (engines.length > 1) console.error(JSON.stringify({ event: "mixed_engine_versions", run_id: runId, engines }))
  const search = base.search ?? searchFromStages(specOf(run).search, stages)
  // Каждая машина взяла свои первые провалы: сколько их осталось вместе, видно только по самим образцам.
  const captured = parts.length > 1 && base.captured !== undefined ? await capturedOf(env.REPORTS, run, now) : undefined
  const merged: Summary = {
    ...base,
    ...(captured === undefined ? {} : { captured }),
    ...(attribution === undefined ? {} : { attribution }),
    ...(search === undefined ? {} : { search }),
  }
  // Обрыв — ненулевой код генератора без остановки по SLO или из-за цели: о нём узнаёт оператор.
  // Сбой setup — исход сценария клиента, а не обрыв генератора.
  const aborted = done.find((part) => {
    const own = summaries.get(part.part)!
    if (failedSetup(own) !== undefined) return false
    return (part.exitCode ?? 0) !== 0 && !((part.exitCode ?? 0) === SELF_STOP_EXIT_CODE && stoppedItself(own))
  })
  const setupFailed = failedSetup(merged) !== undefined
  const lost = parts.filter((part) => !summaries.has(part.part))
  // Потерянной считается часть, которую не останавливали намеренно: если кто-то остановился сам
  // или оборвался, остальные машины уничтожает сам Worker.
  const stoppedOnPurpose = run.stopRequestedAt !== null || done.some((part) => (part.exitCode ?? 0) !== 0)
  const withAbort: Summary =
    aborted === undefined
      ? merged
      : {
          ...merged,
          generator_abort: {
            exit_code: aborted.exitCode!,
            ...(aborted.exitReason ? { reason: aborted.exitReason } : {}),
          },
        }
  // Прогон без нагрузки (упал setup), без цели, с потерянной частью или остановленный клиентом с прошлыми не сравнивается.
  const compared = await withComparison(
    db,
    env.REPORTS,
    run,
    withAbort,
    !(
      setupFailed ||
      merged.target_stop !== undefined ||
      merged.generator_stop !== undefined ||
      lost.length > 0 ||
      run.stopRequestedAt !== null
    ),
  )
  const summaryKey = await putSummary(env.REPORTS, "summaries", { keyId: run.keyId, runId }, compared)
  // Сводка — до закрытия, пока прогон идёт: закрыл его другой (остановка) — она остаётся у закрытого прогона.
  const written = await db
    .update(runs)
    .set({
      summaryKey,
      ...summaryNumbersOf(compared),
    })
    .where(and(eq(runs.id, runId), eq(runs.status, "running")))
    .run()
  if (written.meta.changes === 0) {
    await dropUnlinked(env.REPORTS, summaryKey)
    return false
  }
  // Прошлое закрытие записало сводку и не дошло до конца: прогон на неё больше не ссылается.
  if (run.summaryKey !== null) await dropUnlinked(env.REPORTS, run.summaryKey)
  const feedback = [
    ...(aborted === undefined
      ? []
      : [
          `${parts.length > 1 ? `${partLabel(parts, aborted)}: ` : ""}${generatorAbortMessage(aborted.exitCode!, aborted.exitReason ?? undefined)}`,
        ]),
    ...(lost.length > 0 && !stoppedOnPurpose ? [partLostMessage(lost.map((part) => partLabel(parts, part)))] : []),
  ]
  // Исход (done или stopped после просьбы) и списание выбирает модель; части, которые ещё шли, заканчиваются сейчас.
  return closeRun(env, launcher, credits, run, { path: "result", now, feedback, defer })
}
