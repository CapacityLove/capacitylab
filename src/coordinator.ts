// RunCoordinator — Durable Object прогона. У прогона на одной машине он только хранит ход (`coordinator/solo.ts`), а
// прогон из нескольких машин ведёт: принимает сообщения частей и исполняет решения переходов
// (`coordinator/step.ts`) — отправляет команды, ставит будильник, зовёт модель, D1, R2 и Fly.
import { failedSetup } from "../shared/analysis/setups"
import { DurableObject } from "cloudflare:workers"
import { and, eq, inArray } from "drizzle-orm"
import { Result, Schema } from "effect"
import { BucketFrame, FRAME_MAX_BYTES, type CoordinatorCommand } from "../shared/bucket"
import type { Summary } from "../shared/analysis/summary"
import { RunId } from "../shared/credits"
import { liveStateOf, type LiveState } from "./coordinator/live"
import { takeCommands } from "./coordinator/stages"
import { addControl, keepSnapshot, nextControl, type SoloControl, soloLiveOf, type SoloRun } from "./coordinator/solo"
import type { ControlOrder } from "../shared/live-control"
import { type Disarm, countsOf, newPart, type OpenSecond, type PartState, type Stored } from "./coordinator/state"
import {
  nextAlarm,
  step,
  type CoordinatorEffect,
  type CoordinatorEvent,
  type PartEvent,
  partialsOf,
} from "./coordinator/step"
import { creditsOf, type CreditsPort } from "./credits"
import { dbOf, runParts, runs, type RunRow } from "./db"
import { noResultMessage } from "./feedback"
import type { Launcher } from "./fly"
import { finalizeParts, partLabel, partsOf, summaryNumbersOf } from "./parts"
import { closeRun, findRun, hasParts, SELF_STOP_EXIT_CODE, specOf, stoppedItself } from "./runs"
import { bearer, sha256Hex } from "./http"
import { keepCoordination } from "./journal-store"
import { dropUnlinked, putSummary } from "./summary-store"
import { launcherOf, workerRuntime } from "./worker-runtime"

const decodeBucketFrame = Schema.decodeUnknownResult(BucketFrame)

const START_RETRY_MS = 300
/** D1 не ответил будильнику: когда проверить прогон снова. */
const ALARM_RETRY_MS = 5_000
/** Как часто проверять, нужен ли ещё ход прогона на одной машине. */
const SOLO_CHECK_MS = 3_600_000
/** Сколько после конца хранить ход прогона, который остался без сводки: больше о нём ничего нет. */
const SOLO_KEEP_MS = 30 * 86_400_000

/**
 * Модель и машины для RunCoordinator. У DO нет контекста запроса, через который их подают тесты: `fakeLauncher`
 * (test/helpers.ts) ставит сюда порты своего теста (DO живёт в том же изоляте).
 */
export const coordinatorPorts: {
  credits: (env: { CREDITS: Fetcher }) => CreditsPort
  launcher: (env: Env) => Launcher
} = { credits: creditsOf, launcher: (env) => launcherOf(env, workerRuntime(env)) }

export const NO_LIVE: LiveState = { points: [], snapshot: {}, stages: [] }

export type CoordinatorStub = {
  fetch(request: Request): Promise<Response>
  getLiveState(runId: string): Promise<LiveState>
  /** Снимок прогона на одной машине. */
  /** Ответ — следующая команда машине. */
  keepSnapshot(runId: string, snapshot: Record<string, unknown>): Promise<SoloControl | undefined>
  /** Момент, с которого команда действует, мс; null — прогон уже не ведёт нагрузку или команд слишком много. */
  control(runId: string, command: ControlOrder, t0Ms: number, now: number): Promise<number | null>
  submitResult(
    runId: string,
    part: number,
    summary: Summary,
    exit: { exitCode: number; reason?: string },
  ): Promise<void>
  stop(runId: string, graceMs?: number): Promise<void>
  /** Команда старта; ответ — момент общего старта, мс, null — прогон её больше не ждёт. */
  start(runId: string): Promise<number | null>
}

export function coordinatorStub(env: Pick<Env, "RUN_COORDINATOR">, runId: string): CoordinatorStub {
  return env.RUN_COORDINATOR.get(env.RUN_COORDINATOR.idFromName(runId)) as unknown as CoordinatorStub
}

/** Ход прогона для API и кабинета; координатор не ответил — пусто: прогон идёт и без его хода. */
export async function liveStateOfRun(env: Pick<Env, "RUN_COORDINATOR">, run: Pick<RunRow, "id">): Promise<LiveState> {
  try {
    return await coordinatorStub(env, run.id).getLiveState(run.id)
  } catch (error) {
    console.log(JSON.stringify({ event: "coordinator_live_failed", run_id: run.id, cause: String(error) }))
    return NO_LIVE
  }
}

const bodyOf = (bytes: ArrayBuffer): Record<string, unknown> => {
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const isLive = (run: RunRow | null): run is RunRow =>
  run !== null && (run.status === "starting" || run.status === "running")

/** Части, секунды и замеры лежат по одному под ключом: значение ключа — не больше 2 МБ, а машин бывает пятьдесят. */
const PART = "part/"
const OPEN = "second/"
const EVIDENCE = "sum/"

/** Отпечатки токенов частей: по ним координатор узнаёт отправителя без базы. */
type PartTokens = Readonly<Record<string, number>>

/** Столько работы кадров и опросов может пропасть с перезапуском объекта. */
const SAVE_EVERY_MS = 1_000

/** Кадр и опрос только прибавляют счёт: их не записывают поодиночке. Остальное после перезапуска взять неоткуда. */
const countsOnly = (event: CoordinatorEvent): boolean =>
  event.type === "part" &&
  (event.message.type === "heard" ||
    (event.message.type === "poll" && !event.message.again) ||
    (event.message.type === "frame" && event.message.frame.order === undefined))

export class RunCoordinator extends DurableObject<Env> {
  private chain: Promise<void> = Promise.resolve()
  /** Состояние живёт здесь; в хранилище — для перезапуска. */
  private state: Stored | undefined
  private saved = { at: 0, sealedK: -1 }
  private tokens: PartTokens | undefined
  /** Прогон закончен или без координатора: следующее сообщение базу не спросит. */
  private over: "closed" | "solo" | undefined
  /** Ключи секунд, которые лежат в хранилище. */
  private kept: ReadonlySet<string> = new Set()

  /** Сериализует обработку событий DO: между await D1/хранилища сообщения не перемешивают state. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work)
    this.chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private load(): Stored | undefined {
    return (this.state ??= this.stored())
  }

  private stored(): Stored | undefined {
    const { kv } = this.ctx.storage
    const meta = kv.get<Stored["meta"]>("meta")
    if (meta === undefined) return undefined
    const parts = [...kv.list<PartState>({ prefix: PART })]
    const open = [...kv.list<OpenSecond>({ prefix: OPEN })]
    const evidence = [...kv.list<Stored["evidence"][number]>({ prefix: EVIDENCE })]
    this.kept = new Set([...open, ...evidence].map(([key]) => key))
    return {
      meta,
      // Прогон, начатый прежней версией, держал все части под одним ключом.
      parts:
        parts.length === 0
          ? (kv.get<Stored["parts"]>("parts") ?? {})
          : Object.fromEntries(parts.map(([key, part]) => [key.slice(PART.length), part])),
      open: Object.fromEntries(open.map(([, second]) => [second.k, second])),
      timeline: kv.get<Stored["timeline"]>("timeline") ?? [],
      evidence: evidence.map(([, second]) => second).sort((a, b) => a.k - b.k),
    }
  }

  private save(state: Stored): void {
    const { kv } = this.ctx.storage
    kv.put("meta", state.meta)
    kv.put("timeline", state.timeline)
    for (const [key, part] of Object.entries(state.parts)) kv.put(`${PART}${key}`, part)
    const items = new Map<string, unknown>([
      ...Object.values(state.open).map((second) => [`${OPEN}${second.k}`, second] as const),
      ...state.evidence.map((second) => [`${EVIDENCE}${second.k}`, second] as const),
    ])
    // Закрытая сумма не меняется, открытая секунда растёт с каждым кадром.
    for (const [key, value] of items) if (key.startsWith(OPEN) || !this.kept.has(key)) kv.put(key, value)
    for (const key of this.kept) if (!items.has(key)) kv.delete(key)
    this.kept = new Set(items.keys())
    this.saved = { at: Date.now(), sealedK: state.meta.sealedK }
  }

  /** Состояние прогона из частей; в первый раз собирается из D1. undefined — вести нечего: закрыт или без частей. */
  private async open(runId: string): Promise<Stored | undefined> {
    const known = this.load()
    if (known !== undefined) return known
    if (this.over !== undefined) return undefined
    const run = await findRun(dbOf(this.env.DB), runId)
    if (run !== null) this.over = hasParts(specOf(run)) ? (isLive(run) ? undefined : "closed") : "solo"
    if (!isLive(run) || !hasParts(specOf(run))) return undefined
    const rows = await partsOf(this.env.DB, runId)
    this.tokens = Object.fromEntries(rows.map(({ part, tokenHash }) => [tokenHash, part]))
    this.ctx.storage.kv.put("tokens", this.tokens)
    const now = Date.now()
    const status = run.status === "running" ? "running" : "starting"
    const state: Stored = {
      meta: {
        runId,
        status,
        createdAt: run.createdAt,
        sealedK: -1,
        stages: [],
        ...(specOf(run).armed === undefined ? {} : { armedWaitMs: specOf(run).armed!.max_wait_s * 1000 }),
        ...(specOf(run).on_part_lost === "continue" ? { keepGoing: true } : {}),
        ...(run.stopRequestedAt === null ? {} : { stoppedAt: run.stopRequestedAt }),
        ...(run.stopRequestedAt === null || run.stopGraceMs === null ? {} : { stopGraceMs: run.stopGraceMs }),
      },
      parts: Object.fromEntries(
        rows.map((row) => [
          String(row.part),
          newPart({ label: partLabel(rows, row), weight: row.weight, status, lastSeen: now }),
        ]),
      ),
      open: {},
      timeline: [],
      evidence: [],
    }
    countsOf(state.meta).d1Reads += 2
    this.state = state
    this.save(state)
    await this.wake(state)
    return state
  }

  private async wipe(): Promise<void> {
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.state = undefined
    this.over = "closed"
    this.kept = new Set()
  }

  /**
   * Одно событие: переход, запись, будильник, эффекты. Ответ — команды части, приславшей сообщение.
   * Кадры и опросы записываются раз в секунду и с закрытием секунды: перезапуск теряет не больше открытой секунды.
   * Состояние записано до эффектов: упавшее закрытие повторит будильник (`meta.closing`).
   */
  private async apply(stored: Stored, event: CoordinatorEvent, now = Date.now()): Promise<CoordinatorCommand[]> {
    const { state, effects } = step(stored, event, now)
    const answer = event.type === "part" ? takeCommands(state, event.part) : []
    this.state = state
    const fresh = state.meta.sealedK === this.saved.sealedK && Date.now() - this.saved.at < SAVE_EVERY_MS
    if (!countsOnly(event) || effects.length > 0 || !fresh) this.save(state)
    await this.wake(state)
    for (const effect of effects) await this.perform(state, effect, now)
    return answer
  }

  /** Будильник только приближают: сработав раньше срока, он ничего не меняет и встаёт на новый. */
  private async wake(state: Stored): Promise<void> {
    const at = nextAlarm(state)
    if (at === undefined) return
    const set = await this.ctx.storage.getAlarm()
    if (set === null || at < set) await this.ctx.storage.setAlarm(at)
  }

  private async perform(state: Stored, effect: CoordinatorEffect, now: number): Promise<void> {
    const { runId } = state.meta
    console.log(JSON.stringify({ event: `coord_${effect.type}`, run_id: runId }))
    switch (effect.type) {
      case "ask_start":
        // Вне очереди `serial()`: ack бакетов не ждёт модель.
        return this.ctx.waitUntil(this.startInModel(runId, effect.t0))
      case "await_start":
        return this.awaitStart(runId, effect.at)
      case "close_disarmed":
        return this.closeDisarmed(runId, effect.reason, effect.missing, now)
      case "end_part":
        return this.ctx.waitUntil(this.endPart(runId, effect.part, effect.outcome, now))
      case "close_unstarted":
        return this.closeUnstarted(runId, effect.missing, now)
      case "close_failed_setup":
        return this.closeFailedSetup(runId, effect.summary)
      case "finalize":
        return this.finalize(state)
    }
  }

  private runIdFromRequest(request: Request): string {
    const path = new URL(request.url).pathname.split("/").filter(Boolean)
    return path[0] === "runs" ? (path[1] ?? "") : ""
  }

  /** Чей это токен. База нужна один раз: на первом сообщении после старта объекта, если отпечатков нет в хранилище. */
  private async partOf(runId: string, token: string): Promise<number | undefined> {
    this.tokens ??= this.ctx.storage.kv.get<PartTokens>("tokens")
    if (this.tokens === undefined) {
      const rows = await partsOf(this.env.DB, runId)
      if (this.state !== undefined) countsOf(this.state.meta).d1Reads += 1
      if (rows.length === 0) return undefined
      this.tokens = Object.fromEntries(rows.map(({ part, tokenHash }) => [tokenHash, part]))
    }
    const hash = await sha256Hex(token)
    return Object.hasOwn(this.tokens, hash) ? this.tokens[hash] : undefined
  }

  /** Коды ответа без тела объясняет клиенту маршрут (`src/app.ts`). */
  async fetch(request: Request): Promise<Response> {
    return this.serial(async () => {
      const runId = this.runIdFromRequest(request)
      if (runId === "") return new Response("bad coordinator request", { status: 400 })
      const state = await this.open(runId)
      const part = await this.partOf(runId, bearer(request) ?? "")
      if (part === undefined) return new Response(null, { status: 401 })
      if (this.over === "solo") return new Response(null, { status: 410 })
      const bytes = await request.arrayBuffer()
      const body = bodyOf(bytes)
      if (body.schema === "capacitylab.bucket/1" && bytes.byteLength > FRAME_MAX_BYTES) {
        console.log(JSON.stringify({ event: "coord_frame_too_large", run_id: runId, part, bytes: bytes.byteLength }))
        return new Response(null, { status: 413 })
      }
      if (state === undefined) return Response.json([])
      return Response.json(await this.hear(state, part, body))
    })
  }

  private async hear(state: Stored, part: number, body: Record<string, unknown>): Promise<CoordinatorCommand[]> {
    const { runId } = state.meta
    try {
      return await this.apply(state, { type: "part", part, message: this.decode(runId, part, body) })
    } catch (error) {
      console.log(JSON.stringify({ event: "coord_error", run_id: runId, part, type: body.type, cause: String(error) }))
      throw error
    }
  }

  private decode(runId: string, part: number, body: Record<string, unknown>): PartEvent {
    if (body.schema === "capacitylab.bucket/1") {
      // Кадр — недоверенный ввод: битый в состояние не попадает.
      const frame = decodeBucketFrame(body)
      if (Result.isSuccess(frame)) return { type: "frame", frame: frame.success }
      const cause = frame.failure.message.slice(0, 300)
      console.log(JSON.stringify({ event: "coord_bad_frame", run_id: runId, part, cause }))
      return { type: "heard" }
    }
    switch (body.type) {
      case "sync":
        return { type: "sync", clientSendMs: Number(body.client_send_ms ?? 0) }
      case "poll":
        return { type: "poll", again: body.again === true }
      case "setup_done":
        return body.ok === true
          ? {
              type: "setup_done",
              ok: true,
              outputs: (body.outputs as Record<string, Record<string, unknown>> | null | undefined) ?? {},
            }
          : { type: "setup_done", ok: false, summary: body.summary as Summary | undefined }
      case "drained":
        return { type: "drained", selfStop: body.self_stop === true }
      case "teardown_done":
        return { type: "teardown_done" }
      default:
        return { type: "heard" }
    }
  }

  async alarm(): Promise<void> {
    return this.serial(async () => {
      const soloId = this.ctx.storage.kv.get<string>("solo_id")
      const state = this.load()
      const runId = soloId ?? state?.meta.runId
      if (runId === undefined) return
      let run: RunRow | null
      try {
        run = await findRun(dbOf(this.env.DB), runId)
      } catch (error) {
        console.log(JSON.stringify({ event: "coord_alarm_failed", run_id: runId, cause: String(error) }))
        return this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_MS)
      }
      if (state === undefined) return this.checkSolo(run)
      countsOf(state.meta).d1Reads += 1
      // Прогон мог закрыть и cron (`reconcile`): вести больше нечего.
      if (!isLive(run)) return this.wipe()
      await this.apply(state, { type: "alarm" })
    })
  }

  async stop(runId: string, graceMs?: number): Promise<void> {
    return this.serial(async () => {
      const state = await this.open(runId)
      if (state !== undefined)
        await this.apply(state, { type: "stop", ...(graceMs === undefined ? {} : { grace_ms: graceMs }) })
    })
  }

  async start(runId: string): Promise<number | null> {
    return this.serial(async () => {
      const state = await this.open(runId)
      if (state === undefined) return null
      await this.apply(state, { type: "start" })
      const meta = this.load()?.meta
      return meta?.closing === undefined && meta?.disarm === undefined ? (meta?.startingAt ?? null) : null
    })
  }

  async getLiveState(runId: string): Promise<LiveState> {
    return this.serial(async () => {
      const solo = this.ctx.storage.kv.get<SoloRun>("solo")
      if (solo !== undefined) return soloLiveOf(solo)
      const state = await this.open(runId)
      return state === undefined ? NO_LIVE : liveStateOf(state)
    })
  }

  async control(runId: string, command: ControlOrder, t0Ms: number, now: number): Promise<number | null> {
    return this.serial(async () => {
      const state = await this.open(runId)
      if (state !== undefined) {
        await this.apply(state, { type: "control", command }, now)
        return this.load()?.meta.controls?.find(({ id }) => id === command.id)?.at ?? null
      }
      const { kv } = this.ctx.storage
      // Без снимков команду некому передать.
      if (kv.get("solo") === undefined) return null
      const controls = addControl(kv.get<ReadonlyArray<SoloControl>>("controls") ?? [], command, (now - t0Ms) / 1000)
      kv.put("controls", controls)
      const own = controls.find(({ id }) => id === command.id)
      return own === undefined ? null : t0Ms + own.at * 1000
    })
  }

  async keepSnapshot(runId: string, snapshot: Record<string, unknown>): Promise<SoloControl | undefined> {
    return this.serial(async () => {
      const { kv } = this.ctx.storage
      const kept = kv.get<SoloRun>("solo")
      if (kept === undefined) {
        kv.put("solo_id", runId)
        await this.ctx.storage.setAlarm(Date.now() + SOLO_CHECK_MS)
      }
      kv.put("solo", keepSnapshot(kept, snapshot))
      return nextControl(kv.get<ReadonlyArray<SoloControl>>("controls") ?? [], snapshot.control)
    })
  }

  /** Ход стирается, когда есть сводка или прогона уже нет; без сводки — через SOLO_KEEP_MS. */
  private async checkSolo(run: RunRow | null): Promise<void> {
    const needed =
      run !== null && run.summaryKey === null && (run.finishedAt === null || Date.now() - run.finishedAt < SOLO_KEEP_MS)
    if (!needed) return this.wipe()
    return this.ctx.storage.setAlarm(Date.now() + SOLO_CHECK_MS)
  }

  /**
   * `StartRun`. Ответ не пришёл — модель могла дать старт, и тогда он уже в строке D1; иначе повтор с тем же `t0` (для
   * модели это та же команда), пока он впереди.
   */
  private async askStart(runId: string, t0: number) {
    for (;;) {
      try {
        return await coordinatorPorts.credits(this.env).startRun({ runId: RunId.make(runId), t0 })
      } catch (error) {
        console.log(JSON.stringify({ event: "coord_start_unsent", run_id: runId, cause: String(error) }))
        if ((await findRun(dbOf(this.env.DB), runId))?.status === "running") return { _tag: "Started" as const }
        if (Date.now() + START_RETRY_MS >= t0) return null
        await scheduler.wait(START_RETRY_MS)
        // Прогон тем временем закрыли (остановка, срок): старт больше не нужен.
        if (this.load()?.meta.startingAt !== t0) return null
      }
    }
  }

  private async startInModel(runId: string, t0: number): Promise<void> {
    const started = await this.askStart(runId, t0)
    console.log(
      JSON.stringify({ event: "coord_start_model", run_id: runId, t0, answer: started?._tag ?? "unavailable" }),
    )
    await this.serial(async () => {
      const state = this.load()
      if (state === undefined) return
      if (started?._tag !== "Started")
        return void (await this.apply(state, { type: "not_started", t0, refused: started !== null }))
      const run = await findRun(dbOf(this.env.DB), runId)
      if (run !== null) await this.apply(state, { type: "started", t0, spec: specOf(run) })
    })
  }

  /** Модель начинает считать ожидание; не ответила — его минуты не платят, а старт она даст и так. */
  private async awaitStart(runId: string, at: number): Promise<void> {
    await coordinatorPorts
      .credits(this.env)
      .awaitStart({ runId: RunId.make(runId), at })
      .catch((error) =>
        console.log(JSON.stringify({ event: "coord_wait_unsent", run_id: runId, cause: String(error) })),
      )
  }

  /** Команды старта не было: платят только ожидание, а за потерянную машину — ничего. */
  private async closeDisarmed(
    runId: string,
    reason: Disarm,
    missing: ReadonlyArray<string>,
    now: number,
  ): Promise<void> {
    const run = await findRun(dbOf(this.env.DB), runId)
    if (isLive(run)) {
      if (reason === "part_lost")
        await this.close(run, { path: "barrier", detail: `lost while waiting: ${missing.join(", ")}`, now })
      else await this.close(run, { path: reason === "stop" ? "stop" : "expired", now })
    }
    await this.wipe()
  }

  /**
   * Старт частям не ушёл: не все на связи к сроку, или модель не дала старт, или дала, а ответ потерян. Нагрузки не
   * было и уже не будет: после закрытия модель старт не даст, списание 0.
   */
  private async closeUnstarted(runId: string, missing: ReadonlyArray<string>, now: number): Promise<void> {
    const run = await findRun(dbOf(this.env.DB), runId)
    if (isLive(run)) {
      const detail = missing.length > 0 ? missing.join(", ") : "start not confirmed"
      await this.close(run, { path: "barrier", detail, now })
    }
    await this.wipe()
  }

  /**
   * Setup лидера упал: нагрузки не было, остальные части получили отказ, и прогон закрывается `done` со сводкой setup.
   * Setup бесплатный (`t0` не назначен): возвращается вся цена.
   */
  private async closeFailedSetup(runId: string, summary: Summary | undefined): Promise<void> {
    const db = dbOf(this.env.DB)
    const run = await findRun(db, runId)
    if (run === null) return
    // Движок, упавший до setup, присылает пустую сводку: недостающее — нули.
    const finalSetup = {
      schema: "capacitylab.summary/2",
      precision: "exact",
      requests: 0,
      failed_rate: 0,
      rps_actual: 0,
      duration_s: 0,
      latency_ms: { avg: 0, min: 0, med: 0, p90: 0, p95: 0, p99: 0, max: 0 },
      statuses: {},
      unsent_dispatch: 0,
      unsent_slot: 0,
      ...summary,
      ...(summary !== undefined && failedSetup(summary) !== undefined
        ? {}
        : { setup: { ...summary?.setup, ok: false } }),
    } as Summary
    // Прислать сводку ещё раз некому: R2 не принял её — прогон закрывается как сбой setup без неё, причина в логе.
    const owner = { keyId: run.keyId, runId }
    const summaryKey = await putSummary(this.env.REPORTS, "summaries", owner, finalSetup).catch(() => null)
    // Сводка setup — пока прогон не закрыт.
    const written = await db
      .update(runs)
      .set({
        summaryKey,
        ...summaryNumbersOf(finalSetup),
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "starting")))
      .run()
    // Лишняя — новая, если прогон уже закрыт, иначе прежняя от неудавшегося закрытия.
    const unlinked = written.meta.changes === 0 ? summaryKey : run.summaryKey
    if (unlinked !== null) await dropUnlinked(this.env.REPORTS, unlinked)
    if (written.meta.changes === 1) await this.close(run, { path: "setup", now: Date.now() })
    await this.wipe()
  }

  async submitResult(
    runId: string,
    part: number,
    summary: Summary,
    exit: { exitCode: number; reason?: string },
  ): Promise<void> {
    return this.serial(async () => {
      // Конец части — приход сводки: запись в R2 она не оплачивает.
      const now = Date.now()
      const run = await findRun(dbOf(this.env.DB), runId)
      const state = await this.open(runId)
      if (run === null || state === undefined) return
      await this.keepSummary(run, part, summary, exit)
      await this.apply(state, { type: "submitted", part }, now)
    })
  }

  /**
   * Сводка и код выхода — в строку части, пока она её не сдала (потерянная успевает до закрытия прогона), и до `submitted`: иначе закрытие другой частью
   * потеряло бы несохранённую сводку, а повтор её отправки опоздал бы.
   */
  private async keepSummary(
    run: RunRow,
    part: number,
    summary: Summary,
    exit: { exitCode: number; reason?: string },
  ): Promise<void> {
    // Остановка по SLO или цели — код 99; без него тело части её не объявляет.
    const { slo_stop: _slo, target_stop: _target, generator_stop: _own, scenario_stop, ...measured } = summary
    const ownStop = exit.exitCode === SELF_STOP_EXIT_CODE && stoppedItself(summary)
    const stored: Summary = ownStop
      ? summary
      : ({ ...measured, ...(scenario_stop?.mode === "mark" ? { scenario_stop } : {}) } as Summary)
    const owner = { keyId: run.keyId, runId: run.id }
    const summaryKey = await putSummary(this.env.REPORTS, "part-summaries", owner, stored)
    const written = await dbOf(this.env.DB)
      .update(runParts)
      .set({ summaryKey, exitCode: exit.exitCode, exitReason: exit.reason ?? null })
      .where(
        and(
          eq(runParts.runId, run.id),
          eq(runParts.part, part),
          inArray(runParts.status, ["running", "ready", "lost"]),
        ),
      )
      .run()
    if (written.meta.changes === 0) await dropUnlinked(this.env.REPORTS, summaryKey)
  }

  /** Концы частей, ещё идущие в модель: закрытие ждёт их, иначе пошлёт тот же конец со своим `at` раньше проекции. */
  private readonly ending = new Set<Promise<void>>()

  /**
   * Конец части в модели (`EndPart`) по её ставке из `run_parts`. Не дошёл — конец результата доведёт закрытие
   * (`finalizeParts` по сводке части), потерю — нет: она в логе.
   */
  private endPart(runId: string, part: number, outcome: "done" | "lost", at: number): Promise<void> {
    const sent = this.sendEnd(runId, part, outcome, at).finally(() => this.ending.delete(sent))
    this.ending.add(sent)
    return sent
  }

  private async sendEnd(runId: string, part: number, outcome: "done" | "lost", at: number): Promise<void> {
    const send = async () => {
      const row = await dbOf(this.env.DB)
        .select({ rate: runParts.creditsPerMinute })
        .from(runParts)
        .where(and(eq(runParts.runId, runId), eq(runParts.part, part)))
        .get()
      if (row === undefined) return
      await coordinatorPorts.credits(this.env).endPart({ runId: RunId.make(runId), part, rate: row.rate, outcome, at })
    }
    await send().catch((error) =>
      console.log(JSON.stringify({ event: "coord_end_unsent", run_id: runId, part, outcome, cause: String(error) })),
    )
  }

  private async finalize(state: Stored): Promise<void> {
    await Promise.all(this.ending)
    const now = Date.now()
    const { runId } = state.meta
    const credits = coordinatorPorts.credits(this.env)
    const ok = await finalizeParts(this.env, coordinatorPorts.launcher(this.env), credits, runId, now, {
      attribution: state.meta.attribution,
      stages: state.meta.stages,
      partials: partialsOf(state),
      wentOn: state.meta.keepGoing === true && state.meta.drainReason !== "part_lost",
    })
    const run = await findRun(dbOf(this.env.DB), runId)
    if (run !== null) await keepCoordination(this.env.REPORTS, run, state.meta, now)
    // Ни одной сводки, а прогон ещё идёт: закрыть сразу без результата, а не держать слот до сверки.
    if (!ok) await this.closeWithoutResult(runId, now)
    await this.wipe()
  }

  /**
   * Прогон без единой сводки части платит минуты от `t0`. Остановленный клиентом модель закрывает `stopped`: это
   * остановка, а не потеря результата, и обращения оператору нет.
   */
  private async closeWithoutResult(runId: string, now: number): Promise<void> {
    const run = await findRun(dbOf(this.env.DB), runId)
    if (run === null || run.status !== "running") return
    await this.close(run, { path: "no_result", now, feedback: [noResultMessage()] })
  }

  private close(run: RunRow, close: Parameters<typeof closeRun>[4]): Promise<boolean> {
    const { credits, launcher } = coordinatorPorts
    return closeRun(this.env, launcher(this.env), credits(this.env), run, close)
  }
}
